/**
 * Point catalog for the BSS London DSP (Audio Architect design, node 1, virtual device 3 = Audio).
 *
 * Object IDs are the object's `Address` as a 3-byte big-endian value on the wire.
 * Parameter IDs follow the class layouts documented in docs/plans/dsp-controls-plan-2026-12-06.md.
 * Pure data: no I/O, no network.
 */

// Type-only imports: discovery modules import values.ts, which reads DSP_POINTS at load time.
// loadEffectiveCatalog() imports them lazily to keep this module free of a runtime cycle.
import type { BasePoint, EffectiveCatalog, LabelLayer } from './discovery/labels.js';

export type DspZone = 'pa' | 'sakasti' | 'stream' | 'radio' | 'input' | 'meter';

/** All zones, in the order used by the docs. Label files must use one of these. */
export const DSP_ZONES: readonly DspZone[] = ['pa', 'sakasti', 'stream', 'radio', 'input', 'meter'];

export type DspKind =
  | 'gain'
  | 'mute'
  | 'onoff'
  | 'frequency'
  | 'boostcut'
  | 'width'
  | 'bypass'
  | 'meter'
  | 'delay'
  | 'polarity';

export interface DspPoint {
  id: string;
  label: string;
  objectAddress: number;
  paramId: number;
  kind: DspKind;
  zone: DspZone;
  writable: boolean;
  /** false until a live read confirms the scaling (delay and meter points). */
  verified: boolean;
}

export interface RouterInput {
  n: number;
  name: string;
}

export interface RouterOutput {
  n: number;
  name: string;
  zone: DspZone;
}

/** Object addresses (decimal, as in the design file). */
export const DSP_OBJECTS = {
  inputCardC: 3,
  outputCardD: 4,
  outputCardE: 5,
  subXo: 335,
  subEq: 336,
  routerP71: 334,
  micMixer: 260,
  wlMixer: 333,
  sakastiHpf: 337,
  sakastiEq: 338,
  kanttoriGain: 358,
  sakastiGain: 359,
  radioVol: 360,
  mainLrP72: 361,
  delaySivulaivat: 351,
  delayUrkuMon: 352,
  delayParvenAlla: 355,
} as const;

/** Splits an object address into the 3 big-endian bytes used on the wire. */
export function objectIdBytes(addr: number): [number, number, number] {
  if (!Number.isInteger(addr) || addr < 0 || addr > 0xffffff) {
    throw new RangeError(`object address out of range: ${addr}`);
  }
  return [(addr >>> 16) & 0xff, (addr >>> 8) & 0xff, addr & 0xff];
}

