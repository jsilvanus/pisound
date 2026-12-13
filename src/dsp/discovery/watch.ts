/**
 * Watch config (B6): which DSP points the operator sees, which are subscribed, at what rate, and
 * which may be edited. Pure resolution, validation and budget, plus atomic file I/O for
 * `PISOUND_DSP_WATCH_PATH`. Nothing here sends packets: B7 reads the resolution to decide what to
 * subscribe.
 *
 * Targets:
 *   { point: <raw key | slug | alias> }        one point
 *   { object: <address> }                       every point of one object
 *   { group: { object: <address>, group: "…" } } one group of one object (for example "Channel 3")
 *
 * Precedence, per field: point > group > object > default. The most specific entry that sets a
 * field wins, so an object can say `visible` while one point of it says `subscribe`.
 * Defaults: visible false, subscribe false, editable false, rateMs 100 (500 for meters).
 *
 * The catalog clamps the result: subscribe needs `subscribable`, and editable needs the label
 * layer's editable flag and a kind the write gate accepts. Unlabelled points are never editable.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { EffectiveCatalog, EffectivePoint } from './labels.js';

export const WATCH_SCHEMA = 1;
export const DEFAULT_MAX_SUBS = 800;
export const DEFAULT_RATE_MS = 100;
export const DEFAULT_METER_RATE_MS = 500;
export const MIN_RATE_MS = 10;
export const MAX_RATE_MS = 60000;

const MAX_OBJECT_ADDRESS = 0xffffff;

/**
 * Kinds the write gate accepts (mirrors validatePointItem in dsp/gate.ts). Anything else is never
 * editable, even when the label layer says so.
 */
const WRITABLE_KINDS: ReadonlySet<string> = new Set(['gain', 'boostcut', 'frequency', 'mute', 'onoff', 'bypass', 'polarity']);

export const WATCH_FIELDS = ['visible', 'subscribe', 'rateMs', 'editable'] as const;
export type WatchField = (typeof WATCH_FIELDS)[number];

export type WatchTarget = { point: string } | { object: number } | { group: { object: number; group: string } };

export interface WatchSettings {
  visible?: boolean;
  subscribe?: boolean;
  rateMs?: number;
  editable?: boolean;
}

export interface WatchEntry extends WatchSettings {
  target: WatchTarget;
}

export interface WatchConfig {
  schemaVersion: number;
  entries: WatchEntry[];
}

/** A partial update for one point. `null` clears the field (it falls back to the inherited value). */
export type WatchPatch = {
  visible?: boolean | null;
  subscribe?: boolean | null;
  rateMs?: number | null;
  editable?: boolean | null;
};

export interface WatchPointSetting {
  key: string;
  id: string;
  visible: boolean;
  subscribe: boolean;
  rateMs: number;
  editable: boolean;
}

export interface WatchResolution {
  /** One entry per catalog point, in catalog order. */
  points: WatchPointSetting[];
  /** Points with an effective subscribe, counted against the budget. */
  subscribed: number;
  /** Entries that match nothing in the current catalog. */
  warnings: string[];
}

export type WatchErrorCode =
  | 'bad_watch'
  | 'bad_patch'
  | 'unknown_target'
  | 'duplicate_target'
  | 'unknown_point'
  | 'admin_required'
  | 'subscription_budget_exceeded';

