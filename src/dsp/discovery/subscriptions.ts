/**
 * Subscription manager (B7). Keeps the DSP read subscriptions in line with what should be watched:
 *
 * - desired = the plan (from the watch config, or the legacy built-in set) plus meter points while
 *   at least one meter watcher (an SSE client) is attached;
 * - every `apply()` diffs desired against what was subscribed and sends only the difference, as
 *   SUBSCRIBE (0x89 / 0x8E) or UNSUBSCRIBE (0x8A / 0x8F). Nothing else is ever written here; every
 *   packet is checked against that list before it is sent;
 * - on (re)connect everything wanted is subscribed again (the device forgets subscriptions);
 * - a watchdog marks points whose value has been silent for too long as stale in the value cache
 *   and subscribes them again (at most once per silence window);
 * - the clock is injected, so the watchdog is tested without timers.
 *
 * Meter points are rate-limited by PISOUND_DSP_METER_MS. Non-meters are silent after
 * PISOUND_DSP_STALE_MS (default 30 s). Meters are silent after max(2 s, 5 intervals).
 *
 * Legacy plan (built-in catalog, no watch config and no PISOUND_DSP_WATCH_PATH): exactly the set the
 * old subscribeDspPoints() sent. Non-meters get SUBSCRIBE at 100 ms and SUBSCRIBE PERCENT except on
 * the P71 router; meters get SUBSCRIBE only when PISOUND_DSP_METERS=1.
 */

import {
  buildSubscribePercentPacket,
  buildSubscribeStatePacket,
  buildUnsubscribePercentPacket,
  buildUnsubscribeStatePacket,
  decodePacket,
  DEFAULT_NODE_ID,
  MSG_SUBSCRIBE,
  MSG_SUBSCRIBE_PERCENT,
  MSG_UNSUBSCRIBE,
  MSG_UNSUBSCRIBE_PERCENT,
} from '../../protocol/london-di.js';
import { DSP_OBJECTS, DSP_POINTS, objectIdBytes } from '../points.js';
import type { EffectiveCatalog } from './labels.js';
import type { WatchResolution } from './watch.js';

export const DEFAULT_STALE_MS = 30000;
export const DEFAULT_STATE_RATE_MS = 100;
export const DEFAULT_METER_RATE_MS = 500;
export const METER_STALE_MIN_MS = 2000;
export const METER_STALE_INTERVALS = 5;
/** How often the service runs the watchdog. Cheap: it only walks the subscribed points. */
export const WATCHDOG_TICK_MS = 1000;

/** The only message types this module may write. Anything else is a programming error. */
const SUBSCRIPTION_TYPES: ReadonlySet<number> = new Set([
  MSG_SUBSCRIBE,
  MSG_UNSUBSCRIBE,
  MSG_SUBSCRIBE_PERCENT,
  MSG_UNSUBSCRIBE_PERCENT,
]);

/**
 * The transmit guard shared with the one-shot sweep (B8). Returns the packet when it is a
 * SUBSCRIBE / UNSUBSCRIBE; throws for any other message type (a programming error).
 */
export function assertSubscriptionPacket(packet: Buffer): Buffer {
  const body = decodePacket(packet);
  if (!body || !SUBSCRIPTION_TYPES.has(body[0]!)) {
    throw new Error(`subscription manager refuses to send message type 0x${body ? body[0]!.toString(16) : '??'}`);
  }
  return packet;
}

export type SubscriptionChannel = 'state' | 'percent';
const CHANNELS: readonly SubscriptionChannel[] = ['state', 'percent'];

/** One wanted subscription: one channel of one parameter at a rate. */
export interface DspSubscriptionTarget {
  objectAddress: number;
  paramId: number;
  channel: SubscriptionChannel;
  rateMs: number;
  meter: boolean;
}

export interface DspSubscriptionPlan {
  /** Wanted while reads are enabled: watch subscribe:true, or the legacy set. */
  base: DspSubscriptionTarget[];
  /** Wanted only while at least one meter watcher is attached. */
  meters: DspSubscriptionTarget[];
}

export interface SubscriptionTiming {
  /** Silence limit for non-meter points (PISOUND_DSP_STALE_MS). */
  staleMs: number;
  /** Meter subscription rate (PISOUND_DSP_METER_MS). */
  meterRateMs: number;
}

