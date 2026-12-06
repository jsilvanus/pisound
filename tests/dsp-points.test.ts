import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DSP_POINTS,
  ROUTER_INPUTS,
  ROUTER_OUTPUTS,
  eqBandParams,
  findPoint,
  inputCardParams,
  mixerMainParams,
  objectIdBytes,
  outputCardParams,
  pointsByZone,
  routerGainParam,
  routerOnOffParam,
} from '../src/dsp/points.js';

test('points: router formulas match the design file', () => {
  assert.equal(routerOnOffParam(1, 1), 0);
  assert.equal(routerGainParam(1, 1), 16384);
  assert.equal(routerOnOffParam(3, 13), 2 + 128 * 12);
  assert.equal(routerGainParam(3, 13), 16384 + 2 + 1536);
});

test('points: input and output card formulas', () => {
  const ch3 = inputCardParams(3);
  assert.equal(ch3.gain, 16);
  assert.equal(ch3.mute, 2002);
  assert.equal(ch3.meter, 12);

  const out4 = outputCardParams(4);
  assert.equal(out4.meter, 12);
  assert.equal(out4.mute, 2003);
});

test('points: EQ band and mixer main formulas', () => {
  assert.equal(eqBandParams(1).boostcut, 18);
  assert.equal(eqBandParams(1).bypass, 16);
  assert.equal(eqBandParams(0).width, 3);
  assert.deepEqual(mixerMainParams(), { gain: 20000, mute: 20001 });
});

test('points: object id bytes are 3-byte big-endian', () => {
  assert.deepEqual(objectIdBytes(359), [0x00, 0x01, 0x67]);
  assert.deepEqual(objectIdBytes(0), [0, 0, 0]);
  assert.deepEqual(objectIdBytes(0xffffff), [0xff, 0xff, 0xff]);
  assert.throws(() => objectIdBytes(0x1000000));
  assert.throws(() => objectIdBytes(-1));
  assert.throws(() => objectIdBytes(1.5));
});

test('points: ids are unique and findPoint resolves every id', () => {
  const ids = DSP_POINTS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const p of DSP_POINTS) {
    assert.equal(findPoint(p.id), p);
  }
  assert.equal(findPoint('does.not.exist'), undefined);
});

test('points: router points map to the output zones', () => {
  const expected: Record<number, string> = { 4: 'sakasti', 12: 'radio', 13: 'stream', 14: 'stream' };
  for (const o of ROUTER_OUTPUTS) {
    const want = expected[o.n] ?? 'pa';
    assert.equal(o.zone, want, `router output ${o.n}`);
  }
  for (const i of ROUTER_INPUTS) {
    for (const o of ROUTER_OUTPUTS) {
      const on = findPoint(`router.in${i.n}.out${o.n}.on`);
      const gain = findPoint(`router.in${i.n}.out${o.n}.gain`);
      assert.ok(on && gain, `missing router point in${i.n} out${o.n}`);
      assert.equal(on.zone, o.zone);
      assert.equal(gain.zone, o.zone);
      assert.equal(on.objectAddress, 334);
      assert.equal(on.paramId, routerOnOffParam(i.n, o.n));
      assert.equal(gain.paramId, routerGainParam(i.n, o.n));
    }
  }
  assert.equal(findPoint('router.in3.out1.on')!.zone, 'pa');
  assert.equal(findPoint('router.in1.out4.gain')!.zone, 'sakasti');
  assert.equal(findPoint('router.in1.out12.on')!.zone, 'radio');
  assert.equal(findPoint('router.in1.out13.on')!.zone, 'stream');
  assert.equal(findPoint('router.in1.out14.on')!.zone, 'stream');
});

test('points: router crosspoints are writable, and 14x14 x on/gain', () => {
  const routerPts = DSP_POINTS.filter((p) => p.objectAddress === 334);
  assert.equal(routerPts.length, 14 * 14 * 2);
  assert.ok(routerPts.every((p) => p.writable));
});

test('points: Sakasti points are in the sakasti zone and writable where specified', () => {
  const sakasti = DSP_POINTS.filter((p) => p.id.startsWith('sakasti.'));
  assert.ok(sakasti.length > 0);
  for (const p of sakasti) {
    assert.equal(p.zone, 'sakasti', p.id);
    assert.equal(p.writable, true, p.id);
  }
  assert.equal(findPoint('sakasti.gain')!.objectAddress, 359);
  assert.equal(findPoint('sakasti.hpf.frequency')!.objectAddress, 337);
  assert.equal(findPoint('sakasti.eq.b3.width')!.objectAddress, 338);
  assert.equal(findPoint('sakasti.eq.b3.width')!.paramId, 51);
});