export class WatchError extends Error {
  readonly code: WatchErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: WatchErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'WatchError';
    this.code = code;
    this.details = details;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isAddress(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_OBJECT_ADDRESS;
}

function isRateMs(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= MIN_RATE_MS && v <= MAX_RATE_MS;
}

function isTargetText(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '' && v === v.trim();
}

export function emptyWatchConfig(): WatchConfig {
  return { schemaVersion: WATCH_SCHEMA, entries: [] };
}

function readSettings(raw: Record<string, unknown>, at: string, issues: string[]): WatchSettings {
  const out: WatchSettings = {};
  for (const field of ['visible', 'subscribe', 'editable'] as const) {
    const v = raw[field];
    if (v === undefined) continue;
    if (typeof v === 'boolean') out[field] = v;
    else issues.push(`${at}.${field} must be true or false`);
  }
  if (raw.rateMs !== undefined) {
    if (isRateMs(raw.rateMs)) out.rateMs = raw.rateMs;
    else issues.push(`${at}.rateMs must be an integer from ${MIN_RATE_MS} to ${MAX_RATE_MS}`);
  }
  return out;
}

function parseTarget(raw: unknown, at: string, issues: string[]): WatchTarget | null {
  if (!isPlainObject(raw)) {
    issues.push(`${at} must be an object with one of point, object, group`);
    return null;
  }
  for (const k of Object.keys(raw)) {
    if (k !== 'point' && k !== 'object' && k !== 'group') issues.push(`${at}: unknown key "${k}"`);
  }
  const kinds = ['point', 'object', 'group'].filter((k) => raw[k] !== undefined);
  if (kinds.length !== 1) {
    issues.push(`${at} must have exactly one of point, object, group`);
    return null;
  }
  if (raw.point !== undefined) {
    if (!isTargetText(raw.point)) {
      issues.push(`${at}.point must be a non-empty id without surrounding spaces`);
      return null;
    }
    return { point: raw.point };
  }
  if (raw.object !== undefined) {
    if (!isAddress(raw.object)) {
      issues.push(`${at}.object must be an object address (0-${MAX_OBJECT_ADDRESS})`);
      return null;
    }
    return { object: raw.object };
  }
  const g = raw.group;
  if (!isPlainObject(g)) {
    issues.push(`${at}.group must be an object with object and group`);
    return null;
  }
  for (const k of Object.keys(g)) {
    if (k !== 'object' && k !== 'group') issues.push(`${at}.group: unknown key "${k}"`);
  }
  if (!isAddress(g.object)) {
    issues.push(`${at}.group.object must be an object address (0-${MAX_OBJECT_ADDRESS})`);
    return null;
  }
  if (!isTargetText(g.group)) {
    issues.push(`${at}.group.group must be a non-empty name without surrounding spaces`);
    return null;
  }
  return { group: { object: g.object, group: g.group } };
}

/** Validates a full watch config (PUT body or file). Collects every problem, then throws once. */
export function parseWatchConfig(value: unknown): WatchConfig {
  const issues: string[] = [];
  if (!isPlainObject(value)) throw new WatchError('bad_watch', 'watch config must be a JSON object');
  for (const k of Object.keys(value)) {
    if (k !== 'entries' && k !== 'schemaVersion') issues.push(`unknown top-level key "${k}"`);
  }
  if (value.schemaVersion !== undefined && value.schemaVersion !== WATCH_SCHEMA) {
    issues.push(`schemaVersion must be ${WATCH_SCHEMA}`);
  }
  if (!Array.isArray(value.entries)) {
    throw new WatchError('bad_watch', `invalid watch config: entries must be an array${issues.length ? `; ${issues.join('; ')}` : ''}`);
  }

  const entries: WatchEntry[] = [];
  value.entries.forEach((raw: unknown, i: number) => {
    const at = `entries[${i}]`;
    if (!isPlainObject(raw)) {
      issues.push(`${at} must be an object`);
      return;
    }
    for (const k of Object.keys(raw)) {
      if (k !== 'target' && !(WATCH_FIELDS as readonly string[]).includes(k)) issues.push(`${at}: unknown key "${k}"`);
    }
    const target = parseTarget(raw.target, `${at}.target`, issues);
    const settings = readSettings(raw, at, issues);
    if (!target) return;
    if (Object.keys(settings).length === 0) issues.push(`${at} sets no field (visible, subscribe, rateMs or editable)`);
    entries.push({ target, ...settings });
  });

  if (issues.length > 0) throw new WatchError('bad_watch', `invalid watch config: ${issues.join('; ')}`);
  return { schemaVersion: WATCH_SCHEMA, entries };
}

/** Validates a PATCH body for one point. `null` is allowed for every field (clears it). */
export function parseWatchPatch(value: unknown): WatchPatch {
  if (!isPlainObject(value)) throw new WatchError('bad_patch', 'patch must be a JSON object');
  const issues: string[] = [];
  const out: WatchPatch = {};
  for (const k of Object.keys(value)) {
    if (!(WATCH_FIELDS as readonly string[]).includes(k)) issues.push(`unknown field "${k}"`);
  }
  for (const field of ['visible', 'subscribe', 'editable'] as const) {
    const v = value[field];
    if (v === undefined) continue;
    if (v === null || typeof v === 'boolean') out[field] = v;
    else issues.push(`${field} must be true, false or null`);
  }
  if (value.rateMs !== undefined) {
    if (value.rateMs === null || isRateMs(value.rateMs)) out.rateMs = value.rateMs;
    else issues.push(`rateMs must be an integer from ${MIN_RATE_MS} to ${MAX_RATE_MS}, or null`);
  }
  if (Object.keys(out).length === 0 && issues.length === 0) issues.push('patch sets no field');
  if (issues.length > 0) throw new WatchError('bad_patch', `invalid patch: ${issues.join('; ')}`);
  return out;
}

/** Reads the subscription budget from the environment. Invalid values fall back to the default with a warning. */
export function readSubscriptionBudget(env: NodeJS.ProcessEnv = process.env): { max: number; warnings: string[] } {
  const raw = env.PISOUND_DSP_MAX_SUBS?.trim();
  if (raw === undefined || raw === '') return { max: DEFAULT_MAX_SUBS, warnings: [] };
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    return {
      max: DEFAULT_MAX_SUBS,
      warnings: [`PISOUND_DSP_MAX_SUBS "${raw}" is not a positive integer: using ${DEFAULT_MAX_SUBS}`],
    };
  }
  return { max: Number(raw), warnings: [] };
}