/** Receives stale-flag changes. The value cache implements it. */
export interface StaleSink {
  setStale(objectAddress: number, paramId: number, stale: boolean): void;
}

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function readSubscriptionTiming(env: NodeJS.ProcessEnv = process.env): SubscriptionTiming {
  return {
    staleMs: parsePositiveInt(env.PISOUND_DSP_STALE_MS, DEFAULT_STALE_MS),
    meterRateMs: parsePositiveInt(env.PISOUND_DSP_METER_MS, DEFAULT_METER_RATE_MS),
  };
}

/** Silence limit for one point. Meters are judged against their own rate. */
export function staleThresholdMs(meter: boolean, rateMs: number, timing: SubscriptionTiming): number {
  return meter ? Math.max(METER_STALE_MIN_MS, METER_STALE_INTERVALS * rateMs) : timing.staleMs;
}

function pointKey(objectAddress: number, paramId: number): string {
  return `${objectAddress}:${paramId}`;
}

// ---- Planning (pure) ----

export interface PlanInput {
  catalog: EffectiveCatalog;
  resolution: WatchResolution;
  /** True when a watch file path is set or the watch config has entries. */
  watchConfigured: boolean;
  /** PISOUND_DSP_READ is not 0. When false the plan is empty (the escape hatch cuts every read). */
  readEnabled: boolean;
  /** PISOUND_DSP_METERS=1: meters are subscribed all the time instead of only while watched. */
  metersOn: boolean;
  /** PISOUND_DSP_METER_MS. */
  meterRateMs: number;
}

/**
 * Builds the wanted subscriptions. The legacy set is used only when nothing is configured and the
 * catalog is the built-in one, so an install without the new files behaves as before.
 */
export function planDspSubscriptions(input: PlanInput): DspSubscriptionPlan {
  if (!input.readEnabled) return { base: [], meters: [] };
  if (input.catalog.source === 'builtin' && !input.watchConfigured) {
    return legacyPlan(input.metersOn, input.meterRateMs);
  }
  return watchPlan(input);
}

function legacyPlan(metersOn: boolean, meterRateMs: number): DspSubscriptionPlan {
  const base: DspSubscriptionTarget[] = [];
  const meters: DspSubscriptionTarget[] = [];
  const seen = new Set<string>();
  for (const p of DSP_POINTS) {
    const key = pointKey(p.objectAddress, p.paramId);
    if (seen.has(key)) continue;
    seen.add(key);
    const at = { objectAddress: p.objectAddress, paramId: p.paramId };
    if (p.kind === 'meter') {
      (metersOn ? base : meters).push({ ...at, channel: 'state', rateMs: meterRateMs, meter: true });
      continue;
    }
    base.push({ ...at, channel: 'state', rateMs: DEFAULT_STATE_RATE_MS, meter: false });
    // Router crosspoints (P71) are read raw only, to halve the packet count.
    if (p.objectAddress !== DSP_OBJECTS.routerP71) {
      base.push({ ...at, channel: 'percent', rateMs: DEFAULT_STATE_RATE_MS, meter: false });
    }
  }
  return { base, meters };
}

function watchPlan(input: PlanInput): DspSubscriptionPlan {
  const base: DspSubscriptionTarget[] = [];
  const meters: DspSubscriptionTarget[] = [];
  const byKey = new Map(input.catalog.list().map((p) => [p.key, p] as const));

  for (const s of input.resolution.points) {
    if (!s.subscribe) continue;
    const p = byKey.get(s.key);
    if (!p) continue;
    const meter = p.kind === 'meter';
    const at = { objectAddress: p.objectAddress, paramId: p.paramId, meter };
    base.push({ ...at, channel: 'state', rateMs: s.rateMs });
    // Only generated gain points (faders) get the percent channel, and never on the P71 router.
    if (!meter && p.kind === 'gain' && p.objectAddress !== DSP_OBJECTS.routerP71) {
      base.push({ ...at, channel: 'percent', rateMs: s.rateMs });
    }
  }
  for (const p of input.catalog.list()) {
    if (p.kind !== 'meter' || !p.subscribable) continue;
    const target = {
      objectAddress: p.objectAddress,
      paramId: p.paramId,
      channel: 'state' as const,
      rateMs: input.meterRateMs,
      meter: true,
    };
    (input.metersOn ? base : meters).push(target);
  }
  return { base, meters };
}

// ---- Packets ----

function objectBuffer(objectAddress: number): Buffer {
  return Buffer.from(objectIdBytes(objectAddress));
}

