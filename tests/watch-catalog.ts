/**
 * Synthetic effective catalog for the watch tests. Invented names only; no venue data.
 * Not a test file (no .test.ts suffix), so the test glob does not pick it up.
 */

import { buildEffectiveCatalog, type BasePoint, type LabelLayer } from '../src/dsp/discovery/labels.js';
import type { DiscoveryKind } from '../src/dsp/discovery/classes.js';

interface PointSpec {
  obj: number;
  objName: string;
  group: string;
  param: number;
  name: string;
  slug: string;
  kind: DiscoveryKind;
  subscribable?: boolean;
}

const SPECS: PointSpec[] = [
  { obj: 260, objName: 'Mic Mixer', group: 'Channel 3', param: 300, name: 'Gain', slug: 'mic-mixer.ch3.gain', kind: 'gain' },
  { obj: 260, objName: 'Mic Mixer', group: 'Channel 3', param: 301, name: 'Mute', slug: 'mic-mixer.ch3.mute', kind: 'mute' },
  { obj: 260, objName: 'Mic Mixer', group: 'Channel 4', param: 310, name: 'Gain', slug: 'mic-mixer.ch4.gain', kind: 'gain' },
  { obj: 260, objName: 'Mic Mixer', group: 'Channel 4', param: 311, name: 'Label', slug: 'mic-mixer.ch4.label', kind: 'string', subscribable: false },
  { obj: 300, objName: 'Card', group: '', param: 1, name: 'Level', slug: 'card.level', kind: 'meter' },
  { obj: 400, objName: 'Delay', group: '', param: 2, name: 'Time', slug: 'delay.time', kind: 'raw' },
];

export const WATCH_KEYS = {
  ch3Gain: 'o260.p300',
  ch3Mute: 'o260.p301',
  ch4Gain: 'o260.p310',
  ch4Label: 'o260.p311',
  meter: 'o300.p1',
  raw: 'o400.p2',
} as const;

function basePoints(): BasePoint[] {
  return SPECS.map((s) => ({
    key: `o${s.obj}.p${s.param}`,
    slug: s.slug,
    objectAddress: s.obj,
    objectName: s.objName,
    paramId: s.param,
    group: s.group,
    name: s.name,
    defaultLabel: `${s.objName} ${s.name}`,
    kind: s.kind,
    unit: null,
    min: null,
    max: null,
    designValue: null,
    subscribable: s.subscribable ?? true,
    verified: true,
  }));
}

/** Labels: ch3 gain and mute are editable, ch4 gain is unlabelled, the label and meter points are labelled editable (the kind must still block them). */
export const WATCH_LABELS: LabelLayer = {
  points: {
    [WATCH_KEYS.ch3Gain]: { label: 'Channel 3 gain', zone: 'pa', aliases: ['mixer.ch3.gain'], editable: true },
    [WATCH_KEYS.ch3Mute]: { label: 'Channel 3 mute', zone: 'pa', editable: true },
    [WATCH_KEYS.ch4Label]: { label: 'Channel 4 label', zone: 'pa', editable: true },
    [WATCH_KEYS.meter]: { label: 'Card level', zone: 'meter', editable: true },
  },
  objects: {},
};

/** Builds the catalog. Pass `labels: null` for an unlabelled catalog (nothing editable). */
export function watchTestCatalog(labels: LabelLayer | null = WATCH_LABELS) {
  return buildEffectiveCatalog('generated', basePoints(), labels);
}
