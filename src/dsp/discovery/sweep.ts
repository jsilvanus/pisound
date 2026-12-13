/**
 * One-shot sweep read (B8). Reads the current value of many points without keeping them
 * subscribed: subscribe a batch, wait for the first value of each point, unsubscribe the batch,
 * then the next batch. Values land in the normal value cache with source `sweep`.
 *
 * Rules:
 * - Only SUBSCRIBE / UNSUBSCRIBE packets are written, through the same guard as the subscription
 *   manager (assertSubscriptionPacket). Nothing else is ever sent.
 * - Points the subscription manager already holds are not touched: the sweep reads their cached
 *   value and never unsubscribes them.
 * - Non-subscribable points (strings, name labels) are skipped.
 * - Every point that was subscribed is unsubscribed again, also on timeout or error.
 * - A point that gives no value within the timeout is `unconfirmed`.
 * - One sweep at a time (SweepRunner refuses a second start with sweep_in_progress).
 */

import { randomUUID } from 'node:crypto';
import { buildSubscribeStatePacket, buildUnsubscribeStatePacket, DEFAULT_NODE_ID } from '../../protocol/london-di.js';
import { objectIdBytes } from '../points.js';
import { assertSubscriptionPacket, DEFAULT_STATE_RATE_MS, parsePositiveInt } from './subscriptions.js';
import type { EffectiveCatalog, EffectivePoint } from './labels.js';

export const DEFAULT_SWEEP_BATCH = 50;
export const DEFAULT_SWEEP_TIMEOUT_MS = 1500;
export const DEFAULT_SWEEP_MAX = 5000;
export const SWEEP_JOBS_KEPT = 5;

function keyOf(objectAddress: number, paramId: number): string {
  return `${objectAddress}:${paramId}`;
}

/** The point fields a sweep needs. */
export interface SweepPoint {
  /** Raw key, `o<object>.p<param>`, used in reports. */
  key: string;
  objectAddress: number;
  paramId: number;
  subscribable: boolean;
}

/**
 * Collects the first value of each tracked point. The message handler calls noteValue() after it
 * has stored the value in the cache, so the cache is up to date when a waiter wakes.
 * A point is "tracked" from before its SUBSCRIBE is sent until the batch is over; a value for a
 * tracked point is stored with source `sweep`.
 */
export class SweepWaiter {
  private readonly tracked = new Set<string>();
  private readonly received = new Set<string>();
  private wake: (() => void) | undefined;

  /** Starts tracking keys. Call before sending their SUBSCRIBE: a simulator answers synchronously. */
  track(points: readonly SweepPoint[]): void {
    for (const p of points) {
      const k = keyOf(p.objectAddress, p.paramId);
      this.tracked.add(k);
      this.received.delete(k);
    }
  }

  untrack(points: readonly SweepPoint[]): void {
    for (const p of points) this.tracked.delete(keyOf(p.objectAddress, p.paramId));
  }

  isTracked(objectAddress: number, paramId: number): boolean {
    return this.tracked.has(keyOf(objectAddress, paramId));
  }

  /** A SET / SET PERCENT arrived. Call after the value cache has been updated. */
  noteValue(objectAddress: number, paramId: number): void {
    const k = keyOf(objectAddress, paramId);
    if (!this.tracked.has(k) || this.received.has(k)) return;
    this.received.add(k);
    this.wake?.();
  }

  /**
   * Resolves with the keys that answered, as soon as all of `points` have answered or after
   * `timeoutMs`, whichever is first.
   */
  wait(points: readonly SweepPoint[], timeoutMs: number): Promise<Set<string>> {
    const keys = points.map((p) => keyOf(p.objectAddress, p.paramId));
    const answered = (): Set<string> => new Set(keys.filter((k) => this.received.has(k)));
    return new Promise((resolve) => {
      if (keys.every((k) => this.received.has(k))) {
        resolve(answered());
        return;
      }
      const finish = (): void => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve(answered());
      };
      const timer = setTimeout(finish, timeoutMs);
      this.wake = (): void => {
        if (keys.every((k) => this.received.has(k))) finish();
      };
    });
  }
}

