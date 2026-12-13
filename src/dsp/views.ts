/**
 * Read-only views over the DSP value cache and point catalog, for the HTTP and CLI read API.
 *
 * Every function here takes a DspValueCache (and the static catalog) and returns plain data.
 * Nothing in this file sends a packet or changes the cache. Unread values are reported as null.
 */

import {
  DSP_POINTS,
  ROUTER_INPUTS,
  ROUTER_OUTPUTS,
  findPoint,
  type DspPoint,
  type DspZone,
  type RouterInput,
  type RouterOutput,
} from './points.js';
import type { DspSnapshotItem, DspValueCache } from './values.js';
import { buildValuesFromCatalog } from './discovery/catalog-view.js';
import type { EffectiveCatalog } from './discovery/labels.js';

export const DSP_ZONES: readonly DspZone[] = ['pa', 'sakasti', 'stream', 'radio', 'input', 'meter'];

export const SAKASTI_NOTE = 'DSP out 4 is shared by sakasti and toimituskappeli';

/** Catalog point by id. Throws on a typo in this file, so a bad id fails tests instead of returning null silently. */
function mustPoint(id: string): DspPoint {
  const point = findPoint(id);
  if (!point) throw new Error(`views: unknown DSP point id ${id}`);
  return point;
}

function decodedOrNull(cache: DspValueCache, id: string): number | boolean | null {
  // Built-in points never decode to a string (enum labels exist only in the generated catalog).
  const v = cache.item(mustPoint(id))?.value;
  return typeof v === 'string' ? null : (v ?? null);
}

function numberOrNull(cache: DspValueCache, id: string): number | null {
  const v = decodedOrNull(cache, id);
  return typeof v === 'number' ? v : null;
}

function boolOrNull(cache: DspValueCache, id: string): boolean | null {
  const v = decodedOrNull(cache, id);
  return typeof v === 'boolean' ? v : null;
}

function rawOrNull(cache: DspValueCache, id: string): number | null {
  return cache.get(mustPoint(id))?.raw ?? null;
}

/** Points filtered by zone and/or writable flag, in catalog order. */
export function buildPointsView(filter: { zone?: DspZone | undefined; writable?: boolean | undefined } = {}): DspPoint[] {
  return DSP_POINTS.filter(
    (p) =>
      (filter.zone === undefined || p.zone === filter.zone) &&
      (filter.writable === undefined || p.writable === filter.writable),
  ).map((p) => ({ ...p }));
}

/**
 * Every cached value, decoded by point kind. With the effective catalog, every catalog point with a
 * value is listed (generated points included); without it, the built-in hand catalog.
 */
export function buildValuesView(
  cache: DspValueCache,
  catalog?: EffectiveCatalog,
  at: string = new Date().toISOString(),
): { values: DspSnapshotItem[]; at: string } {
  if (catalog) return buildValuesFromCatalog(catalog, cache, at);
  return { values: cache.snapshot(), at };
}

export interface RouterCrosspointView {
  in: number;
  inName: string;
  out: number;
  outName: string;
  zone: DspZone;
  on: boolean | null;
  gainDb: number | null;
}

export interface RouterView {
  inputs: RouterInput[];
  outputs: RouterOutput[];
  crosspoints: RouterCrosspointView[];
}

/** Full 14 x 14 P71 matrix. `on` and `gainDb` are null until read. */
export function buildRouterView(cache: DspValueCache): RouterView {
  const crosspoints: RouterCrosspointView[] = [];
  for (const i of ROUTER_INPUTS) {
    for (const o of ROUTER_OUTPUTS) {
      const base = `router.in${i.n}.out${o.n}`;
      crosspoints.push({
        in: i.n,
        inName: i.name,
        out: o.n,
        outName: o.name,
        zone: o.zone,
        on: boolOrNull(cache, `${base}.on`),
        gainDb: numberOrNull(cache, `${base}.gain`),
      });
    }
  }
  return { inputs: [...ROUTER_INPUTS], outputs: [...ROUTER_OUTPUTS], crosspoints };
}

export interface NamedOutputView {
  id: string;
  name: string;
  zone: DspZone;
  gainDb?: number | null;
  muted?: boolean | null;
  /** P73 (Sakasti/Seimi) gain-stage mute, separate from the output card mute in `muted`. */
  gainMuted?: boolean | null;
  /** P72 master gain, shared by Main L and Main R. */
  masterGainDb?: number | null;
  meterDb?: number | null;
  delayRaw?: number | null;
  /** Names of router inputs whose crosspoint into this output is on. Null until every crosspoint is read. */
  sources: string[] | null;
}

interface OutputDef {
  id: string;
  name: string;
  routerOutput: number;
  gain?: string;
  mute?: string;
  gainMute?: string;
  master?: string;
  meter?: string;
  delay?: string;
}