function describeTarget(t: WatchTarget): string {
  if ('point' in t) return `point "${t.point}"`;
  if ('object' in t) return `object ${t.object}`;
  return `group "${t.group.group}" of object ${t.group.object}`;
}

/**
 * Resolves a target against the catalog. Returns the canonical target (points as raw keys, so an
 * alias or slug in the file keeps working after a re-import) and the comparison key, or null when
 * nothing in the catalog matches.
 */
export function canonicalTarget(
  catalog: EffectiveCatalog,
  target: WatchTarget,
): { target: WatchTarget; key: string } | null {
  if ('point' in target) {
    const p = catalog.find(target.point);
    return p ? { target: { point: p.key }, key: `point:${p.key}` } : null;
  }
  if ('object' in target) {
    const hit = catalog.points.some((p) => p.objectAddress === target.object);
    return hit ? { target: { object: target.object }, key: `object:${target.object}` } : null;
  }
  const { object, group } = target.group;
  const hit = catalog.points.some((p) => p.objectAddress === object && p.group === group);
  return hit ? { target: { group: { object, group } }, key: `group:${object}|${group}` } : null;
}

/**
 * Canonicalises every entry for the catalog. Unknown targets and two entries for the same
 * canonical target are refused, so a PUT is never ambiguous.
 */
export function canonicalizeWatch(catalog: EffectiveCatalog, config: WatchConfig): WatchConfig {
  const seen = new Set<string>();
  const entries: WatchEntry[] = [];
  for (const e of config.entries) {
    const c = canonicalTarget(catalog, e.target);
    if (!c) throw new WatchError('unknown_target', `watch target matches no point: ${describeTarget(e.target)}`);
    if (seen.has(c.key)) {
      throw new WatchError('duplicate_target', `two entries target the same ${describeTarget(c.target)}`);
    }
    seen.add(c.key);
    entries.push({ ...e, target: c.target });
  }
  return { schemaVersion: WATCH_SCHEMA, entries };
}

function firstDefined<K extends WatchField>(
  sets: ReadonlyArray<WatchSettings | undefined>,
  field: K,
): WatchSettings[K] | undefined {
  for (const s of sets) {
    if (s && s[field] !== undefined) return s[field];
  }
  return undefined;
}

