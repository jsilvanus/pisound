import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';
import { SoundManager } from '../src/manager.js';
import { SoundwebSimulator } from '../src/soundweb/simulator.js';
import { DSP_OBJECTS, findPoint, routerOnOffParam } from '../src/dsp/points.js';
import { dbToGainRaw, hzToFreqRaw } from '../src/dsp/values.js';
import { decodePacket } from '../src/protocol/london-di.js';

type WriteMode = 'off' | 'confirm';

function harness(mode: WriteMode) {
  // Both layers follow the mode: 'confirm' opens the gate, 'off' keeps it closed.
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, dspWriteMode: mode, dspSoftMode: mode });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  return { manager, app, stop };
}

/** Decodes a sent packet into its London DI fields. */
function fields(packet: Buffer) {
  const body = decodePacket(packet);
  assert.ok(body, 'packet must decode with a valid checksum');
  return {
    msgType: body[0],
    node: body.readUInt16BE(1),
    vd: body[3],
    objectId: body.readUIntBE(4, 3),
    paramId: body.readUInt16BE(7),
    raw: body.readInt32BE(9),
  };
}

function sentFields(spy: { mock: { calls: Array<{ arguments: unknown[] }> } }) {
  return spy.mock.calls.map((c) => fields(c.arguments[0] as Buffer));
}

function seedSakastiGain(manager: SoundManager, db: number): void {
  const p = findPoint('sakasti.gain');
  if (!p) throw new Error('no sakasti.gain point');
  manager.getDspCache().setRaw(p.objectAddress, p.paramId, dbToGainRaw(db), '2026-12-06T10:00:00.000Z');
}

test('POST /dsp/sakasti proposes only; confirm step 1 sends exactly one gain SET (obj 359, raw -60000)', async (t) => {
  const { manager, app, stop } = harness('confirm');
  seedSakastiGain(manager, -3);
  const spy = t.mock.method(SoundwebSimulator.prototype, 'send');
  try {
    const res = await app.inject({ method: 'POST', url: '/api/v1/dsp/sakasti', payload: { gainDb: -6 } });
    assert.equal(res.statusCode, 202);
    const body = res.json();
    assert.equal(body.status, 'pending');
    const p = body.proposal;
    assert.equal(p.requiresDoubleConfirmation, false);
    assert.equal(p.restatement, 'Sakasti/Seimi output gain: -3 dB → -6 dB');
    assert.equal(spy.mock.callCount(), 0, 'proposing must not send');

    const bad = await app.inject({
      method: 'POST',
      url: `/api/v1/dsp/changes/${p.changeId}/confirm`,
      payload: { step: 1, restatementHash: 'deadbeefdeadbeef' },
    });
    assert.equal(bad.statusCode, 409);
    assert.equal(bad.json().error, 'hash_mismatch');
    assert.equal(spy.mock.callCount(), 0);

    const ok = await app.inject({
      method: 'POST',
      url: `/api/v1/dsp/changes/${p.changeId}/confirm`,
      payload: { step: 1, restatementHash: p.restatementHash },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().proposal.status, 'applied');

    const sent = sentFields(spy);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.msgType, 0x88);
    assert.equal(sent[0]?.objectId, DSP_OBJECTS.sakastiGain);
    assert.equal(sent[0]?.objectId, 359);
    assert.equal(sent[0]?.paramId, 0);
    assert.equal(sent[0]?.raw, -60000);
  } finally {
    await stop();
  }
});

test('POST /dsp/router/3/1 {on:true} (VideoMix L -> Main L, pa) needs two confirmations; step 2 sends obj 334 param 2', async (t) => {
  const { app, stop } = harness('confirm');
  const spy = t.mock.method(SoundwebSimulator.prototype, 'send');
  try {
    const res = await app.inject({ method: 'POST', url: '/api/v1/dsp/router/3/1', payload: { on: true } });
    assert.equal(res.statusCode, 202);
    const p = res.json().proposal;
    assert.equal(p.requiresDoubleConfirmation, true);
    assert.equal(p.requiredConfirmations, 2);
    assert.deepEqual(p.zones, ['pa']);
    assert.equal(spy.mock.callCount(), 0);

    const url = `/api/v1/dsp/changes/${p.changeId}/confirm`;
    const s1 = await app.inject({ method: 'POST', url, payload: { step: 1 } });
    assert.equal(s1.statusCode, 200);
    assert.equal(s1.json().proposal.status, 'pending');
    assert.equal(spy.mock.callCount(), 0, 'step 1 of a pa change sends nothing');

    const s2 = await app.inject({ method: 'POST', url, payload: { step: 2, restatementHash: p.restatementHash } });
    assert.equal(s2.statusCode, 200);
    assert.equal(s2.json().proposal.status, 'applied');

    const sent = sentFields(spy);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.objectId, 334);
    assert.equal(sent[0]?.paramId, routerOnOffParam(3, 1));
    assert.equal(sent[0]?.paramId, 2);
    assert.equal(sent[0]?.raw, 1);
  } finally {
    await stop();
  }
});

