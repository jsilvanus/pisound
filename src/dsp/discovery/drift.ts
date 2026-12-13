/**
 * Drift report (B9): compares the last one-shot sweep and the live value cache with the design
 * values in the catalog. Read only: this module takes no socket and cannot send a packet. It reads
 * the effective catalog, the last completed sweep (its confirmed and unconfirmed keys) and the
 * value cache.
 *
 * - unconfirmed: points the design has but the DSP did not answer in the last sweep.
 * - differing: confirmed points whose live raw value is not the design value. Meters (live levels),
 *   string parameters and other volatile kinds are skipped. Mutes and gains that differ are flagged
 *   `notable` (for example a microphone left muted).
 * - catalogStale: the design file at PISOUND_DSP_DESIGN_PATH has a different SHA-256 than the
 *   catalog was imported from. False when the path is not set.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { codecFor, type DisplayValue } from './classes.js';
import type { EffectiveCatalog, EffectivePoint } from './labels.js';
import type { CompletedSweep } from './sweep.js';
import type { DspValueCache } from '../values.js';

export const DRIFT_SKIP_KINDS: ReadonlySet<string> = new Set(['meter', 'string']);
export const NOTABLE_KINDS: ReadonlySet<string> = new Set(['mute', 'gain']);

export interface DriftUnconfirmed {
  key: string;
  label: string;
  objectAddress: number;
}

export interface DriftItem {
  key: string;
  label: string;
  objectAddress: number;
  designValue: number;
  liveValue: number;
  decoded: { design: DisplayValue; live: DisplayValue; unit: string | null };
  notable: boolean;
}

export interface DriftReport {
  state: 'ok' | 'no_sweep';
  hint?: string;
  sweepId: string | null;
  sweepAt: string | null;
  /** Set when the report was limited to one object (?objectAddress=). */
  objectAddress: number | null;
  catalogStale: boolean;
  catalogSha256: string | null;
  designFileSha256: string | null;
  unconfirmed: DriftUnconfirmed[];
  differing: DriftItem[];
  counts: { unconfirmed: number; confirmed: number; differing: number; notable: number };
  warnings: string[];
}

export interface DriftOptions {
  /** SHA-256 of the design file now at PISOUND_DSP_DESIGN_PATH. Undefined when the path is unset or missing. */
  designFileSha256?: string | undefined;
  /** Limit the report to points of this object. */
  objectAddress?: number | undefined;
  /** Extra warnings from the caller (for example a missing design file). */
  warnings?: readonly string[] | undefined;
}

export const NO_SWEEP_HINT = 'No sweep has run yet. Start one with POST /api/v1/dsp/sweep (or pisound dsp sweep --all --wait), then read this report again.';

/** SHA-256 (hex) of a file's bytes. */
export async function sha256OfFile(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

/** Builds the drift report. Pure: no I/O beyond the given objects. */
export function buildDriftReport(
  catalog: EffectiveCatalog,
  lastSweep: CompletedSweep | undefined,
  cache: DspValueCache,
  opts: DriftOptions = {},
): DriftReport {
  const catalogSha256 = catalog.catalogSha256 ?? null;
  const designFileSha256 = opts.designFileSha256 ?? null;
  const catalogStale = opts.designFileSha256 !== undefined && opts.designFileSha256 !== catalogSha256;
  const objectAddress = opts.objectAddress ?? null;
  const warnings = [...(opts.warnings ?? [])];
  const inScope = (p: EffectivePoint): boolean => objectAddress === null || p.objectAddress === objectAddress;

  const base = { objectAddress, catalogStale, catalogSha256, designFileSha256, warnings };
  if (!lastSweep) {
    return {
      ...base,
      state: 'no_sweep',
      hint: NO_SWEEP_HINT,
      sweepId: null,
      sweepAt: null,
      unconfirmed: [],
      differing: [],
      counts: { unconfirmed: 0, confirmed: 0, differing: 0, notable: 0 },
    };
  }

  const byKey = new Map(catalog.list().map((p) => [p.key, p] as const));

  // Unconfirmed: keys the sweep could not read. A key no longer in the catalog is counted as a warning.
  const unconfirmed: DriftUnconfirmed[] = [];
  let missing = 0;
  for (const key of lastSweep.unconfirmed) {
    const p = byKey.get(key);
    if (!p) {
      missing += 1;
      continue;
    }
    if (inScope(p)) unconfirmed.push({ key, label: p.label, objectAddress: p.objectAddress });
  }
  if (missing > 0) warnings.push(`${missing} unconfirmed point(s) of the last sweep are no longer in the catalog`);

  // Differing: confirmed points with a design value whose live raw value is not the design value.
  const differing: DriftItem[] = [];
  let confirmed = 0;
  for (const key of lastSweep.confirmed) {
    const p = byKey.get(key);
    if (!p || !inScope(p)) continue;
    confirmed += 1;
    if (!p.subscribable || DRIFT_SKIP_KINDS.has(p.kind) || p.designValue === null) continue;
    const live = cache.getAt(p.objectAddress, p.paramId)?.raw;
    if (live === undefined || live === p.designValue) continue;

    const codec = codecFor(
      { classId: 0, kind: p.kind, unit: p.unit, verified: p.verified, subscribable: p.subscribable, editable: false },
      { min: p.min, max: p.max, ...(p.valueStrings ? { valueStrings: p.valueStrings } : {}) },
    );
    const designDecoded = codec.decode(p.designValue);
    const liveDecoded = codec.decode(live);
    differing.push({
      key: p.key,
      label: p.label,
      objectAddress: p.objectAddress,
      designValue: p.designValue,
      liveValue: live,
      decoded: { design: designDecoded.value, live: liveDecoded.value, unit: liveDecoded.unit },
      notable: NOTABLE_KINDS.has(p.kind),
    });
  }
  // Notable first, otherwise catalog order (the sweep list is already in catalog order).
  differing.sort((a, b) => Number(b.notable) - Number(a.notable));

  return {
    ...base,
    state: 'ok',
    sweepId: lastSweep.id,
    sweepAt: lastSweep.finishedAt,
    unconfirmed,
    differing,
    counts: {
      unconfirmed: unconfirmed.length,
      confirmed,
      differing: differing.length,
      notable: differing.filter((d) => d.notable).length,
    },
  };
}
