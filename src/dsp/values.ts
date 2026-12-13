/**
 * Value codec and read cache for London DI DSP values.
 *
 * Raw values are 32-bit signed integers on the wire (big-endian). Scalings:
 * - gain: dB >= -10 → raw = dB * 10000; dB < -10 → raw = -log10(|dB| / 10) * 200000 - 100000.
 * - frequency: raw = log10(Hz) * 1000000.
 * - meter: raw = dB * 10000.
 * - percent: 1 % = 65536 (100 % = 6553600).
 * Pure functions and an in-memory cache: no I/O, no network.
 */

import { MSG_SET, MSG_SET_PERCENT } from '../protocol/london-di.js';
import { DSP_POINTS, type DspPoint } from './points.js';

export const GAIN_MIN_DB = -80;
export const GAIN_MAX_DB = 10;
const GAIN_KNEE_DB = -10;
const GAIN_KNEE_RAW = -100000;
const GAIN_LOG_SCALE = 200000;
const GAIN_DB_SCALE = 10000;
const FREQ_SCALE = 1000000;
const PERCENT_SCALE = 65536;

/** Converts a London DI gain raw value to dB. */
export function gainRawToDb(raw: number): number {
  if (raw >= GAIN_KNEE_RAW) {
    return raw / GAIN_DB_SCALE;
  }
  // Inverse of raw = -log10(|dB| / 10) * 200000 - 100000 for dB < -10.
  return -10 * Math.pow(10, -(raw - GAIN_KNEE_RAW) / GAIN_LOG_SCALE);
}

/** Converts dB to a London DI gain raw value (clamped to -80..+10 dB, rounded to an integer). */
export function dbToGainRaw(db: number): number {
  const clamped = Math.max(GAIN_MIN_DB, Math.min(GAIN_MAX_DB, db));
  if (clamped >= GAIN_KNEE_DB) {
    return Math.round(clamped * GAIN_DB_SCALE);
  }
  return Math.round(-Math.log10(-clamped / 10) * GAIN_LOG_SCALE + GAIN_KNEE_RAW);
}

/** Converts a London DI frequency raw value to Hz. */
export function freqRawToHz(raw: number): number {
  return Math.pow(10, raw / FREQ_SCALE);
}

/** Converts Hz to a London DI frequency raw value (rounded to an integer). */
export function hzToFreqRaw(hz: number): number {
  if (!(hz > 0)) {
    throw new RangeError(`frequency must be positive: ${hz}`);
  }
  return Math.round(Math.log10(hz) * FREQ_SCALE);
}

/** Converts a London DI meter raw value to dB. */
export function meterRawToDb(raw: number): number {
  return raw / GAIN_DB_SCALE;
}

/** Converts a London DI percent raw value to percent (0..100). */
export function percentRawToPercent(raw: number): number {
  return raw / PERCENT_SCALE;
}

/** Converts percent (0..100) to a London DI percent raw value (rounded to an integer). */
export function percentToRaw(percent: number): number {
  return Math.round(percent * PERCENT_SCALE);
}

/** Latest values for one parameter. Stored entries carry no stale flag; `get()` adds it. */
export interface DspCacheEntry {
  raw?: number;
  percent?: number;
  /** Time of the last value message (same as `lastSeenAt`, kept for existing callers). */
  at: string;
  /** Time of the last SET / SET PERCENT received for this parameter. */
  lastSeenAt: string;
  /** True while the subscription watchdog considers this value out of date (B7). */
  stale: boolean;
  /** How the value arrived: a standing subscription, or a one-shot sweep read (B8). */
  source: DspCacheSource;
}

export type DspCacheSource = 'subscribe' | 'sweep';

/** A SET (0x88) or SET PERCENT (0x8D) body, decoded to its address and raw value. */
export interface AddressedValue {
  msgType: number;
  objectAddress: number;
  paramId: number;
  value: number;
}

export interface DspSnapshotItem {
  pointId: string;
  /** Raw key `o<objectAddress>.p<paramId>`. Stable across renames. */
  key: string;
  raw: number | undefined;
  percent: number | undefined;
  /**
   * Decoded by point kind: gain/meter → dB, frequency → Hz, mute/onoff/bypass/polarity → boolean,
   * enum → its value string (generated catalog only); others raw.
   */
  value: number | boolean | string | null;
  at: string;
  /** Time of the last value message for this parameter. */
  lastSeenAt: string;
  /** True while the subscription watchdog considers the value out of date. */
  stale: boolean;
  source: DspCacheSource;
}

/** Raw key of an address: `o<objectAddress>.p<paramId>`. */
export function rawKeyOf(objectAddress: number, paramId: number): string {
  return `o${objectAddress}.p${paramId}`;
}

function keyOf(objectAddress: number, paramId: number): string {
  return `${objectAddress}:${paramId}`;
}

/** Decodes a raw value by point kind. Returns null when there is no raw value. */
function decodeValue(point: DspPoint, raw: number | undefined): number | boolean | null {
  if (raw === undefined) return null;
  switch (point.kind) {
    case 'gain':
      return gainRawToDb(raw);
    case 'meter':
      return meterRawToDb(raw);
    case 'frequency':
      return freqRawToHz(raw);
    case 'mute':
    case 'onoff':
    case 'bypass':
    case 'polarity':
      return raw !== 0;
    default:
      return raw;
  }
}