test('POST /dsp/router/3/13 {on:true} (stream) needs a single confirmation', async (t) => {
  const { app, stop } = harness('confirm');
  const spy = t.mock.method(SoundwebSimulator.prototype, 'send');
  try {
    const res = await app.inject({ method: 'POST', url: '/api/v1/dsp/router/3/13', payload: { on: true } });
    assert.equal(res.statusCode, 202);
    const p = res.json().proposal;
    assert.equal(p.requiresDoubleConfirmation, false);
    assert.equal(p.requiredConfirmations, 1);
    assert.deepEqual(p.zones, ['stream']);

    const ok = await app.inject({
      method: 'POST',
      url: `/api/v1/dsp/changes/${p.changeId}/confirm`,
      payload: { step: 1, restatementHash: p.restatementHash },
    });
    assert.equal(ok.statusCode, 200);
    const sent = sentFields(spy);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.objectId, 334);
    assert.equal(sent[0]?.paramId, routerOnOffParam(3, 13));
    assert.equal(sent[0]?.raw, 1);
  } finally {
    await stop();
  }
});

test('writes off (default mode): every set route returns 403 dsp_write_disabled and sends nothing', async (t) => {
  const { app, stop } = harness('off');
  const spy = t.mock.method(SoundwebSimulator.prototype, 'send');
  try {
    const calls: Array<{ url: string; payload: unknown }> = [
      { url: '/api/v1/dsp/changes', payload: { changes: [{ point: 'sakasti.gain', value: -6 }] } },
      { url: '/api/v1/dsp/sakasti', payload: { gainDb: -6 } },
      { url: '/api/v1/dsp/router/3/1', payload: { on: true } },
      { url: '/api/v1/dsp/inputs/video', payload: { left: { gainDb: -3 } } },
    ];
    for (const c of calls) {
      const res = await app.inject({ method: 'POST', url: c.url, payload: c.payload as object });
      assert.equal(res.statusCode, 403, `${c.url} should be refused`);
      assert.equal(res.json().error, 'dsp_write_disabled');
    }
    assert.equal(spy.mock.callCount(), 0);
  } finally {
    await stop();
  }
});

test('POST /dsp/changes with a read-only point (main L mute) is refused and sends nothing', async (t) => {
  const { app, stop } = harness('confirm');
  const spy = t.mock.method(SoundwebSimulator.prototype, 'send');
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/dsp/changes',
      payload: { changes: [{ point: 'main.l.mute', value: true }] },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, 'not_writable');
    assert.equal(spy.mock.callCount(), 0);

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v1/dsp/changes',
      payload: { changes: [{ point: 'no.such.point', value: true }] },
    });
    assert.equal(unknown.statusCode, 404);
    assert.equal(unknown.json().error, 'unknown_point');
    assert.equal(spy.mock.callCount(), 0);
  } finally {
    await stop();
  }
});

test('bad crosspoint indices are rejected with 400 bad_crosspoint', async () => {
  const { app, stop } = harness('confirm');
  try {
    for (const url of ['/api/v1/dsp/router/15/1', '/api/v1/dsp/router/1/15', '/api/v1/dsp/router/0/1', '/api/v1/dsp/router/x/1']) {
      const res = await app.inject({ method: 'POST', url, payload: { on: true } });
      assert.equal(res.statusCode, 400, url);
      assert.equal(res.json().error, 'bad_crosspoint', url);
    }
  } finally {
    await stop();
  }
});

test('empty convenience bodies are rejected with 400 empty_change', async () => {
  const { app, stop } = harness('confirm');
  try {
    const cases = [
      { url: '/api/v1/dsp/sakasti', payload: {} },
      { url: '/api/v1/dsp/sakasti', payload: { eq: [] } },
      { url: '/api/v1/dsp/router/3/1', payload: {} },
      { url: '/api/v1/dsp/inputs/video', payload: { left: {}, right: {} } },
    ];
    for (const c of cases) {
      const res = await app.inject({ method: 'POST', url: c.url, payload: c.payload });
      assert.equal(res.statusCode, 400, c.url);
      assert.equal(res.json().error, 'empty_change', c.url);
    }
  } finally {
    await stop();
  }
});