/** What the sweep needs from the outside: the socket, the subscription manager and the cache. */
export interface SweepIo {
  /** Writes one packet. Returns false when it was not sent (for example, not connected). */
  send: (packet: Buffer) => boolean;
  /** True when the subscription manager holds the point (any channel). Such points are never touched. */
  managed: (objectAddress: number, paramId: number) => boolean;
  /** True when the value cache has a value for the point. */
  hasValue: (objectAddress: number, paramId: number) => boolean;
  waiter: SweepWaiter;
}

export interface SweepOptions {
  batch?: number | undefined;
  timeoutMs?: number | undefined;
  /** Subscribe rate sent with each SUBSCRIBE. The first value ends the subscription anyway. */
  rateMs?: number | undefined;
  onProgress?: ((done: number, total: number) => void) | undefined;
}

export interface SweepResult {
  /** Points with a value: answered by this sweep, or managed and already cached. */
  confirmed: string[];
  /** Points with no value: no answer within the timeout, or managed and not cached. */
  unconfirmed: string[];
  /** Points held by the subscription manager (read from the cache, not subscribed here). */
  skippedManaged: string[];
  /** Points that cannot be subscribed (strings). */
  skippedNotSubscribable: string[];
}

function subscribeFor(p: SweepPoint, rateMs: number): Buffer {
  return assertSubscriptionPacket(
    buildSubscribeStatePacket(p.paramId, rateMs, DEFAULT_NODE_ID, Buffer.from(objectIdBytes(p.objectAddress))),
  );
}

function unsubscribeFor(p: SweepPoint): Buffer {
  return assertSubscriptionPacket(
    buildUnsubscribeStatePacket(p.paramId, DEFAULT_NODE_ID, Buffer.from(objectIdBytes(p.objectAddress))),
  );
}

/** Subscribes one batch, waits for first values, and always unsubscribes what it subscribed. */
async function sweepBatch(
  batch: readonly SweepPoint[],
  io: SweepIo,
  timeoutMs: number,
  rateMs: number,
  result: SweepResult,
): Promise<void> {
  const subscribed: SweepPoint[] = [];
  let answered = new Set<string>();
  io.waiter.track(batch);
  try {
    for (const p of batch) {
      if (io.send(subscribeFor(p, rateMs))) subscribed.push(p);
    }
    answered = await io.waiter.wait(subscribed, timeoutMs);
  } finally {
    for (const p of subscribed) {
      try {
        io.send(unsubscribeFor(p));
      } catch {
        // A failed UNSUBSCRIBE write is not retried here: the device drops the subscription with the socket.
      }
    }
    io.waiter.untrack(batch);
  }
  for (const p of batch) {
    (answered.has(keyOf(p.objectAddress, p.paramId)) ? result.confirmed : result.unconfirmed).push(p.key);
  }
}

/**
 * Reads the current value of each point once. Pure apart from the injected io: the socket writes
 * are SUBSCRIBE / UNSUBSCRIBE only, and the value cache is filled by the message handler.
 */
export async function sweepRead(points: readonly SweepPoint[], io: SweepIo, opts: SweepOptions = {}): Promise<SweepResult> {
  const batch = Math.max(1, opts.batch ?? DEFAULT_SWEEP_BATCH);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SWEEP_TIMEOUT_MS;
  const rateMs = opts.rateMs ?? DEFAULT_STATE_RATE_MS;
  const result: SweepResult = { confirmed: [], unconfirmed: [], skippedManaged: [], skippedNotSubscribable: [] };
  const total = points.length;
  let done = 0;

  const work: SweepPoint[] = [];
  for (const p of points) {
    if (!p.subscribable) {
      result.skippedNotSubscribable.push(p.key);
      done += 1;
    } else if (io.managed(p.objectAddress, p.paramId)) {
      result.skippedManaged.push(p.key);
      (io.hasValue(p.objectAddress, p.paramId) ? result.confirmed : result.unconfirmed).push(p.key);
      done += 1;
    } else {
      work.push(p);
    }
  }
  opts.onProgress?.(done, total);

  for (let i = 0; i < work.length; i += batch) {
    const chunk = work.slice(i, i + batch);
    await sweepBatch(chunk, io, timeoutMs, rateMs, result);
    done += chunk.length;
    opts.onProgress?.(done, total);
  }
  return result;
}