/** Index from `${objectAddress}:${paramId}` to catalog point, built once. */
const POINT_INDEX: ReadonlyMap<string, DspPoint> = (() => {
  const index = new Map<string, DspPoint>();
  for (const p of DSP_POINTS) {
    const k = keyOf(p.objectAddress, p.paramId);
    if (!index.has(k)) index.set(k, p);
  }
  return index;
})();

/** The built-in hand-catalog point at an address, if there is one. */
export function builtinPointFor(objectAddress: number, paramId: number): DspPoint | undefined {
  return POINT_INDEX.get(keyOf(objectAddress, paramId));
}

/**
 * Decodes a London DI message body (no STX/ETX/checksum) when it is a value message.
 * Body layout: byte 0 msg type, 1-2 node, 3 VD, 4-6 object id, 7-8 param id, 9-12 value (int32 BE).
 * Only SET (0x88) and SET PERCENT (0x8D) are value messages; anything else, or a short body, gives null.
 */
export function parseValueMessage(body: Buffer): AddressedValue | null {
  if (body.length < 13) return null;
  const msgType = body[0]!;
  if (msgType !== MSG_SET && msgType !== MSG_SET_PERCENT) return null;
  return {
    msgType,
    objectAddress: body.readUIntBE(4, 3),
    paramId: body.readUInt16BE(7),
    value: body.readInt32BE(9),
  };
}

/** Cache of the latest raw and percent values per DSP parameter, for any address (built-in or generated). */
export class DspValueCache {
  private readonly entries = new Map<string, Omit<DspCacheEntry, 'stale'>>();
  private readonly staleKeys = new Set<string>();

  /** Entry for a catalog point, if any value has been seen. */
  get(point: DspPoint): DspCacheEntry | undefined {
    return this.getAt(point.objectAddress, point.paramId);
  }

  /** Entry for an address, if any value has been seen. */
  getAt(objectAddress: number, paramId: number): DspCacheEntry | undefined {
    const k = keyOf(objectAddress, paramId);
    const e = this.entries.get(k);
    return e ? { ...e, stale: this.staleKeys.has(k) } : undefined;
  }

  setRaw(
    objectAddress: number,
    paramId: number,
    raw: number,
    at: string = new Date().toISOString(),
    source: DspCacheSource = 'subscribe',
  ): void {
    const k = keyOf(objectAddress, paramId);
    const prev = this.entries.get(k);
    this.entries.set(k, { ...(prev ?? {}), raw, at, lastSeenAt: at, source });
  }

  setPercent(
    objectAddress: number,
    paramId: number,
    percent: number,
    at: string = new Date().toISOString(),
    source: DspCacheSource = 'subscribe',
  ): void {
    const k = keyOf(objectAddress, paramId);
    const prev = this.entries.get(k);
    this.entries.set(k, { ...(prev ?? {}), percent, at, lastSeenAt: at, source });
  }

  /** Marks a parameter's cached value stale (or fresh again). Works before any value has arrived. */
  setStale(objectAddress: number, paramId: number, stale: boolean): void {
    const k = keyOf(objectAddress, paramId);
    if (stale) this.staleKeys.add(k);
    else this.staleKeys.delete(k);
  }

  isStale(objectAddress: number, paramId: number): boolean {
    return this.staleKeys.has(keyOf(objectAddress, paramId));
  }

  /**
   * Stores a SET / SET PERCENT body for any address (the value cache for generated catalog points
   * needs this). Returns the decoded address, or null when the body is not a value message.
   */
  applyAddressedMessage(
    body: Buffer,
    at: string = new Date().toISOString(),
    source: DspCacheSource = 'subscribe',
  ): AddressedValue | null {
    const hit = parseValueMessage(body);
    if (!hit) return null;
    if (hit.msgType === MSG_SET) {
      this.setRaw(hit.objectAddress, hit.paramId, hit.value, at, source);
    } else {
      this.setPercent(hit.objectAddress, hit.paramId, percentRawToPercent(hit.value), at, source);
    }
    return hit;
  }

  /**
   * Updates the cache from a decoded London DI message body (no STX/ETX/checksum).
   * Handles SET (0x88 → raw) and SET PERCENT (0x8D → percent). Returns the built-in point that
   * changed, or null for short bodies, other message types and addresses outside the built-in catalog.
   */
  applyLondonDiMessage(body: Buffer, at: string = new Date().toISOString()): DspPoint | null {
    const hit = parseValueMessage(body);
    if (!hit) return null;
    const point = POINT_INDEX.get(keyOf(hit.objectAddress, hit.paramId));
    if (!point) return null;
    this.applyAddressedMessage(body, at);
    return point;
  }

  /** Decoded view of the cached value for one catalog point, or undefined if none has been seen. */
  item(point: DspPoint): DspSnapshotItem | undefined {
    const entry = this.get(point);
    if (!entry) return undefined;
    return {
      pointId: point.id,
      key: rawKeyOf(point.objectAddress, point.paramId),
      raw: entry.raw,
      percent: entry.percent,
      value: decodeValue(point, entry.raw),
      at: entry.at,
      lastSeenAt: entry.lastSeenAt,
      stale: entry.stale,
      source: entry.source,
    };
  }

  /** One item per catalog point that has a cached value, in catalog order. */
  snapshot(): DspSnapshotItem[] {
    const out: DspSnapshotItem[] = [];
    for (const point of DSP_POINTS) {
      const it = this.item(point);
      if (it) out.push(it);
    }
    return out;
  }
}