const OUTPUT_DEFS: readonly OutputDef[] = [
  { id: 'main.l', name: 'Main L', routerOutput: 1, gain: 'main.l.gain', mute: 'main.l.mute', master: 'main.master', meter: 'out.d1.meter' },
  { id: 'main.r', name: 'Main R', routerOutput: 2, gain: 'main.r.gain', mute: 'main.r.mute', master: 'main.master', meter: 'out.d2.meter' },
  { id: 'sub', name: 'SUB', routerOutput: 3, mute: 'out.d3.mute', meter: 'out.d3.meter' },
  { id: 'sakasti', name: 'Sakasti/Seimi', routerOutput: 4, gain: 'sakasti.gain', mute: 'out.d4.mute', gainMute: 'sakasti.mute', meter: 'out.d4.meter' },
  { id: 'mon.alttari', name: 'Mon Alttari', routerOutput: 5, mute: 'out.e1.mute', meter: 'out.e1.meter' },
  { id: 'dly.parven', name: 'Dly Parven alla', routerOutput: 6, mute: 'out.e2.mute', meter: 'out.e2.meter', delay: 'delay.parven.time' },
  { id: 'dly.sivulaivat', name: 'Dly Sivulaivat', routerOutput: 7, mute: 'out.e3.mute', meter: 'out.e3.meter', delay: 'delay.sivulaivat.time' },
  { id: 'dly.urkumon', name: 'Dly UrkuMon', routerOutput: 8, mute: 'out.e4.mute', meter: 'out.e4.meter', delay: 'delay.urkumon.time' },
  { id: 'radio', name: 'Radio', routerOutput: 12, gain: 'radio.gain', mute: 'radio.mute' },
  // Streams have no hardware master: only their router sources are reported.
  { id: 'stream.l', name: 'StreamL', routerOutput: 13 },
  { id: 'stream.r', name: 'StreamR', routerOutput: 14 },
];

function sourcesFor(cache: DspValueCache, routerOutput: number): string[] | null {
  const sources: string[] = [];
  for (const i of ROUTER_INPUTS) {
    const on = boolOrNull(cache, `router.in${i.n}.out${routerOutput}.on`);
    if (on === null) return null;
    if (on) sources.push(i.name);
  }
  return sources;
}

/** Named PA, stream and radio outputs with their levels and router sources. */
export function buildOutputsView(cache: DspValueCache): { outputs: NamedOutputView[]; mixerMains: MixerMainView[] } {
  const outputs: NamedOutputView[] = OUTPUT_DEFS.map((def) => {
    const zone = ROUTER_OUTPUTS.find((o) => o.n === def.routerOutput)?.zone ?? 'pa';
    const view: NamedOutputView = { id: def.id, name: def.name, zone, sources: sourcesFor(cache, def.routerOutput) };
    if (def.gain) view.gainDb = numberOrNull(cache, def.gain);
    if (def.mute) view.muted = boolOrNull(cache, def.mute);
    if (def.gainMute) view.gainMuted = boolOrNull(cache, def.gainMute);
    if (def.master) view.masterGainDb = numberOrNull(cache, def.master);
    if (def.meter) view.meterDb = numberOrNull(cache, def.meter);
    if (def.delay) view.delayRaw = rawOrNull(cache, def.delay);
    return view;
  });
  return { outputs, mixerMains: buildMixerMainsView(cache) };
}

export interface MixerMainView {
  id: string;
  label: string;
  routerInput: number;
  gainDb: number | null;
  muted: boolean | null;
}

/** Mixer main faders. These are router inputs (P71 in 1 and 2), not outputs. */
export function buildMixerMainsView(cache: DspValueCache): MixerMainView[] {
  return [
    {
      id: 'micmixer.main',
      label: 'Mic Mixer main (router input 1)',
      routerInput: 1,
      gainDb: numberOrNull(cache, 'mixer.mic.main.gain'),
      muted: boolOrNull(cache, 'mixer.mic.main.mute'),
    },
    {
      id: 'wlmixer.main',
      label: 'WL Mixer main (router input 2)',
      routerInput: 2,
      gainDb: numberOrNull(cache, 'mixer.wl.main.gain'),
      muted: boolOrNull(cache, 'mixer.wl.main.mute'),
    },
  ];
}

export interface SakastiEqBandView {
  band: number;
  bypass: boolean | null;
  frequencyHz: number | null;
  boostCutRaw: number | null;
  widthRaw: number | null;
}

export interface SakastiView {
  gainDb: number | null;
  muted: boolean | null;
  hpf: { bypass: boolean | null; frequencyHz: number | null };
  eq: SakastiEqBandView[];
  note: string;
}

/** Sakasti/Seimi output: P73 gain and mute, HPF, and every EQ band in the catalog. */
export function buildSakastiView(cache: DspValueCache): SakastiView {
  const eq: SakastiEqBandView[] = [];
  for (let band = 0; findPoint(`sakasti.eq.b${band}.bypass`); band++) {
    eq.push({
      band,
      bypass: boolOrNull(cache, `sakasti.eq.b${band}.bypass`),
      frequencyHz: numberOrNull(cache, `sakasti.eq.b${band}.frequency`),
      boostCutRaw: rawOrNull(cache, `sakasti.eq.b${band}.boostcut`),
      widthRaw: rawOrNull(cache, `sakasti.eq.b${band}.width`),
    });
  }
  return {
    gainDb: numberOrNull(cache, 'sakasti.gain'),
    muted: boolOrNull(cache, 'sakasti.mute'),
    hpf: {
      bypass: boolOrNull(cache, 'sakasti.hpf.bypass'),
      frequencyHz: numberOrNull(cache, 'sakasti.hpf.frequency'),
    },
    eq,
    note: SAKASTI_NOTE,
  };
}

export interface VideoChannelView {
  gainDb: number | null;
  muted: boolean | null;
  meterDb: number | null;
}

/** VideoMix L/R: input card C channels 3 and 4. */
export function buildVideoInputsView(cache: DspValueCache): { left: VideoChannelView; right: VideoChannelView } {
  const channel = (n: 3 | 4): VideoChannelView => ({
    gainDb: numberOrNull(cache, `card.c.ch${n}.gain`),
    muted: boolOrNull(cache, `card.c.ch${n}.mute`),
    meterDb: numberOrNull(cache, `card.c.ch${n}.meter`),
  });
  return { left: channel(3), right: channel(4) };
}