/** Resolves the watch config into one effective setting per catalog point (precedence in the header). */
export function resolveWatch(catalog: EffectiveCatalog, config: WatchConfig): WatchResolution {
  const warnings: string[] = [];
  const byKey = new Map<string, WatchSettings>();
  for (const e of config.entries) {
    const c = canonicalTarget(catalog, e.target);
    if (!c) {
      warnings.push(`watch target matches no point: ${describeTarget(e.target)}`);
      continue;
    }
    const settings: WatchSettings = { ...byKey.get(c.key) };
    for (const field of WATCH_FIELDS) {
      if (e[field] !== undefined) (settings as Record<string, unknown>)[field] = e[field];
    }
    byKey.set(c.key, settings);
  }

  const points: WatchPointSetting[] = catalog.list().map((p) => {
    const sets = [
      byKey.get(`point:${p.key}`),
      byKey.get(`group:${p.objectAddress}|${p.group}`),
      byKey.get(`object:${p.objectAddress}`),
    ];
    return {
      key: p.key,
      id: p.id,
      visible: firstDefined(sets, 'visible') ?? false,
      subscribe: (firstDefined(sets, 'subscribe') ?? false) && p.subscribable,
      rateMs: firstDefined(sets, 'rateMs') ?? (p.kind === 'meter' ? DEFAULT_METER_RATE_MS : DEFAULT_RATE_MS),
      editable: (firstDefined(sets, 'editable') ?? false) && p.editable && WRITABLE_KINDS.has(p.kind),
    };
  });

  return { points, subscribed: points.filter((p) => p.subscribe).length, warnings };
}

/** Throws subscription_budget_exceeded when the config would subscribe more points than `max`. */
export function checkBudget(resolution: WatchResolution, max: number): void {
  if (resolution.subscribed > max) {
    throw new WatchError(
      'subscription_budget_exceeded',
      `subscribe:true would cover ${resolution.subscribed} points; the budget is ${max} (PISOUND_DSP_MAX_SUBS)`,
      { used: resolution.subscribed, max },
    );
  }
}

/**
 * The explicit `editable` setting that applies to one point (precedence point > group > object), or
 * undefined when no entry sets it. Unlike resolveWatch, a missing setting is not false here: the
 * write gate needs to tell "not set" from "set to false" for the built-in hand catalog (B11).
 */
export function explicitEditable(catalog: EffectiveCatalog, config: WatchConfig, point: EffectivePoint): boolean | undefined {
  const pointKey = `point:${point.key}`;
  const groupKey = `group:${point.objectAddress}|${point.group}`;
  const objectKey = `object:${point.objectAddress}`;
  let fromPoint: boolean | undefined;
  let fromGroup: boolean | undefined;
  let fromObject: boolean | undefined;
  for (const e of config.entries) {
    if (e.editable === undefined) continue;
    const c = canonicalTarget(catalog, e.target);
    if (!c) continue;
    if (c.key === pointKey) fromPoint = e.editable;
    else if (c.key === groupKey) fromGroup = e.editable;
    else if (c.key === objectKey) fromObject = e.editable;
  }
  return fromPoint ?? fromGroup ?? fromObject;
}

/** Editable flag per canonical target, for the admin check. Missing and false are the same. */
export function editableByTarget(catalog: EffectiveCatalog, config: WatchConfig): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const e of config.entries) {
    const c = canonicalTarget(catalog, e.target);
    if (!c) continue;
    out.set(c.key, (out.get(c.key) ?? false) || (e.editable ?? false));
  }
  return out;
}

/**
 * Refuses a change to any `editable` value unless the caller is admin. Default deny: anything but
 * the exact role `admin` is refused.
 */
export function assertEditableChange(
  catalog: EffectiveCatalog,
  before: WatchConfig,
  after: WatchConfig,
  role: string | undefined,
): void {
  const a = editableByTarget(catalog, before);
  const b = editableByTarget(catalog, after);
  const keys = new Set([...a.keys(), ...b.keys()]);
  for (const k of keys) {
    if ((a.get(k) ?? false) !== (b.get(k) ?? false) && role !== 'admin') {
      throw new WatchError('admin_required', 'changing editable needs role admin (header x-pisound-role: admin)');
    }
  }
}

