import test from 'node:test';
import assert from 'node:assert/strict';
import {
  routerGainParam,
  routerOnOffParam,
  DSP_OBJECTS,
  findPoint,
} from '../src/dsp/points.js';
import { DspValueCache, dbToGainRaw, hzToFreqRaw } from '../src/dsp/values.js';
import {
  buildMixerMainsView,
  buildOutputsView,
  buildPointsView,
  buildRouterView,
  buildSakastiView,
  buildVideoInputsView,
} from '../src/dsp/views.js';

const AT = '2026-12-06T10:00:00.000Z';

/** Writes a gain / mute / onoff value into the cache through the catalog's object and param ids. */
function setPoint(cache: DspValueCache, id: string, raw: number): void {
  const p = findPoint(id);
  if (!p) throw new Error(`no point ${id}`);
  cache.setRaw(p.objectAddress, p.paramId, raw, AT);
}

function setRouter(cache: DspValueCache, i: number, o: number, on: boolean, gainDb?: number): void {
  cache.setRaw(DSP_OBJECTS.routerP71, routerOnOffParam(i, o), on ? 1 : 0, AT);
  if (gainDb !== undefined) {
    cache.setRaw(DSP_OBJECTS.routerP71, routerGainParam(i, o), dbToGainRaw(gainDb), AT);
  }
}

test('views: points filter by zone and writable', () => {
  const pa = buildPointsView({ zone: 'pa' });
  assert.ok(pa.length > 0);
  assert.ok(pa.every((p) => p.zone === 'pa'));

  const writable = buildPointsView({ writable: true });
  assert.ok(writable.length > 0);
  assert.ok(writable.every((p) => p.writable));
  assert.ok(writable.some((p) => p.id === 'sakasti.gain'));

  const sakastiWritable = buildPointsView({ zone: 'sakasti', writable: true });
  assert.ok(sakastiWritable.some((p) => p.id === 'sakasti.eq.b0.boostcut'));
  assert.ok(sakastiWritable.every((p) => p.zone === 'sakasti' && p.writable));

  assert.equal(buildPointsView().length, buildPointsView({}).length);
});

test('views: router reports on, off and unknown crosspoints with gain', () => {
  const cache = new DspValueCache();
  setRouter(cache, 1, 1, true, -6);
  setRouter(cache, 2, 1, false, 0);
  // Input 3 into output 12 (Radio) is on, with no gain read yet.
  cache.setRaw(DSP_OBJECTS.routerP71, routerOnOffParam(3, 12), 1, AT);

  const view = buildRouterView(cache);
  assert.equal(view.inputs.length, 14);
  assert.equal(view.outputs.length, 14);
  assert.equal(view.crosspoints.length, 196);

  const on = view.crosspoints.find((c) => c.in === 1 && c.out === 1);
  assert.ok(on);
  assert.equal(on.on, true);
  assert.equal(on.inName, 'Mic Mixer');
  assert.equal(on.outName, 'Main L');
  assert.equal(on.zone, 'pa');
  assert.ok(Math.abs((on.gainDb ?? NaN) - -6) < 1e-3);

  const off = view.crosspoints.find((c) => c.in === 2 && c.out === 1);
  assert.equal(off?.on, false);
  assert.equal(off?.gainDb, 0);

  const radioOn = view.crosspoints.find((c) => c.in === 3 && c.out === 12);
  assert.equal(radioOn?.on, true);
  assert.equal(radioOn?.zone, 'radio');
  assert.equal(radioOn?.gainDb, null);

  const unknown = view.crosspoints.find((c) => c.in === 5 && c.out === 2);
  assert.equal(unknown?.on, null);
  assert.equal(unknown?.gainDb, null);
});

test('views: outputs list sources from router crosspoints that are on', () => {
  const cache = new DspValueCache();
  // Everything unread at first: sources and levels are null.
  const empty = buildOutputsView(cache).outputs;
  const emptyMainL = empty.find((o) => o.id === 'main.l');
  assert.equal(emptyMainL?.sources, null);
  assert.equal(emptyMainL?.gainDb, null);
  assert.equal(emptyMainL?.muted, null);

  // Read all 14 inputs into output 1 (Main L): Mic Mixer and Aux 1 on, rest off.
  for (let i = 1; i <= 14; i++) {
    setRouter(cache, i, 1, i === 1 || i === 9);
  }
  setPoint(cache, 'main.l.gain', dbToGainRaw(-3));
  setPoint(cache, 'main.l.mute', 0);
  setPoint(cache, 'main.master', dbToGainRaw(0));
  setPoint(cache, 'out.d1.meter', 123400);

  const outputs = buildOutputsView(cache).outputs;
  const mainL = outputs.find((o) => o.id === 'main.l');
  assert.ok(mainL);
  assert.equal(mainL.name, 'Main L');
  assert.equal(mainL.zone, 'pa');
  assert.deepEqual(mainL.sources, ['Mic Mixer', 'Aux 1']);
  assert.ok(Math.abs((mainL.gainDb ?? NaN) - -3) < 1e-3);
  assert.equal(mainL.muted, false);
  assert.equal(mainL.masterGainDb, 0);
  assert.ok(Math.abs((mainL.meterDb ?? NaN) - 12.34) < 1e-3);

  // Stream outputs report sources only.
  const streamL = outputs.find((o) => o.id === 'stream.l');
  assert.equal(streamL?.zone, 'stream');
  assert.equal(streamL?.sources, null);
  assert.equal('gainDb' in (streamL ?? {}), false);
});