// ---- Selection ----

export type SweepErrorCode =
  | 'bad_sweep'
  | 'unknown_object'
  | 'unknown_group'
  | 'unknown_point'
  | 'sweep_too_large'
  | 'sweep_in_progress'
  | 'read_disabled';

const SWEEP_STATUS: Record<SweepErrorCode, number> = {
  bad_sweep: 400,
  unknown_object: 404,
  unknown_group: 404,
  unknown_point: 404,
  sweep_too_large: 400,
  sweep_in_progress: 409,
  read_disabled: 409,
};

export class SweepError extends Error {
  readonly code: SweepErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: SweepErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'SweepError';
    this.code = code;
    this.details = details;
  }

  get status(): number {
    return SWEEP_STATUS[this.code];
  }
}

/** The request body of POST /api/v1/dsp/sweep, after validation. */
export interface SweepSelection {
  object?: number;
  objectName?: string;
  group?: string;
  points?: string[];
  all?: true;
}

const SELECTION_FIELDS = new Set(['object', 'group', 'points', 'all']);

export function readSweepMax(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveInt(env.PISOUND_DSP_SWEEP_MAX, DEFAULT_SWEEP_MAX);
}

function parseSelection(body: unknown): SweepSelection {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new SweepError('bad_sweep', 'body must be an object: {object?, group?, points?, all?}');
  }
  const raw = body as Record<string, unknown>;
  for (const k of Object.keys(raw)) {
    if (!SELECTION_FIELDS.has(k)) throw new SweepError('bad_sweep', `unknown field "${k}"`);
  }
  const sel: SweepSelection = {};

  if (raw.all !== undefined) {
    if (raw.all !== true) throw new SweepError('bad_sweep', 'all must be true when given');
    sel.all = true;
  }
  if (raw.object !== undefined) {
    if (typeof raw.object === 'number' && Number.isInteger(raw.object) && raw.object >= 0) {
      sel.object = raw.object;
    } else if (typeof raw.object === 'string' && raw.object.trim() !== '') {
      const text = raw.object.trim();
      if (/^\d+$/.test(text)) sel.object = Number(text);
      else sel.objectName = text;
    } else {
      throw new SweepError('bad_sweep', 'object must be an address or an object name');
    }
  }
  if (raw.group !== undefined) {
    if (typeof raw.group !== 'string' || raw.group.trim() === '') throw new SweepError('bad_sweep', 'group must be a non-empty string');
    sel.group = raw.group.trim();
  }
  if (raw.points !== undefined) {
    if (!Array.isArray(raw.points) || raw.points.length === 0 || !raw.points.every((p) => typeof p === 'string' && p.trim() !== '')) {
      throw new SweepError('bad_sweep', 'points must be a non-empty array of point ids');
    }
    sel.points = raw.points.map((p) => (p as string).trim());
  }

  const hasObjectOrGroup = sel.object !== undefined || sel.objectName !== undefined || sel.group !== undefined;
  if (sel.all && (hasObjectOrGroup || sel.points)) {
    throw new SweepError('bad_sweep', 'all cannot be combined with object, group or points');
  }
  if (sel.points && hasObjectOrGroup) {
    throw new SweepError('bad_sweep', 'points cannot be combined with object or group');
  }
  if (!sel.all && !sel.points && !hasObjectOrGroup) {
    throw new SweepError('bad_sweep', 'choose one of object, group, points or all: true');
  }
  return sel;
}

