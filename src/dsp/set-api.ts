/**
 * Request parsing for the DSP set API (B7). Turns HTTP bodies into change items for the gate.
 *
 * Pure: no I/O and no sends. Every route built on these functions only PROPOSES a change; the gate
 * sends packets after the final confirmation (POST /api/v1/dsp/changes/:id/confirm).
 */

import type { ChangeItem, DspPointValue } from './gate.js';
import { ROUTER_INPUTS, ROUTER_OUTPUTS } from './points.js';

export type DspSetErrorCode = 'bad_body' | 'empty_change' | 'bad_crosspoint';

/** Request-shape error, mapped to HTTP 400 by the server. Gate errors are DspGateError. */
export class DspSetError extends Error {
  public readonly code: DspSetErrorCode;

  constructor(code: DspSetErrorCode, message: string) {
    super(message);
    this.name = 'DspSetError';
    this.code = code;
  }
}

type Obj = Record<string, unknown>;

function badBody(message: string): DspSetError {
  return new DspSetError('bad_body', message);
}

function asObject(value: unknown, path: string): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw badBody(`${path} must be an object`);
  }
  return value as Obj;
}

/** A missing or null body counts as an empty object (the caller then gets empty_change). */
function optionalObject(value: unknown, path: string): Obj {
  if (value === undefined || value === null) return {};
  return asObject(value, path);
}

function optionalNumber(obj: Obj, key: string, path: string): number | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw badBody(`${path}.${key} must be a finite number`);
  }
  return v;
}

function optionalBoolean(obj: Obj, key: string, path: string): boolean | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') {
    throw badBody(`${path}.${key} must be a boolean`);
  }
  return v;
}

function optionalArray(value: unknown, path: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw badBody(`${path} must be an array`);
  return value;
}

function point(pointId: string, value: DspPointValue): ChangeItem {
  return { kind: 'point', pointId, value };
}

function ensureNonEmpty(items: ChangeItem[]): ChangeItem[] {
  if (items.length === 0) {
    throw new DspSetError('empty_change', 'give at least one field to change');
  }
  return items;
}

/** POST /api/v1/dsp/changes: body {changes:[{point, value}]}. */
export function pointChangesFromBody(body: unknown): ChangeItem[] {
  const b = asObject(body, 'body');
  if (!Array.isArray(b.changes)) {
    throw badBody('body.changes must be an array of {point, value}');
  }
  const items = b.changes.map((entry, idx) => {
    const e = asObject(entry, `changes[${idx}]`);
    const pointId = e.point;
    const value = e.value;
    if (typeof pointId !== 'string' || pointId.length === 0) {
      throw badBody(`changes[${idx}].point must be a non-empty string`);
    }
    if (typeof value !== 'number' && typeof value !== 'boolean') {
      throw badBody(`changes[${idx}].value must be a number or a boolean`);
    }
    return point(pointId, value);
  });
  return ensureNonEmpty(items);
}

/** POST /api/v1/dsp/points/:id: body {value}. The id is a raw key, slug or alias; the gate resolves it (B11). */
export function pointValueChangesFromBody(pointId: string, body: unknown): ChangeItem[] {
  const b = asObject(body, 'body');
  const value = b.value;
  if (typeof value !== 'number' && typeof value !== 'boolean') {
    throw badBody('body.value must be a number or a boolean');
  }
  return [point(pointId, value)];
}

