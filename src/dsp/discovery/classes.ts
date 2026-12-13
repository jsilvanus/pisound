/**
 * Parameter class map and codecs for Audio Architect design parameters (pure, no I/O).
 *
 * Each design parameter carries a `ClassID` that gives its value type. `classify()` maps the class
 * to a `DiscoveryKind` and to its trait flags; `codecFor()` decodes raw DSP integers to display
 * values and units, and encodes display values back to raw where that is safe.
 *
 * Scalings that already exist in `values.ts` (gain, frequency, mute) are `verified: true` when the
 * class is one that points.ts already treats as verified. Everything else is `verified: false`:
 * it is decoded for display only and never encoded. Unknown classes map to kind `raw`.
 *
 * The class ids below are the ones observed in real BLU-100 designs (2026-12-13). Names and ranges
 * are not part of the public repo; only the mapping is.
 */

import type { DspKind } from '../points.js';
import { dbToGainRaw, freqRawToHz, gainRawToDb, GAIN_MAX_DB, GAIN_MIN_DB, hzToFreqRaw, meterRawToDb } from '../values.js';

/** Value kinds used by the discovery layer. Superset of the hand catalog's DspKind. */
export type DiscoveryKind = DspKind | 'bool' | 'enum' | 'threshold' | 'ratio' | 'time' | 'bitmask' | 'string' | 'raw';

export interface ClassOptions {
  /** Design minimum (raw), or null when the design does not give one. */
  min?: number | null;
  /** Design maximum (raw), or null when the design does not give one. */
  max?: number | null;
  /** True when the parameter carries SoundwebStateVariableValues (enum labels). */
  hasValueStrings?: boolean;
}

export interface ParamClass {
  classId: number;
  kind: DiscoveryKind;
  /** Display unit, or null when the value has none (or the scale is unknown). */
  unit: string | null;
  /** True only when the raw scaling is already confirmed (values.ts and points.ts). */
  verified: boolean;
  /** False for string parameters, which are never sent SUBSCRIBE. */
  subscribable: boolean;
  /** True only for verified kinds with a safe encoder. The label layer still decides writes. */
  editable: boolean;
}

export type DisplayValue = number | boolean | string | null;

export interface DecodedValue {
  value: DisplayValue;
  unit: string | null;
}

export interface ParamCodec {
  readonly cls: ParamClass;
  /** Decodes a raw DSP integer to a display value and unit. Strings never decode (null). */
  decode(raw: number): DecodedValue;
  /** Encodes a display value to a raw DSP integer, or null when the codec is not safe for it. */
  encode(value: DisplayValue): number | null;
}

/** Scale used by the unverified threshold, ratio and boost/cut kinds: raw = value * 10000. */
const UNVERIFIED_DECIMAL_SCALE = 10000;

const EDITABLE_KINDS: ReadonlySet<DiscoveryKind> = new Set<DiscoveryKind>(['gain', 'mute', 'frequency']);

/** True only for a verified kind with a safe encoder (gain, mute, frequency). The write gate uses this (B11). */
export function isEditableKind(kind: DiscoveryKind, verified: boolean): boolean {
  return verified && EDITABLE_KINDS.has(kind);
}

function isZeroOneRange(opts: ClassOptions): boolean {
  return (opts.min ?? 0) === 0 && (opts.max ?? 1) === 1;
}

/** Maps a design parameter class to its kind and traits. Unknown classes map to `raw`. */
export function classify(classId: number, name: string, opts: ClassOptions = {}): ParamClass {
  const make = (kind: DiscoveryKind, unit: string | null, verified: boolean, subscribable = true): ParamClass => ({
    classId,
    kind,
    unit,
    verified,
    subscribable,
    editable: isEditableKind(kind, verified),
  });

  switch (classId) {
    case 106: // fader gain, dB (raw gain codec in values.ts)
      return make('gain', 'dB', true);
    case 107: // meter / reference level; a name of Meter or Level is a meter, others are gain-range dB
      return /\b(meter|level)\b/i.test(name) ? make('meter', 'dB', false) : make('gain', 'dB', false);
    case 111: // mute
      return make('mute', null, true);
    case 112: // bool (polarity, solo)
      return make('bool', null, false);
    case 113: // switch: enum when value strings exist, otherwise bool-like
      if (opts.hasValueStrings) return make('enum', null, false);
      return make(isZeroOneRange(opts) ? 'bool' : 'enum', null, false);
    case 117: // delay, raw scale unknown
      return make('delay', null, false);
    case 118: // threshold, dB
      return make('threshold', 'dB', false);
    case 119: // ratio / slope
      return make('ratio', ':1', false);
    case 121: // frequency, log10 Hz * 1e6 (values.ts)
      return make('frequency', 'Hz', true);
    case 123: // enum filter type
      return make('enum', null, false);
    case 124: // enum slope
      return make('enum', null, false);
    case 125: // width, raw scale unknown
      return make('width', null, false);
    case 126: // boost/cut, dB
      return make('boostcut', 'dB', false);
    case 131: // time constant (attack, release, speed)
      return make('time', null, false);
    case 138: // small integer enum
      return make('enum', null, false);
    case 905: // raw bitmask
      return make('bitmask', null, false);
    case 918: // signal / naming strings: never subscribed, never edited
    case 919:
    case 920:
      return make('string', null, false, false);
    default:
      return make('raw', null, false);
  }
}