test('points: every pa output point has zone pa', () => {
  for (const o of ROUTER_OUTPUTS) {
    if (o.zone !== 'pa') continue;
    const pts = DSP_POINTS.filter((p) => p.id.startsWith(`router.`) && p.id.includes(`.out${o.n}.`));
    assert.ok(pts.every((p) => p.zone === 'pa'), `output ${o.n}`);
  }
  for (const id of ['main.l.gain', 'main.master', 'mixer.mic.main.gain', 'mixer.wl.main.mute', 'sub.xo.frequency', 'sub.eq.b0.boostcut', 'delay.parven.time', 'out.d1.mute', 'out.e4.mute']) {
    assert.equal(findPoint(id)?.zone, 'pa', id);
  }
  assert.equal(findPoint('out.d4.mute')!.zone, 'sakasti');
});

test('points: pointsByZone filters by zone', () => {
  const radio = pointsByZone('radio');
  assert.ok(radio.length > 0);
  assert.ok(radio.every((p) => p.zone === 'radio'));
  assert.ok(pointsByZone('pa').every((p) => p.zone === 'pa'));
  assert.equal(pointsByZone('input').length, 4 + 2, 'card C ch3/4 gain+mute (4) and kanttori gain+mute (2)');
});

test('points: input card C ch3/ch4 are writable, meter is read only and unverified', () => {
  for (const n of [3, 4]) {
    assert.equal(findPoint(`card.c.ch${n}.gain`)!.writable, true);
    assert.equal(findPoint(`card.c.ch${n}.mute`)!.writable, true);
    const meter = findPoint(`card.c.ch${n}.meter`)!;
    assert.equal(meter.writable, false);
    assert.equal(meter.zone, 'meter');
    assert.equal(meter.verified, false);
  }
  const gain = findPoint('card.c.ch3.gain')!;
  assert.equal(gain.zone, 'input');
  assert.equal(gain.paramId, 16);
  assert.equal(findPoint('card.c.ch3.mute')!.paramId, 2002);
});

test('points: output card meters and mutes', () => {
  const meter = findPoint('out.d4.meter')!;
  assert.equal(meter.paramId, 12);
  assert.equal(meter.writable, false);
  assert.equal(meter.verified, false);
  assert.equal(findPoint('out.d4.mute')!.paramId, 2003);
  assert.equal(findPoint('out.e1.mute')!.objectAddress, 5);
  assert.equal(findPoint('out.e1.mute')!.verified, true);
  assert.ok(
    DSP_POINTS.filter((p) => p.id.startsWith('out.')).every((p) => !p.writable),
    'output card points are read only',
  );
});

test('points: delays are read only, kind delay, unverified', () => {
  const delays = DSP_POINTS.filter((p) => p.id.startsWith('delay.'));
  assert.equal(delays.length, 3);
  for (const d of delays) {
    assert.equal(d.kind, 'delay');
    assert.equal(d.writable, false);
    assert.equal(d.verified, false);
    assert.equal(d.zone, 'pa');
    assert.equal(d.paramId, 0);
  }
  assert.deepEqual(
    delays.map((d) => d.objectAddress).sort((a, b) => a - b),
    [351, 352, 355],
  );
});

test('points: verified is false only for delay and meter points', () => {
  for (const p of DSP_POINTS) {
    const expectUnverified = p.kind === 'delay' || p.kind === 'meter';
    assert.equal(p.verified, !expectUnverified, p.id);
  }
});

test('points: read-only mixers, presets-independent radio and kanttori', () => {
  assert.equal(findPoint('mixer.mic.main.gain')!.objectAddress, 260);
  assert.equal(findPoint('mixer.wl.main.gain')!.objectAddress, 333);
  assert.equal(findPoint('radio.gain')!.objectAddress, 360);
  assert.equal(findPoint('kanttori.gain')!.objectAddress, 358);
  assert.equal(findPoint('main.r.mute')!.paramId, 33);
  for (const id of ['mixer.mic.main.mute', 'mixer.wl.main.gain', 'radio.mute', 'kanttori.mute', 'main.l.gain']) {
    assert.equal(findPoint(id)!.writable, false, id);
  }
});

test('points: SUB XO and SUB EQ are read only', () => {
  assert.equal(findPoint('sub.xo.frequency')!.objectAddress, 335);
  assert.equal(findPoint('sub.xo.frequency')!.writable, false);
  for (let b = 0; b < 4; b++) {
    for (const f of ['bypass', 'frequency', 'boostcut', 'width']) {
      const p = findPoint(`sub.eq.b${b}.${f}`)!;
      assert.ok(p, `sub.eq.b${b}.${f}`);
      assert.equal(p.objectAddress, 336);
      assert.equal(p.writable, false);
    }
  }
});
