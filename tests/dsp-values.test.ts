import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DspValueCache,
  dbToGainRaw,
  freqRawToHz,
  gainRawToDb,
  hzToFreqRaw,
  meterRawToDb,
  percentRawToPercent,
  percentToRaw,
} from '../src/dsp/values.js';
import { findPoint } from '../src/dsp/points.js';
import { MSG_SET, MSG_SET_PERCENT, VD_AUDIO } from '../src/protocol/london-di.js';

/** Builds a 13-byte London DI body: type, node 1, VD audio, 3-byte object, param, int32 value. */
function body(msgType: number, objectAddress: number, paramId: number, value: number): Buffer {
  const b = Buffer.alloc(13);
  b[0] = msgType;
  b.writeUInt16BE(1, 1);
  b[3] = VD_AUDIO;
  b.writeUIntBE(objectAddress, 4, 3);
  b.writeUInt16BE(paramId, 7);
  b.writeInt32BE(value, 9);
  return b;
}

test('codec: gain round trips at known points', () => {
  assert.equal(dbToGainRaw(0), 0);
  assert.equal(gainRawToDb(0), 0);
  assert.equal(dbToGainRaw(10), 100000);
  assert.equal(gainRawToDb(100000), 10);
  assert.equal(dbToGainRaw(-10), -100000);
  assert.equal(gainRawToDb(-100000), -10);
  // -80 dB sits on the logarithmic branch: raw is about -280617 (rounded to -280618).
  assert.ok(Math.abs(dbToGainRaw(-80) - -280617) <= 1);
  assert.ok(Math.abs(gainRawToDb(-280617) - -80) < 0.01);
});

test('codec: gain clamps to -80..+10 dB', () => {
  assert.equal(dbToGainRaw(20), 100000);
  assert.equal(dbToGainRaw(-200), dbToGainRaw(-80));
});

test('codec: gain round trips across the range', () => {
  for (let db = -80; db <= 10; db += 0.5) {
    const back = gainRawToDb(dbToGainRaw(db));
    assert.ok(Math.abs(back - db) < 0.01, `db ${db} -> ${back}`);
  }
  for (let raw = -280617; raw <= 100000; raw += 997) {
    const back = dbToGainRaw(gainRawToDb(raw));
    assert.ok(Math.abs(back - raw) <= 1, `raw ${raw} -> ${back}`);
  }
});

test('codec: frequency round trips', () => {
  assert.equal(hzToFreqRaw(1000), 3000000);
  assert.ok(Math.abs(freqRawToHz(3000000) - 1000) < 1e-6);
  assert.ok(Math.abs(freqRawToHz(hzToFreqRaw(80)) - 80) < 0.01);
  assert.throws(() => hzToFreqRaw(0));
});

test('codec: meter and percent scaling', () => {
  assert.equal(meterRawToDb(-50000), -5);
  assert.equal(percentRawToPercent(6553600), 100);
  assert.equal(percentRawToPercent(65536), 1);
  assert.equal(percentToRaw(100), 6553600);
  assert.equal(percentToRaw(75), 4915200);
});

test('cache: SET for sakasti.mute marks the point muted', () => {
  const cache = new DspValueCache();
  const point = findPoint('sakasti.mute');
  assert.ok(point);
  const changed = cache.applyLondonDiMessage(body(MSG_SET, 359, 1, 1), '2026-12-06T10:00:00.000Z');
  assert.equal(changed?.id, 'sakasti.mute');
  const snap = cache.snapshot();
  assert.equal(snap.length, 1);
  assert.equal(snap[0]?.pointId, 'sakasti.mute');
  assert.equal(snap[0]?.value, true);
  assert.equal(snap[0]?.raw, 1);
  assert.equal(snap[0]?.at, '2026-12-06T10:00:00.000Z');
});

test('cache: SET PERCENT for sakasti.gain stores percent', () => {
  const cache = new DspValueCache();
  const point = findPoint('sakasti.gain');
  assert.ok(point);
  // 75 % = 4915200
  const changed = cache.applyLondonDiMessage(body(MSG_SET_PERCENT, 359, 0, 4915200));
  assert.equal(changed?.id, 'sakasti.gain');
  const entry = cache.get(point);
  assert.equal(entry?.percent, 75);
  assert.equal(entry?.raw, undefined);
});

test('cache: negative raw gain decodes to dB', () => {
  const cache = new DspValueCache();
  const point = findPoint('sakasti.gain');
  assert.ok(point);
  cache.applyLondonDiMessage(body(MSG_SET, 359, 0, -50000));
  assert.equal(cache.get(point)?.raw, -50000);
  const snap = cache.snapshot();
  assert.equal(snap[0]?.value, -5);
});

test('cache: frequency and boostcut decode by kind', () => {
  const cache = new DspValueCache();
  cache.applyLondonDiMessage(body(MSG_SET, 335, 1, 3000000));
  cache.applyLondonDiMessage(body(MSG_SET, 338, 2, -20000));
  const snap = cache.snapshot();
  const freq = snap.find((s) => s.pointId === 'sub.xo.frequency');
  const bc = snap.find((s) => s.pointId === 'sakasti.eq.b0.boostcut');
  assert.ok(Math.abs((freq?.value as number) - 1000) < 1e-6);
  // boostcut is not converted: raw is returned as the value.
  assert.equal(bc?.value, -20000);
});

test('cache: unknown point, short body and other message types return null', () => {
  const cache = new DspValueCache();
  assert.equal(cache.applyLondonDiMessage(body(MSG_SET, 999999, 5, 1)), null);
  assert.equal(cache.applyLondonDiMessage(Buffer.alloc(6)), null);
  assert.equal(cache.applyLondonDiMessage(body(0x89, 359, 1, 1)), null);
  assert.equal(cache.snapshot().length, 0);
});