/**
 * Applies a patch to the entry for one point (canonical key), replacing it in place or appending
 * it. An entry left with no field set is removed.
 */
export function applyPointPatch(
  catalog: EffectiveCatalog,
  config: WatchConfig,
  pointKey: string,
  patch: WatchPatch,
): WatchConfig {
  const wanted = `point:${pointKey}`;
  const entries = [...config.entries];
  const idx = entries.findIndex((e) => canonicalTarget(catalog, e.target)?.key === wanted);
  const existing = idx >= 0 ? entries[idx] : undefined;
  const next: Record<string, unknown> = { target: { point: pointKey } };
  for (const field of WATCH_FIELDS) {
    const change = patch[field];
    if (change === null) continue;
    const value = change !== undefined ? change : existing?.[field];
    if (value !== undefined) next[field] = value;
  }
  const hasField = WATCH_FIELDS.some((f) => next[f] !== undefined);
  const entry = next as unknown as WatchEntry;
  if (idx >= 0 && hasField) entries[idx] = entry;
  else if (idx >= 0) entries.splice(idx, 1);
  else if (hasField) entries.push(entry);
  return { schemaVersion: WATCH_SCHEMA, entries };
}

export interface WatchView {
  schemaVersion: number;
  entries: WatchEntry[];
  /** True when the config is saved to PISOUND_DSP_WATCH_PATH; false when it lives in memory only. */
  persistent: boolean;
  catalog: 'generated' | 'builtin';
  budget: { max: number; used: number };
  /** Points with something set (visible, subscribe or editable). Full list: GET catalog, B10. */
  points: WatchPointSetting[];
  warnings: string[];
}

export function buildWatchView(
  catalog: EffectiveCatalog,
  config: WatchConfig,
  opts: { persistent: boolean; max: number; warnings?: readonly string[] },
): WatchView {
  const resolution = resolveWatch(catalog, config);
  return {
    schemaVersion: config.schemaVersion,
    entries: config.entries,
    persistent: opts.persistent,
    catalog: catalog.source,
    budget: { max: opts.max, used: resolution.subscribed },
    points: resolution.points.filter((p) => p.visible || p.subscribe || p.editable),
    warnings: [...(opts.warnings ?? []), ...catalog.warnings, ...resolution.warnings],
  };
}

function isMissingFile(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === 'ENOENT';
}

/** Reads and validates the watch file. A missing file is an empty config. Invalid content throws. */
export async function loadWatchFile(path: string): Promise<WatchConfig> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if (isMissingFile(err)) return emptyWatchConfig();
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new WatchError('bad_watch', `watch file is not valid JSON (${path}): ${(err as Error).message}`);
  }
  try {
    return parseWatchConfig(parsed);
  } catch (err) {
    if (err instanceof WatchError) throw new WatchError(err.code, `${err.message} (${path})`);
    throw err;
  }
}

/** Writes the config atomically: temp file in the same directory, then rename over the target. */
export async function saveWatchFile(path: string, config: WatchConfig): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/**
 * The live watch config. Reads come from memory; every change runs through `update`, one at a time,
 * so two requests cannot overwrite each other. With no path the config is kept in memory only.
 */
export class WatchStore {
  private config: WatchConfig | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string | undefined) {}

  /** The config as last loaded or saved, or the empty config before the first load. Synchronous, for the write gate. */
  snapshot(): WatchConfig {
    return this.config ?? emptyWatchConfig();
  }

  get persistent(): boolean {
    return this.path !== undefined;
  }

  async load(): Promise<WatchConfig> {
    if (this.config === null) {
      this.config = this.path === undefined ? emptyWatchConfig() : await loadWatchFile(this.path);
    }
    return this.config;
  }

  update(mutate: (current: WatchConfig) => WatchConfig): Promise<WatchConfig> {
    const run = this.queue.then(async () => {
      const current = await this.load();
      const next = mutate(current);
      if (this.path !== undefined) await saveWatchFile(this.path, next);
      this.config = next;
      return next;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}