/**
 * Turns a sweep request into the catalog points to read. Object names match case-insensitively
 * against the catalog object name; an ambiguous name must be given as its address instead.
 * The cap applies to every selection, so a large request is refused rather than cut short.
 */
export function selectSweepPoints(
  catalog: EffectiveCatalog,
  body: unknown,
  max: number,
): { selection: SweepSelection; points: EffectivePoint[] } {
  const selection = parseSelection(body);
  const all = catalog.list();
  let points: EffectivePoint[];

  if (selection.points) {
    points = [];
    for (const id of selection.points) {
      const found = catalog.find(id);
      if (!found) throw new SweepError('unknown_point', `unknown point ${id}`, { point: id });
      points.push(found);
    }
  } else if (selection.all) {
    points = all;
  } else {
    let objectAddress = selection.object;
    if (selection.objectName !== undefined) {
      const wanted = selection.objectName.toLowerCase();
      const addresses = new Set(all.filter((p) => p.objectName.toLowerCase() === wanted).map((p) => p.objectAddress));
      if (addresses.size === 0) throw new SweepError('unknown_object', `unknown object ${selection.objectName}`);
      if (addresses.size > 1) {
        throw new SweepError('bad_sweep', `object name ${selection.objectName} is ambiguous: use its address`);
      }
      objectAddress = [...addresses][0];
    }
    points = all.filter(
      (p) =>
        (objectAddress === undefined || p.objectAddress === objectAddress) &&
        (selection.group === undefined || p.group === selection.group),
    );
    if (points.length === 0) {
      if (selection.group !== undefined && objectAddress === undefined) {
        throw new SweepError('unknown_group', `unknown group ${selection.group}`, { group: selection.group });
      }
      if (selection.group !== undefined) {
        throw new SweepError('unknown_group', `object has no group ${selection.group}`, { group: selection.group, object: objectAddress });
      }
      throw new SweepError('unknown_object', `unknown object ${objectAddress}`, { object: objectAddress });
    }
  }

  if (points.length === 0) throw new SweepError('bad_sweep', 'nothing to sweep');
  if (points.length > max) {
    throw new SweepError('sweep_too_large', `sweep covers ${points.length} points, the limit is ${max} (PISOUND_DSP_SWEEP_MAX)`, {
      requested: points.length,
      max,
    });
  }
  return { selection, points };
}

// ---- Jobs ----

export type SweepState = 'running' | 'done' | 'failed';

export interface SweepJob {
  id: string;
  state: SweepState;
  selection: SweepSelection;
  progress: { done: number; total: number };
  /** Number of points that gave a value (the values themselves are in the value cache). */
  confirmed: number;
  /** Raw keys of the points that gave no value. */
  unconfirmed: string[];
  skipped: { managed: number; notSubscribable: number };
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

export interface SweepRunnerOptions {
  /** Loads the effective catalog the selection is resolved against. */
  catalog: () => Promise<EffectiveCatalog>;
  io: SweepIo;
  /** Cap on points per sweep (PISOUND_DSP_SWEEP_MAX). */
  maxPoints: number;
  /** False when PISOUND_DSP_READ=0: reads are cut, so sweeps are refused. */
  readEnabled: () => boolean;
  batch?: number | undefined;
  timeoutMs?: number | undefined;
  /** How many finished and running jobs stay in memory. Default 5. */
  keep?: number;
}

/** A finished sweep, kept for the drift report. */
export interface CompletedSweep {
  id: string;
  finishedAt: string;
  selection: SweepSelection;
  /** Raw keys that gave a value (also points read from the cache). */
  confirmed: string[];
  /** Raw keys that gave no value. */
  unconfirmed: string[];
}

/** Runs sweeps one at a time and keeps the last few jobs in memory. */
export class SweepRunner {
  private readonly jobs = new Map<string, SweepJob>();
  private runningId: string | undefined;
  private completed: CompletedSweep | undefined;
  private readonly opts: SweepRunnerOptions;