/** Kind for a design parameter class. Unknown classes return `raw`. */
export function classIdToKind(classId: number, name: string, opts: ClassOptions = {}): DiscoveryKind {
  return classify(classId, name, opts).kind;
}

function rangeAllows(raw: number, opts: ClassOptions): boolean {
  // One raw step of slack: design bounds are rounded differently from the dB or Hz conversion.
  if (opts.min !== null && opts.min !== undefined && raw < opts.min - 1) return false;
  if (opts.max !== null && opts.max !== undefined && raw > opts.max + 1) return false;
  return true;
}

/**
 * Builds the codec for a parameter. `valueStrings` are the enum labels, used for display only.
 * Encoders exist only for verified, editable kinds (gain, frequency, mute); all others return null.
 */
export function codecFor(cls: ParamClass, opts: ClassOptions & { valueStrings?: readonly string[] } = {}): ParamCodec {
  const labels = opts.valueStrings ?? [];
  const unitOnly = (value: DisplayValue): DecodedValue => ({ value, unit: cls.unit });

  switch (cls.kind) {
    case 'gain':
      return {
        cls,
        decode: (raw) => unitOnly(gainRawToDb(raw)),
        encode: (value) => {
          if (!cls.editable || typeof value !== 'number' || !Number.isFinite(value)) return null;
          if (value < GAIN_MIN_DB || value > GAIN_MAX_DB) return null;
          const raw = dbToGainRaw(value);
          return rangeAllows(raw, opts) ? raw : null;
        },
      };
    case 'frequency':
      return {
        cls,
        decode: (raw) => unitOnly(freqRawToHz(raw)),
        encode: (value) => {
          if (!cls.editable || typeof value !== 'number' || !(value > 0) || !Number.isFinite(value)) return null;
          const raw = hzToFreqRaw(value);
          return rangeAllows(raw, opts) ? raw : null;
        },
      };
    case 'mute':
      return {
        cls,
        decode: (raw) => unitOnly(raw !== 0),
        encode: (value) => {
          if (!cls.editable || typeof value !== 'boolean') return null;
          return value ? 1 : 0;
        },
      };
    case 'meter':
      return { cls, decode: (raw) => unitOnly(meterRawToDb(raw)), encode: () => null };
    case 'threshold':
    case 'boostcut':
    case 'ratio':
      // Unverified decimal scale (raw = value * 10000): display only.
      return { cls, decode: (raw) => unitOnly(raw / UNVERIFIED_DECIMAL_SCALE), encode: () => null };
    case 'bool':
    case 'onoff':
    case 'bypass':
    case 'polarity':
      // Boolean kinds (the hand catalog's onoff, bypass and polarity points decode the same way).
      return { cls, decode: (raw) => unitOnly(raw !== 0), encode: () => null };
    case 'enum':
      return {
        cls,
        decode: (raw) => {
          const label = labels[raw];
          return { value: labels.length > 0 && label !== undefined && raw >= 0 ? label : raw, unit: null };
        },
        encode: () => null,
      };
    case 'string':
      return { cls, decode: () => ({ value: null, unit: null }), encode: () => null };
    default:
      // delay, width, time, bitmask and raw: the raw integer is shown as it is.
      return { cls, decode: (raw) => ({ value: raw, unit: null }), encode: () => null };
  }
}

/**
 * Raw value for an editable kind, or null when the value is not encodable: not an editable kind,
 * out of the codec's range, or outside the design's min/max. The write gate maps null to out_of_range.
 */
export function encodeEditable(
  kind: DiscoveryKind,
  verified: boolean,
  value: DisplayValue,
  opts: ClassOptions = {},
): number | null {
  const cls: ParamClass = { classId: -1, kind, unit: null, verified, subscribable: true, editable: isEditableKind(kind, verified) };
  return codecFor(cls, opts).encode(value);
}

/** Convenience: classify and build the codec in one call. */
export function classCodec(classId: number, name: string, opts: ClassOptions & { valueStrings?: readonly string[] } = {}): ParamCodec {
  return codecFor(classify(classId, name, opts), opts);
}