test('views: outputs delays expose raw delay values and card E mutes', () => {
  const cache = new DspValueCache();
  setPoint(cache, 'out.e2.mute', 1);
  cache.setRaw(DSP_OBJECTS.delayParvenAlla, 0, 4242, AT);
  const outputs = buildOutputsView(cache).outputs;
  const parven = outputs.find((o) => o.id === 'dly.parven');
  assert.equal(parven?.muted, true);
  assert.equal(parven?.delayRaw, 4242);
  const urku = outputs.find((o) => o.id === 'dly.urkumon');
  assert.equal(urku?.delayRaw, null);
  const mon = outputs.find((o) => o.id === 'mon.alttari');
  assert.equal('delayRaw' in (mon ?? {}), false);
});

test('views: Radio uses RADIO VOL gain and mute from router output 12', () => {
  const cache = new DspValueCache();
  setPoint(cache, 'radio.gain', dbToGainRaw(-12));
  setPoint(cache, 'radio.mute', 1);
  for (let i = 1; i <= 14; i++) {
    setRouter(cache, i, 12, i === 9);
  }
  const radio = buildOutputsView(cache).outputs.find((o) => o.id === 'radio');
  assert.ok(radio);
  assert.ok(Math.abs((radio.gainDb ?? NaN) - -12) < 1e-3);
  assert.equal(radio.muted, true);
  assert.deepEqual(radio.sources, ['Aux 1']);
});

test('views: mixer mains are separate from outputs and labelled as router inputs', () => {
  const cache = new DspValueCache();
  setPoint(cache, 'mixer.mic.main.gain', dbToGainRaw(-1));
  setPoint(cache, 'mixer.mic.main.mute', 0);
  const { outputs, mixerMains } = buildOutputsView(cache);
  assert.ok(!outputs.some((o) => o.id === 'micmixer.main' || o.id === 'wlmixer.main'));
  assert.deepEqual(
    mixerMains.map((m) => [m.id, m.routerInput]),
    [
      ['micmixer.main', 1],
      ['wlmixer.main', 2],
    ],
  );
  const mic = buildMixerMainsView(cache)[0];
  assert.ok(mic);
  assert.ok(Math.abs((mic.gainDb ?? NaN) - -1) < 1e-3);
  assert.equal(mic.muted, false);
  assert.equal(mixerMains[1]?.gainDb, null);
});

test('views: Sakasti view has gain, mute, HPF and all EQ bands', () => {
  const cache = new DspValueCache();
  setPoint(cache, 'sakasti.gain', dbToGainRaw(-9));
  setPoint(cache, 'sakasti.mute', 0);
  setPoint(cache, 'sakasti.hpf.bypass', 0);
  setPoint(cache, 'sakasti.hpf.frequency', hzToFreqRaw(100));
  setPoint(cache, 'sakasti.eq.b2.frequency', hzToFreqRaw(2000));
  setPoint(cache, 'sakasti.eq.b2.boostcut', -35000);
  setPoint(cache, 'sakasti.eq.b2.bypass', 1);

  const view = buildSakastiView(cache);
  assert.ok(Math.abs((view.gainDb ?? NaN) - -9) < 1e-3);
  assert.equal(view.muted, false);
  assert.equal(view.hpf.bypass, false);
  assert.ok(Math.abs((view.hpf.frequencyHz ?? NaN) - 100) < 1e-3);
  assert.equal(view.eq.length, 4);
  assert.deepEqual(
    view.eq.map((b) => b.band),
    [0, 1, 2, 3],
  );
  const b2 = view.eq[2];
  assert.ok(b2);
  assert.equal(b2.bypass, true);
  assert.ok(Math.abs((b2.frequencyHz ?? NaN) - 2000) < 1e-3);
  assert.equal(b2.boostCutRaw, -35000);
  assert.equal(b2.widthRaw, null);
  assert.equal(view.eq[0]?.bypass, null);
  assert.match(view.note, /shared by sakasti and toimituskappeli/);
});

test('views: video inputs read card C channels 3 and 4', () => {
  const cache = new DspValueCache();
  setPoint(cache, 'card.c.ch3.gain', dbToGainRaw(0));
  setPoint(cache, 'card.c.ch3.mute', 0);
  setPoint(cache, 'card.c.ch4.gain', dbToGainRaw(-20));
  setPoint(cache, 'card.c.ch4.mute', 1);
  setPoint(cache, 'card.c.ch4.meter', -50000);

  const view = buildVideoInputsView(cache);
  assert.equal(view.left.gainDb, 0);
  assert.equal(view.left.muted, false);
  assert.equal(view.left.meterDb, null);
  assert.ok(Math.abs((view.right.gainDb ?? NaN) - -20) < 1e-3);
  assert.equal(view.right.muted, true);
  assert.ok(Math.abs((view.right.meterDb ?? NaN) - -5) < 1e-3);
});