  constructor(opts: SweepRunnerOptions) {
    this.opts = opts;
  }

  /** The id of the sweep that is running, if any. */
  get running(): string | undefined {
    return this.runningId;
  }

  /**
   * Validates the request and starts the sweep in the background. Resolves with the job id as
   * soon as the sweep is accepted. Throws SweepError for a bad request or a sweep in progress.
   */
  async start(body: unknown): Promise<{ id: string }> {
    // Claim the lock before the first await, so two requests cannot both pass the check.
    if (this.runningId !== undefined) {
      throw new SweepError('sweep_in_progress', 'a sweep is already running', { running: this.runningId });
    }
    if (!this.opts.readEnabled()) {
      throw new SweepError('read_disabled', 'DSP reads are disabled (PISOUND_DSP_READ=0)');
    }
    const id = randomUUID();
    this.runningId = id;
    let selected: { selection: SweepSelection; points: EffectivePoint[] };
    try {
      selected = selectSweepPoints(await this.opts.catalog(), body, this.opts.maxPoints);
    } catch (err: unknown) {
      this.runningId = undefined;
      throw err;
    }

    const job: SweepJob = {
      id,
      state: 'running',
      selection: selected.selection,
      progress: { done: 0, total: selected.points.length },
      confirmed: 0,
      unconfirmed: [],
      skipped: { managed: 0, notSubscribable: 0 },
      startedAt: new Date().toISOString(),
    };
    this.jobs.set(id, job);
    this.prune();
    void this.run(job, selected.points);
    return { id };
  }

  /**
   * The last sweep that finished without failing, with the raw keys it confirmed and left
   * unconfirmed. Kept even after the job itself is pruned. Used by the drift report (B9).
   */
  lastCompleted(): CompletedSweep | undefined {
    return this.completed
      ? { ...this.completed, selection: { ...this.completed.selection }, confirmed: [...this.completed.confirmed], unconfirmed: [...this.completed.unconfirmed] }
      : undefined;
  }

  /** A copy of the job, or undefined for an unknown or pruned id. */
  get(id: string): SweepJob | undefined {
    const job = this.jobs.get(id);
    return job ? { ...job, progress: { ...job.progress }, unconfirmed: [...job.unconfirmed], skipped: { ...job.skipped } } : undefined;
  }

  private prune(): void {
    const keep = this.opts.keep ?? SWEEP_JOBS_KEPT;
    for (const id of this.jobs.keys()) {
      if (this.jobs.size <= keep) break;
      if (id === this.runningId) continue;
      this.jobs.delete(id);
    }
  }

  /** Never rejects: a failure is recorded on the job. */
  private async run(job: SweepJob, points: readonly EffectivePoint[]): Promise<void> {
    let outcome: SweepResult | undefined;
    try {
      const result = await sweepRead(
        points.map((p) => ({ key: p.key, objectAddress: p.objectAddress, paramId: p.paramId, subscribable: p.subscribable })),
        this.opts.io,
        {
          batch: this.opts.batch,
          timeoutMs: this.opts.timeoutMs,
          onProgress: (done, total) => {
            job.progress = { done, total };
          },
        },
      );
      job.confirmed = result.confirmed.length;
      job.unconfirmed = result.unconfirmed;
      job.skipped = {
        managed: result.skippedManaged.length,
        notSubscribable: result.skippedNotSubscribable.length,
      };
      job.state = 'done';
      outcome = result;
    } catch (err: unknown) {
      job.state = 'failed';
      job.error = err instanceof Error ? err.message : String(err);
    } finally {
      job.finishedAt = new Date().toISOString();
      if (outcome) {
        this.completed = {
          id: job.id,
          finishedAt: job.finishedAt,
          selection: job.selection,
          confirmed: outcome.confirmed,
          unconfirmed: outcome.unconfirmed,
        };
      }
      this.runningId = undefined;
    }
  }
}