function subscribePacket(t: { objectAddress: number; paramId: number; channel: SubscriptionChannel; rateMs: number }): Buffer {
  const obj = objectBuffer(t.objectAddress);
  return t.channel === 'state'
    ? buildSubscribeStatePacket(t.paramId, t.rateMs, DEFAULT_NODE_ID, obj)
    : buildSubscribePercentPacket(t.paramId, t.rateMs, DEFAULT_NODE_ID, obj);
}

function unsubscribePacket(t: { objectAddress: number; paramId: number; channel: SubscriptionChannel }): Buffer {
  const obj = objectBuffer(t.objectAddress);
  return t.channel === 'state'
    ? buildUnsubscribeStatePacket(t.paramId, DEFAULT_NODE_ID, obj)
    : buildUnsubscribePercentPacket(t.paramId, DEFAULT_NODE_ID, obj);
}

// ---- Manager ----

interface PointState {
  objectAddress: number;
  paramId: number;
  meter: boolean;
  /** Subscribed channels and the rate each was sent with. */
  channels: Partial<Record<SubscriptionChannel, number>>;
  /** When the point was first subscribed in this connection. Silence is measured from here until a value arrives. */
  subscribedAt: number;
  /** Last time a SUBSCRIBE was sent for this point (also the throttle for watchdog resubscribes). */
  lastSubscribeAt: number;
  /** Last value message received for this point, in the manager's clock. */
  lastSeen: number | undefined;
  stale: boolean;
}

interface WantedPoint {
  objectAddress: number;
  paramId: number;
  meter: boolean;
  channels: Partial<Record<SubscriptionChannel, number>>;
}

export interface SubscriptionManagerOptions {
  /** Writes one packet to the DSP. Returns false when it was not sent (for example, not connected). */
  send: (packet: Buffer) => boolean;
  stale?: StaleSink | undefined;
  /** Injected clock, in ms. Default Date.now. */
  now?: (() => number) | undefined;
  timing?: SubscriptionTiming | undefined;
}

export class SubscriptionManager {
  private base: DspSubscriptionTarget[] = [];
  private meterCandidates: DspSubscriptionTarget[] = [];
  private meterWatchers = 0;
  private readonly points = new Map<string, PointState>();
  private readonly send: (packet: Buffer) => boolean;
  private readonly stale: StaleSink | undefined;
  private readonly clock: () => number;
  private readonly timing: SubscriptionTiming;

  constructor(options: SubscriptionManagerOptions) {
    this.send = options.send;
    this.stale = options.stale;
    this.clock = options.now ?? Date.now;
    this.timing = options.timing ?? readSubscriptionTiming();
  }

  /** The manager's clock, in ms. */
  now(): number {
    return this.clock();
  }

  get meterWatcherCount(): number {
    return this.meterWatchers;
  }

  /** Replaces the plan and sends the difference. */
  configure(plan: DspSubscriptionPlan): void {
    this.base = plan.base;
    this.meterCandidates = plan.meters;
    this.apply();
  }

  /** A meter watcher attached (an SSE client). */
  acquireMeters(): void {
    this.meterWatchers += 1;
    this.apply();
  }

  /** A meter watcher went away. Extra releases are ignored. */
  releaseMeters(): void {
    if (this.meterWatchers > 0) this.meterWatchers -= 1;
    this.apply();
  }

  /** The socket is up: the device has no subscriptions, so subscribe to everything wanted again. */
  onConnected(): void {
    for (const st of this.points.values()) this.setStale(st, false);
    this.points.clear();
    this.apply();
  }

  /** The socket dropped. Every subscribed value is now unverified, so mark it stale. */
  onDisconnected(): void {
    for (const st of this.points.values()) this.setStale(st, true);
  }

  /** A SET / SET PERCENT arrived for this parameter. Refreshes lastSeen and clears the stale flag. */
  noteValue(objectAddress: number, paramId: number): void {
    const st = this.points.get(pointKey(objectAddress, paramId));
    if (!st) return;
    st.lastSeen = this.clock();
    this.setStale(st, false);
  }

  /** When a value last arrived for a subscribed point, in the manager's clock. */
  lastSeenAt(objectAddress: number, paramId: number): number | undefined {
    return this.points.get(pointKey(objectAddress, paramId))?.lastSeen;
  }

  isSubscribed(objectAddress: number, paramId: number, channel: SubscriptionChannel = 'state'): boolean {
    return this.points.get(pointKey(objectAddress, paramId))?.channels[channel] !== undefined;
  }