/** POST /api/v1/dsp/sakasti: {gainDb?, muted?, hpf?: {bypass?, frequencyHz?}, eq?: [{band, bypass?, frequencyHz?, boostCutDb?}]}. */
export function sakastiChangesFromBody(body: unknown): ChangeItem[] {
  const b = optionalObject(body, 'body');
  const items: ChangeItem[] = [];

  const gainDb = optionalNumber(b, 'gainDb', 'body');
  if (gainDb !== undefined) items.push(point('sakasti.gain', gainDb));

  const muted = optionalBoolean(b, 'muted', 'body');
  if (muted !== undefined) items.push(point('sakasti.mute', muted));

  if (b.hpf !== undefined) {
    const hpf = asObject(b.hpf, 'body.hpf');
    const bypass = optionalBoolean(hpf, 'bypass', 'body.hpf');
    if (bypass !== undefined) items.push(point('sakasti.hpf.bypass', bypass));
    const frequencyHz = optionalNumber(hpf, 'frequencyHz', 'body.hpf');
    if (frequencyHz !== undefined) items.push(point('sakasti.hpf.frequency', frequencyHz));
  }

  optionalArray(b.eq, 'body.eq').forEach((entry, idx) => {
    const path = `body.eq[${idx}]`;
    const e = asObject(entry, path);
    const band = optionalNumber(e, 'band', path);
    if (band === undefined || !Number.isInteger(band) || band < 0) {
      throw badBody(`${path}.band must be a whole number >= 0`);
    }
    const base = `sakasti.eq.b${band}`;
    const bypass = optionalBoolean(e, 'bypass', path);
    if (bypass !== undefined) items.push(point(`${base}.bypass`, bypass));
    const frequencyHz = optionalNumber(e, 'frequencyHz', path);
    if (frequencyHz !== undefined) items.push(point(`${base}.frequency`, frequencyHz));
    const boostCutDb = optionalNumber(e, 'boostCutDb', path);
    if (boostCutDb !== undefined) items.push(point(`${base}.boostcut`, boostCutDb));
  });

  return ensureNonEmpty(items);
}

function parseIndex(raw: string, max: number, name: string): number {
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new DspSetError('bad_crosspoint', `${name} must be 1..${max}, got ${raw}`);
  }
  return n;
}

/** Router crosspoint indices (1-based). Anything outside 1..14 is bad_crosspoint. */
export function parseCrosspoint(inRaw: string, outRaw: string): { input: number; output: number } {
  return {
    input: parseIndex(inRaw, ROUTER_INPUTS.length, 'input'),
    output: parseIndex(outRaw, ROUTER_OUTPUTS.length, 'output'),
  };
}

/** POST /api/v1/dsp/router/:in/:out: {on?, gainDb?}. */
export function routerChangesFromBody(inRaw: string, outRaw: string, body: unknown): ChangeItem[] {
  const { input, output } = parseCrosspoint(inRaw, outRaw);
  const b = optionalObject(body, 'body');
  const base = `router.in${input}.out${output}`;
  const items: ChangeItem[] = [];
  const on = optionalBoolean(b, 'on', 'body');
  if (on !== undefined) items.push(point(`${base}.on`, on));
  const gainDb = optionalNumber(b, 'gainDb', 'body');
  if (gainDb !== undefined) items.push(point(`${base}.gain`, gainDb));
  return ensureNonEmpty(items);
}

/** POST /api/v1/dsp/inputs/video: {left?: {gainDb?, muted?}, right?: {gainDb?, muted?}} (card C ch3 / ch4). */
export function videoChangesFromBody(body: unknown): ChangeItem[] {
  const b = optionalObject(body, 'body');
  const items: ChangeItem[] = [];
  const sides: Array<{ key: 'left' | 'right'; channel: number }> = [
    { key: 'left', channel: 3 },
    { key: 'right', channel: 4 },
  ];
  for (const { key, channel } of sides) {
    if (b[key] === undefined) continue;
    const path = `body.${key}`;
    const ch = asObject(b[key], path);
    const gainDb = optionalNumber(ch, 'gainDb', path);
    if (gainDb !== undefined) items.push(point(`card.c.ch${channel}.gain`, gainDb));
    const muted = optionalBoolean(ch, 'muted', path);
    if (muted !== undefined) items.push(point(`card.c.ch${channel}.mute`, muted));
  }
  return ensureNonEmpty(items);
}