test('malformed bodies are rejected with 400 bad_body', async () => {
  const { app, stop } = harness('confirm');
  try {
    const cases = [
      { url: '/api/v1/dsp/changes', payload: {} },
      { url: '/api/v1/dsp/changes', payload: { changes: [{ point: 'sakasti.gain', value: 'loud' }] } },
      { url: '/api/v1/dsp/changes', payload: { changes: [{ value: -6 }] } },
      { url: '/api/v1/dsp/sakasti', payload: { gainDb: '-6' } },
      { url: '/api/v1/dsp/router/3/1', payload: { on: 'yes' } },
      { url: '/api/v1/dsp/inputs/video', payload: { left: 'loud' } },
    ];
    for (const c of cases) {
      const res = await app.inject({ method: 'POST', url: c.url, payload: c.payload });
      assert.equal(res.statusCode, 400, JSON.stringify(c));
      assert.equal(res.json().error, 'bad_body', JSON.stringify(c));
    }
  } finally {
    await stop();
  }
});

test('out-of-range gain from the convenience route is a 400 from the gate and nothing is proposed', async (t) => {
  const { app, stop } = harness('confirm');
  const spy = t.mock.method(SoundwebSimulator.prototype, 'send');
  try {
    const res = await app.inject({ method: 'POST', url: '/api/v1/dsp/sakasti', payload: { gainDb: 50 } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error, 'out_of_range');
    assert.equal(spy.mock.callCount(), 0);
  } finally {
    await stop();
  }
});

test('POST /dsp/inputs/video {left:{gainDb:-3}, right:{muted:true}}: card C ch3 gain and ch4 mute, one confirmation', async (t) => {
  const { app, stop } = harness('confirm');
  const spy = t.mock.method(SoundwebSimulator.prototype, 'send');
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/dsp/inputs/video',
      payload: { left: { gainDb: -3 }, right: { muted: true } },
    });
    assert.equal(res.statusCode, 202);
    const p = res.json().proposal;
    assert.equal(p.requiredConfirmations, 1);
    assert.deepEqual(p.zones, ['input']);
    assert.deepEqual(
      p.items.map((i: { pointId: string }) => i.pointId),
      ['card.c.ch3.gain', 'card.c.ch4.mute'],
    );

    const ok = await app.inject({
      method: 'POST',
      url: `/api/v1/dsp/changes/${p.changeId}/confirm`,
      payload: { step: 1, restatementHash: p.restatementHash },
    });
    assert.equal(ok.statusCode, 200);
    const sent = sentFields(spy);
    assert.equal(sent.length, 2);
    assert.equal(sent[0]?.objectId, DSP_OBJECTS.inputCardC);
    assert.equal(sent[0]?.paramId, 16);
    assert.equal(sent[0]?.raw, -30000);
    assert.equal(sent[1]?.objectId, DSP_OBJECTS.inputCardC);
    assert.equal(sent[1]?.paramId, 2003);
    assert.equal(sent[1]?.raw, 1);
  } finally {
    await stop();
  }
});

test('POST /dsp/sakasti with HPF and EQ maps to the catalog points and encodes each value', async (t) => {
  const { app, stop } = harness('confirm');
  const spy = t.mock.method(SoundwebSimulator.prototype, 'send');
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/dsp/sakasti',
      payload: { hpf: { bypass: true, frequencyHz: 120 }, eq: [{ band: 1, boostCutDb: -3 }] },
    });
    assert.equal(res.statusCode, 202);
    const p = res.json().proposal;
    assert.deepEqual(
      p.items.map((i: { pointId: string }) => i.pointId),
      ['sakasti.hpf.bypass', 'sakasti.hpf.frequency', 'sakasti.eq.b1.boostcut'],
    );
    const ok = await app.inject({
      method: 'POST',
      url: `/api/v1/dsp/changes/${p.changeId}/confirm`,
      payload: { step: 1, restatementHash: p.restatementHash },
    });
    assert.equal(ok.statusCode, 200);
    const sent = sentFields(spy);
    assert.equal(sent.length, 3);
    assert.equal(sent[0]?.objectId, DSP_OBJECTS.sakastiHpf);
    assert.equal(sent[0]?.paramId, 0);
    assert.equal(sent[0]?.raw, 1);
    assert.equal(sent[1]?.objectId, DSP_OBJECTS.sakastiHpf);
    assert.equal(sent[1]?.paramId, 1);
    assert.equal(sent[1]?.raw, hzToFreqRaw(120));
    assert.equal(sent[2]?.objectId, DSP_OBJECTS.sakastiEq);
    assert.equal(sent[2]?.paramId, 16 + 2);
    assert.equal(sent[2]?.raw, -30000);
  } finally {
    await stop();
  }
});

test('POST /dsp/changes accepts a writable router point with a boolean value', async () => {
  const { app, stop } = harness('confirm');
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/dsp/changes',
      payload: { changes: [{ point: 'router.in3.out1.on', value: true }] },
    });
    assert.equal(res.statusCode, 202);
    assert.equal(res.json().proposal.requiredConfirmations, 2);
  } finally {
    await stop();
  }
});