  /** Number of points with at least one subscribed channel. */
  get subscribedCount(): number {
    return this.points.size;
  }

  /**
   * The watchdog. A subscribed point silent past its threshold is marked stale and, at most once
   * per threshold window, subscribed again (the device answers a SUBSCRIBE with the current value).
   */
  checkStale(): void {
    const now = this.clock();
    for (const st of this.points.values()) {
      const rateMs = st.channels.state ?? st.channels.percent ?? DEFAULT_STATE_RATE_MS;
      const threshold = staleThresholdMs(st.meter, rateMs, this.timing);
      const silentFor = now - (st.lastSeen ?? st.subscribedAt);
      if (silentFor <= threshold) continue;
      this.setStale(st, true);
      if (now - st.lastSubscribeAt < threshold) continue;
      for (const channel of CHANNELS) {
        const r = st.channels[channel];
        if (r === undefined) continue;
        if (this.transmit(subscribePacket({ objectAddress: st.objectAddress, paramId: st.paramId, channel, rateMs: r }))) {
          st.lastSubscribeAt = now;
        }
      }
    }
  }

  /**
   * Diffs the wanted set against the subscribed set and sends only the difference. Nothing is
   * recorded for a packet the transport did not take, so the next apply tries again.
   */
  apply(): void {
    const wanted = this.wanted();
    const now = this.clock();

    for (const [key, st] of [...this.points]) {
      if (wanted.has(key)) continue;
      this.unsubscribeAll(st);
      if (this.isEmpty(st)) this.drop(key, st);
    }

    for (const [key, w] of wanted) {
      let st = this.points.get(key);
      if (!st) {
        st = {
          objectAddress: w.objectAddress,
          paramId: w.paramId,
          meter: w.meter,
          channels: {},
          subscribedAt: now,
          lastSubscribeAt: now,
          lastSeen: undefined,
          stale: false,
        };
        this.points.set(key, st);
      }
      for (const channel of CHANNELS) {
        const want = w.channels[channel];
        const have = st.channels[channel];
        if (want === undefined) {
          if (have !== undefined) this.unsubscribeChannel(st, channel);
        } else if (have !== want) {
          const sent = this.transmit(subscribePacket({ objectAddress: st.objectAddress, paramId: st.paramId, channel, rateMs: want }));
          if (sent) {
            st.channels[channel] = want;
            st.lastSubscribeAt = now;
          }
        }
      }
      if (this.isEmpty(st)) this.drop(key, st);
    }
  }

  /** Watch-plan points plus meter points while there are meter watchers. Base wins over meter candidates. */
  private wanted(): Map<string, WantedPoint> {
    const out = new Map<string, WantedPoint>();
    const add = (t: DspSubscriptionTarget): void => {
      const key = pointKey(t.objectAddress, t.paramId);
      let w = out.get(key);
      if (!w) {
        w = { objectAddress: t.objectAddress, paramId: t.paramId, meter: t.meter, channels: {} };
        out.set(key, w);
      }
      if (w.channels[t.channel] === undefined) w.channels[t.channel] = t.rateMs;
    };
    for (const t of this.base) add(t);
    if (this.meterWatchers > 0) for (const t of this.meterCandidates) add(t);
    return out;
  }

  private unsubscribeAll(st: PointState): void {
    for (const channel of CHANNELS) {
      if (st.channels[channel] !== undefined) this.unsubscribeChannel(st, channel);
    }
  }

  private unsubscribeChannel(st: PointState, channel: SubscriptionChannel): void {
    const sent = this.transmit(unsubscribePacket({ objectAddress: st.objectAddress, paramId: st.paramId, channel }));
    if (sent) delete st.channels[channel];
  }

  private isEmpty(st: PointState): boolean {
    return st.channels.state === undefined && st.channels.percent === undefined;
  }

  private drop(key: string, st: PointState): void {
    this.setStale(st, false);
    this.points.delete(key);
  }

  private setStale(st: PointState, stale: boolean): void {
    if (st.stale === stale) return;
    st.stale = stale;
    this.stale?.setStale(st.objectAddress, st.paramId, stale);
  }

  /** The only way a packet leaves this module. Refuses any message type but the four subscription ones. */
  private transmit(packet: Buffer): boolean {
    return this.send(assertSubscriptionPacket(packet));
  }
}