function checkIndex(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer (1-based): ${value}`);
  }
}

/** P71 router on/off parameter for input i into output o (both 1-based). */
export function routerOnOffParam(i: number, o: number): number {
  checkIndex('input', i);
  checkIndex('output', o);
  return (i - 1) + 128 * (o - 1);
}

/** P71 router gain parameter for input i into output o (both 1-based). */
export function routerGainParam(i: number, o: number): number {
  return 16384 + routerOnOffParam(i, o);
}

/** Input card channel n (1-based): meter, gain, phantom and mute parameters. */
export function inputCardParams(n: number): { meter: number; gain: number; phantom: number; mute: number } {
  checkIndex('channel', n);
  return {
    meter: 6 * (n - 1),
    gain: 6 * (n - 1) + 4,
    phantom: 6 * (n - 1) + 5,
    mute: 2000 + (n - 1),
  };
}

/** Output card channel n (1-based): meter and mute parameters. */
export function outputCardParams(n: number): { meter: number; mute: number } {
  checkIndex('channel', n);
  return {
    meter: 4 * (n - 1),
    mute: 2000 + (n - 1),
  };
}

/** Filter EQ band b (0-based): bypass, frequency, boost/cut, width and filter type parameters. */
export function eqBandParams(b: number): {
  bypass: number;
  frequency: number;
  boostcut: number;
  width: number;
  filterType: number;
} {
  if (!Number.isInteger(b) || b < 0) {
    throw new RangeError(`band must be a non-negative integer (0-based): ${b}`);
  }
  return {
    bypass: 16 * b,
    frequency: 16 * b + 1,
    boostcut: 16 * b + 2,
    width: 16 * b + 3,
    filterType: 16 * b + 4,
  };
}

/** Main gain and mute of a mixer (class 320). */
export function mixerMainParams(): { gain: number; mute: number } {
  return { gain: 20000, mute: 20001 };
}

/** P71 router inputs (1-based). Inputs 7-12 are SQ-5 returns. */
export const ROUTER_INPUTS: readonly RouterInput[] = [
  { n: 1, name: 'Mic Mixer' },
  { n: 2, name: 'WL Mixer' },
  { n: 3, name: 'VideoMix L' },
  { n: 4, name: 'VideoMix R' },
  { n: 5, name: 'N/A 5' },
  { n: 6, name: 'N/A 6' },
  { n: 7, name: 'Mixer L' },
  { n: 8, name: 'Mixer R' },
  { n: 9, name: 'Aux 1' },
  { n: 10, name: 'Aux 2' },
  { n: 11, name: 'Aux 3' },
  { n: 12, name: 'Aux 4' },
  { n: 13, name: 'Patch Mics' },
  { n: 14, name: 'Kanttori' },
];

/** P71 router outputs (1-based) with their zones. */
export const ROUTER_OUTPUTS: readonly RouterOutput[] = [
  { n: 1, name: 'Main L', zone: 'pa' },
  { n: 2, name: 'Main R', zone: 'pa' },
  { n: 3, name: 'SUB', zone: 'pa' },
  { n: 4, name: 'Sakasti/Seimi', zone: 'sakasti' },
  { n: 5, name: 'Mon Alttari', zone: 'pa' },
  { n: 6, name: 'Dly Parven alla', zone: 'pa' },
  { n: 7, name: 'Dly Sivulaivat', zone: 'pa' },
  { n: 8, name: 'Dly UrkuMon', zone: 'pa' },
  { n: 9, name: 'Kanttori Vas.', zone: 'pa' },
  { n: 10, name: 'Kanttori Oik.', zone: 'pa' },
  { n: 11, name: 'InduktioAmp', zone: 'pa' },
  { n: 12, name: 'Radio', zone: 'radio' },
  { n: 13, name: 'StreamL', zone: 'stream' },
  { n: 14, name: 'StreamR', zone: 'stream' },
];

const P72_MASTER_GAIN = 96;

function eqBandPoints(
  prefix: string,
  labelPrefix: string,
  objectAddress: number,
  zone: DspZone,
  writable: boolean,
  bands: number,
): DspPoint[] {
  const out: DspPoint[] = [];
  for (let b = 0; b < bands; b++) {
    const p = eqBandParams(b);
    const base = `${prefix}.b${b}`;
    const lbl = `${labelPrefix} band ${b}`;
    out.push(
      { id: `${base}.bypass`, label: `${lbl} bypass`, objectAddress, paramId: p.bypass, kind: 'bypass', zone, writable, verified: true },
      { id: `${base}.frequency`, label: `${lbl} frequency`, objectAddress, paramId: p.frequency, kind: 'frequency', zone, writable, verified: true },
      { id: `${base}.boostcut`, label: `${lbl} boost/cut`, objectAddress, paramId: p.boostcut, kind: 'boostcut', zone, writable, verified: true },
      { id: `${base}.width`, label: `${lbl} width`, objectAddress, paramId: p.width, kind: 'width', zone, writable, verified: true },
    );
  }
  return out;
}

function routerPoints(): DspPoint[] {
  const out: DspPoint[] = [];
  for (const i of ROUTER_INPUTS) {
    for (const o of ROUTER_OUTPUTS) {
      const base = `router.in${i.n}.out${o.n}`;
      const name = `Router ${i.name} -> ${o.name}`;
      out.push(
        {
          id: `${base}.on`,
          label: `${name} on`,
          objectAddress: DSP_OBJECTS.routerP71,
          paramId: routerOnOffParam(i.n, o.n),
          kind: 'onoff',
          zone: o.zone,
          writable: true,
          verified: true,
        },
        {
          id: `${base}.gain`,
          label: `${name} gain`,
          objectAddress: DSP_OBJECTS.routerP71,
          paramId: routerGainParam(i.n, o.n),
          kind: 'gain',
          zone: o.zone,
          writable: true,
          verified: true,
        },
      );
    }
  }
  return out;
}

function buildPoints(): DspPoint[] {
  const points: DspPoint[] = [];
  const sakastiObj = DSP_OBJECTS.sakastiGain;
  const mixMain = mixerMainParams();

  // Sakasti/Seimi output gain (P73), shared by sakasti and toimituskappeli.
  points.push(
    { id: 'sakasti.gain', label: 'Sakasti/Seimi output gain', objectAddress: sakastiObj, paramId: 0, kind: 'gain', zone: 'sakasti', writable: true, verified: true },
    { id: 'sakasti.mute', label: 'Sakasti/Seimi output mute', objectAddress: sakastiObj, paramId: 1, kind: 'mute', zone: 'sakasti', writable: true, verified: true },
  );

  // Sakasti HPF.
  points.push(
    { id: 'sakasti.hpf.bypass', label: 'Sakasti HPF bypass', objectAddress: DSP_OBJECTS.sakastiHpf, paramId: 0, kind: 'bypass', zone: 'sakasti', writable: true, verified: true },
    { id: 'sakasti.hpf.frequency', label: 'Sakasti HPF frequency', objectAddress: DSP_OBJECTS.sakastiHpf, paramId: 1, kind: 'frequency', zone: 'sakasti', writable: true, verified: true },
  );

  // Sakasti EQ bands 0-3.
  points.push(...eqBandPoints('sakasti.eq', 'Sakasti EQ', DSP_OBJECTS.sakastiEq, 'sakasti', true, 4));

  // Radio volume (router out 12).
  points.push(
    { id: 'radio.gain', label: 'Radio volume gain', objectAddress: DSP_OBJECTS.radioVol, paramId: 0, kind: 'gain', zone: 'radio', writable: false, verified: true },
    { id: 'radio.mute', label: 'Radio volume mute', objectAddress: DSP_OBJECTS.radioVol, paramId: 1, kind: 'mute', zone: 'radio', writable: false, verified: true },
  );

  // Kanttori input gain (router in 14).
  points.push(
    { id: 'kanttori.gain', label: 'Kanttori input gain', objectAddress: DSP_OBJECTS.kanttoriGain, paramId: 0, kind: 'gain', zone: 'input', writable: false, verified: true },
    { id: 'kanttori.mute', label: 'Kanttori input mute', objectAddress: DSP_OBJECTS.kanttoriGain, paramId: 1, kind: 'mute', zone: 'input', writable: false, verified: true },
  );

  // P72 final Main L/R master.
  points.push(
    { id: 'main.l.gain', label: 'Main L gain', objectAddress: DSP_OBJECTS.mainLrP72, paramId: 0, kind: 'gain', zone: 'pa', writable: false, verified: true },
    { id: 'main.r.gain', label: 'Main R gain', objectAddress: DSP_OBJECTS.mainLrP72, paramId: 1, kind: 'gain', zone: 'pa', writable: false, verified: true },
    { id: 'main.l.mute', label: 'Main L mute', objectAddress: DSP_OBJECTS.mainLrP72, paramId: 32, kind: 'mute', zone: 'pa', writable: false, verified: true },
    { id: 'main.r.mute', label: 'Main R mute', objectAddress: DSP_OBJECTS.mainLrP72, paramId: 33, kind: 'mute', zone: 'pa', writable: false, verified: true },
    { id: 'main.master', label: 'Main master gain', objectAddress: DSP_OBJECTS.mainLrP72, paramId: P72_MASTER_GAIN, kind: 'gain', zone: 'pa', writable: false, verified: true },
  );

  // Mixers: main gain and mute.
  points.push(
    { id: 'mixer.mic.main.gain', label: 'Mic Mixer main gain', objectAddress: DSP_OBJECTS.micMixer, paramId: mixMain.gain, kind: 'gain', zone: 'pa', writable: false, verified: true },
    { id: 'mixer.mic.main.mute', label: 'Mic Mixer main mute', objectAddress: DSP_OBJECTS.micMixer, paramId: mixMain.mute, kind: 'mute', zone: 'pa', writable: false, verified: true },
    { id: 'mixer.wl.main.gain', label: 'WL Mixer main gain', objectAddress: DSP_OBJECTS.wlMixer, paramId: mixMain.gain, kind: 'gain', zone: 'pa', writable: false, verified: true },
    { id: 'mixer.wl.main.mute', label: 'WL Mixer main mute', objectAddress: DSP_OBJECTS.wlMixer, paramId: mixMain.mute, kind: 'mute', zone: 'pa', writable: false, verified: true },
  );

  // P71 router crosspoints (14 x 14, on/off and gain).
  points.push(...routerPoints());

  // Input card C, channels 3 (VideoMix L) and 4 (VideoMix R).
  for (const n of [3, 4]) {
    const p = inputCardParams(n);
    const name = n === 3 ? 'VideoMix L' : 'VideoMix R';
    points.push(
      { id: `card.c.ch${n}.gain`, label: `Card C ch${n} gain (${name})`, objectAddress: DSP_OBJECTS.inputCardC, paramId: p.gain, kind: 'gain', zone: 'input', writable: true, verified: true },
      { id: `card.c.ch${n}.mute`, label: `Card C ch${n} mute (${name})`, objectAddress: DSP_OBJECTS.inputCardC, paramId: p.mute, kind: 'mute', zone: 'input', writable: true, verified: true },
      { id: `card.c.ch${n}.meter`, label: `Card C ch${n} meter (${name})`, objectAddress: DSP_OBJECTS.inputCardC, paramId: p.meter, kind: 'meter', zone: 'meter', writable: false, verified: false },
    );
  }

  // Output cards D and E, channels 1-4 (mute and meter, read only).
  const outCards: Array<{ key: 'd' | 'e'; obj: number; names: string[] }> = [
    { key: 'd', obj: DSP_OBJECTS.outputCardD, names: ['Main L', 'Main R', 'SUB', 'Sakasti/Seimi'] },
    { key: 'e', obj: DSP_OBJECTS.outputCardE, names: ['Mon Alttari', 'Dly Parven alla', 'Dly Sivulaivat', 'Dly UrkuMon'] },
  ];
  for (const card of outCards) {
    card.names.forEach((name, idx) => {
      const n = idx + 1;
      const p = outputCardParams(n);
      const muteZone: DspZone = card.key === 'd' && n === 4 ? 'sakasti' : 'pa';
      points.push(
        { id: `out.${card.key}${n}.mute`, label: `Output card ${card.key.toUpperCase()} ch${n} mute (${name})`, objectAddress: card.obj, paramId: p.mute, kind: 'mute', zone: muteZone, writable: false, verified: true },
        { id: `out.${card.key}${n}.meter`, label: `Output card ${card.key.toUpperCase()} ch${n} meter (${name})`, objectAddress: card.obj, paramId: p.meter, kind: 'meter', zone: 'meter', writable: false, verified: false },
      );
    });
  }

  // SUB crossover frequency (read only).
  points.push({
    id: 'sub.xo.frequency',
    label: 'SUB crossover frequency',
    objectAddress: DSP_OBJECTS.subXo,
    paramId: 1,
    kind: 'frequency',
    zone: 'pa',
    writable: false,
    verified: true,
  });

  // SUB EQ bands 0-3 (read only).
  points.push(...eqBandPoints('sub.eq', 'SUB EQ', DSP_OBJECTS.subEq, 'pa', false, 4));

  // Delays (read only, raw scaling unverified).
  const delays: Array<{ id: string; label: string; obj: number }> = [
    { id: 'delay.parven.time', label: 'Dly Parven alla delay', obj: DSP_OBJECTS.delayParvenAlla },
    { id: 'delay.sivulaivat.time', label: 'Dly Sivulaivat delay', obj: DSP_OBJECTS.delaySivulaivat },
    { id: 'delay.urkumon.time', label: 'Dly UrkuMon delay', obj: DSP_OBJECTS.delayUrkuMon },
  ];
  for (const d of delays) {
    points.push({ id: d.id, label: d.label, objectAddress: d.obj, paramId: 0, kind: 'delay', zone: 'pa', writable: false, verified: false });
  }

  return points;
}

/** Every known DSP point. Ids are unique. */
export const DSP_POINTS: readonly DspPoint[] = buildPoints();

const POINTS_BY_ID: ReadonlyMap<string, DspPoint> = new Map(DSP_POINTS.map((p) => [p.id, p]));

/** Looks up a point by its stable id. */
export function findPoint(id: string): DspPoint | undefined {
  return POINTS_BY_ID.get(id);
}

/** All points in a zone, in catalog order. */
export function pointsByZone(zone: DspZone): DspPoint[] {
  return DSP_POINTS.filter((p) => p.zone === zone);
}

/** The built-in hand catalog as base points for the effective catalog. Keeps zone and writable. */
export function builtinBasePoints(): BasePoint[] {
  return DSP_POINTS.map((p) => ({
    key: `o${p.objectAddress}.p${p.paramId}`,
    slug: p.id,
    objectAddress: p.objectAddress,
    objectName: '',
    paramId: p.paramId,
    group: '',
    name: p.label,
    defaultLabel: p.label,
    kind: p.kind,
    unit: null,
    min: null,
    max: null,
    designValue: null,
    subscribable: true,
    verified: p.verified,
    baseZone: p.zone,
    baseEditable: p.writable,
  }));
}

/**
 * Loads the effective catalog for the service, from the environment:
 *   PISOUND_DSP_CATALOG_PATH  generated catalog JSON (`pisound dsp import`). Unset: built-in hand catalog.
 *   PISOUND_DSP_LABELS_PATH   label layer JSON. Unset: nothing is labelled (zone pa, not editable).
 * A missing catalog or label file falls back (with a warning) instead of stopping the service.
 * A file that exists but is invalid throws, so a bad edit is never applied silently.
 */
export async function loadEffectiveCatalog(env: NodeJS.ProcessEnv = process.env): Promise<EffectiveCatalog> {
  const { buildEffectiveCatalog, buildGeneratedEffectiveCatalog, loadLabelLayer } = await import('./discovery/labels.js');
  const { loadCatalog } = await import('./discovery/catalog.js');
  const catalogPath = env.PISOUND_DSP_CATALOG_PATH?.trim() || undefined;
  const labelsPath = env.PISOUND_DSP_LABELS_PATH?.trim() || undefined;
  const warnings: string[] = [];

  let labels: LabelLayer | null = null;
  if (labelsPath) {
    try {
      labels = await loadLabelLayer(labelsPath);
    } catch (err) {
      if (!isMissingFile(err)) throw err;
      warnings.push(`label file not found (${labelsPath}): all points are unlabelled`);
    }
  }

  if (catalogPath) {
    try {
      const generated = await loadCatalog(catalogPath);
      return buildGeneratedEffectiveCatalog(generated, labels, warnings);
    } catch (err) {
      if (!isMissingFile(err)) throw err;
      warnings.push(`catalog file not found (${catalogPath}): using the built-in hand catalog`);
    }
  }
  return buildEffectiveCatalog('builtin', builtinBasePoints(), labels, warnings);
}

function isMissingFile(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === 'ENOENT';
}
