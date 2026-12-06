import test from 'node:test';
import assert from 'node:assert/strict';
import { SoundManager } from '../src/manager.js';
import { createServer } from '../src/server.js';
import { DspChangeGate, DspGateError, type ChangeItem } from '../src/dsp/gate.js';
import { decodePacket } from '../src/protocol/london-di.js';
import { hzToFreqRaw } from '../src/dsp/values.js';

interface Harness {
  gate: DspChangeGate;
  sent: Buffer[];
  clock: { t: number };
}

/** Both layers follow `mode`, so 'confirm' gives an open gate (hard confirm and soft confirm). */
function makeGate(mode: 'off' | 'confirm', opts: { ttlMs?: number; getCurrent?: (id: string) => number | boolean | undefined } = {}): Harness {
  const sent: Buffer[] = [];
  const clock = { t: 1_000_000 };
  const gate = new DspChangeGate({
    mode,
    softMode: mode,
    send: (p) => {
      sent.push(p);
    },
    now: () => clock.t,
    ttlMs: opts.ttlMs,
    getCurrent: opts.getCurrent,
  });
  return { gate, sent, clock };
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

function expectGateError(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => err instanceof DspGateError && err.code === code);
}

const point = (pointId: string, value: number | boolean): ChangeItem => ({ kind: 'point', pointId, value });

test('off mode: propose throws dsp_write_disabled, nothing is sent, refusal is audited', () => {
  const { gate, sent } = makeGate('off');
  expectGateError(() => gate.propose([point('sakasti.gain', -6)]), 'dsp_write_disabled');
  assert.equal(sent.length, 0);
  assert.equal(gate.list().length, 0);
  const audit = gate.audit();
  assert.equal(audit.length, 1);
  assert.equal(audit[0]?.action, 'reject');
  assert.match(audit[0]?.detail ?? '', /dsp_write_disabled/);
});

test('hard layer defaults to off from PISOUND_DSP_WRITE; only exactly "confirm" enables it', () => {
  const saved = process.env.PISOUND_DSP_WRITE;
  try {
    delete process.env.PISOUND_DSP_WRITE;
    assert.equal(new DspChangeGate({ send: () => {} }).getState().hard, 'off');
    process.env.PISOUND_DSP_WRITE = 'CONFIRM';
    assert.equal(new DspChangeGate({ send: () => {} }).getState().hard, 'off');
    process.env.PISOUND_DSP_WRITE = 'yes';
    assert.equal(new DspChangeGate({ send: () => {} }).getState().hard, 'off');
    process.env.PISOUND_DSP_WRITE = 'confirm';
    assert.equal(new DspChangeGate({ send: () => {} }).getState().hard, 'confirm');
    // The soft layer still starts off, so the effective mode stays off until it is switched on.
    assert.equal(new DspChangeGate({ send: () => {} }).getMode(), 'off');
  } finally {
    if (saved === undefined) delete process.env.PISOUND_DSP_WRITE;
    else process.env.PISOUND_DSP_WRITE = saved;
  }
});

test('sakasti.gain (non-pa): one confirmation with the right hash sends exactly one SET to obj 359 param 0', () => {
  const { gate, sent } = makeGate('confirm', { getCurrent: (id) => (id === 'sakasti.gain' ? -3 : undefined) });
  const p = gate.propose([point('sakasti.gain', -6)]);

  assert.equal(p.status, 'pending');
  assert.equal(p.requiresDoubleConfirmation, false);
  assert.equal(p.requiredConfirmations, 1);
  assert.deepEqual(p.zones, ['sakasti']);
  assert.equal(p.confirmationsDone, 0);
  assert.equal(p.restatement, 'Sakasti/Seimi output gain: -3 dB → -6 dB');
  assert.equal(p.restatementHash.length, 16);
  assert.equal(sent.length, 0);

  expectGateError(() => gate.confirm(p.changeId, { step: 1, restatementHash: 'deadbeefdeadbeef' }), 'hash_mismatch');
  assert.equal(sent.length, 0);

  const done = gate.confirm(p.changeId, { step: 1, restatementHash: p.restatementHash });
  assert.equal(done.status, 'applied');
  assert.ok(done.appliedAt);
  assert.equal(sent.length, 1);

  const f = fields(sent[0]!);
  assert.equal(f.msgType, 0x88);
  assert.equal(f.node, 1);
  assert.equal(f.vd, 3);
  assert.equal(f.objectId, 359);
  assert.deepEqual([...decodePacket(sent[0]!)!.subarray(4, 7)], [0x00, 0x01, 0x67]);
  assert.equal(f.paramId, 0);
  assert.equal(f.raw, -60000);

  expectGateError(() => gate.confirm(p.changeId, { step: 1, restatementHash: p.restatementHash }), 'already_applied');
  assert.equal(sent.length, 1);
});

test('router.in1.out1.on (pa): step 1 sends nothing, wrong hash rejected, right hash on step 2 sends', () => {
  const { gate, sent } = makeGate('confirm');
  const p = gate.propose([point('router.in1.out1.on', true)]);

  assert.equal(p.requiresDoubleConfirmation, true);
  assert.equal(p.requiredConfirmations, 2);
  assert.deepEqual(p.zones, ['pa']);
  assert.ok(p.restatement.startsWith('SALI/PA CHANGE — '));

  expectGateError(() => gate.confirm(p.changeId, { step: 2, restatementHash: p.restatementHash }), 'wrong_step');
  assert.equal(sent.length, 0);

  const step1 = gate.confirm(p.changeId, { step: 1 });
  assert.equal(step1.status, 'pending');
  assert.equal(step1.confirmationsDone, 1);
  assert.equal(step1.nextStep, `Restate and confirm: ${p.restatement}`);
  assert.equal(sent.length, 0);

  expectGateError(() => gate.confirm(p.changeId, { step: 2, restatementHash: '0000000000000000' }), 'hash_mismatch');
  assert.equal(sent.length, 0);
  assert.equal(gate.list()[0]?.status, 'pending');

  const done = gate.confirm(p.changeId, { step: 2, restatementHash: p.restatementHash });
  assert.equal(done.status, 'applied');
  assert.equal(sent.length, 1);
  const f = fields(sent[0]!);
  assert.equal(f.msgType, 0x88);
  assert.equal(f.objectId, 334);
  assert.equal(f.paramId, 0);
  assert.equal(f.raw, 1);
});

test('expired change is rejected and marked expired', () => {
  const { gate, sent, clock } = makeGate('confirm', { ttlMs: 1000 });
  const p = gate.propose([point('sakasti.gain', -6)]);
  const ms = Date.parse(p.expiresAt) - Date.parse(p.createdAt);
  assert.equal(ms, 1000);
  clock.t += 1000;
  expectGateError(() => gate.confirm(p.changeId, { step: 1, restatementHash: p.restatementHash }), 'expired');
  assert.equal(gate.list()[0]?.status, 'expired');
  expectGateError(() => gate.confirm(p.changeId, { step: 1, restatementHash: p.restatementHash }), 'expired');
  assert.equal(sent.length, 0);
});

test('unknown change id is rejected', () => {
  const { gate } = makeGate('confirm');
  expectGateError(() => gate.confirm('00000000-0000-0000-0000-000000000000', { step: 1 }), 'unknown_change');
});

test('read-only points are rejected as not_writable; unknown ids as unknown_point', () => {
  const { gate, sent } = makeGate('confirm');
  expectGateError(() => gate.propose([point('main.l.gain', -6)]), 'not_writable');
  expectGateError(() => gate.propose([point('main.l.mute', true)]), 'not_writable');
  expectGateError(() => gate.propose([point('mixer.mic.main.gain', -6)]), 'not_writable');
  expectGateError(() => gate.propose([point('no.such.point', -6)]), 'unknown_point');
  assert.equal(sent.length, 0);
});

test('value validation: range, type and kind', () => {
  const { gate } = makeGate('confirm');
  expectGateError(() => gate.propose([point('sakasti.gain', 11)]), 'out_of_range');
  expectGateError(() => gate.propose([point('sakasti.gain', -81)]), 'out_of_range');
  expectGateError(() => gate.propose([point('sakasti.gain', Number.NaN)]), 'bad_value');
  expectGateError(() => gate.propose([point('sakasti.gain', true)]), 'bad_value');
  expectGateError(() => gate.propose([point('sakasti.mute', 1)]), 'bad_value');
  expectGateError(() => gate.propose([point('sakasti.hpf.frequency', 10)]), 'out_of_range');
  expectGateError(() => gate.propose([point('sakasti.hpf.frequency', 25000)]), 'out_of_range');
  expectGateError(() => gate.propose([point('sakasti.eq.b0.width', 1)]), 'unsupported_kind');
  expectGateError(() => gate.propose([]), 'no_items');
});

test('frequency and mute/bypass encodings', () => {
  const { gate, sent } = makeGate('confirm');
  const p = gate.propose([point('sakasti.hpf.frequency', 1000), point('sakasti.hpf.bypass', true)]);
  assert.equal(p.requiredConfirmations, 1);
  gate.confirm(p.changeId, { step: 1, restatementHash: p.restatementHash });
  assert.equal(sent.length, 2);
  const freq = fields(sent[0]!);
  assert.equal(freq.objectId, 337);
  assert.equal(freq.paramId, 1);
  assert.equal(freq.raw, hzToFreqRaw(1000));
  const bypass = fields(sent[1]!);
  assert.equal(bypass.objectId, 337);
  assert.equal(bypass.paramId, 0);
  assert.equal(bypass.raw, 1);
});

test('multi-item change sends packets in item order', () => {
  const { gate, sent } = makeGate('confirm');
  const p = gate.propose([point('sakasti.gain', -6), point('sakasti.mute', true)]);
  gate.confirm(p.changeId, { step: 1, restatementHash: p.restatementHash });
  assert.equal(sent.length, 2);
  assert.equal(fields(sent[0]!).paramId, 0);
  assert.equal(fields(sent[1]!).paramId, 1);
  assert.equal(fields(sent[1]!).raw, 1);
});

test('mode switched off between proposal and final confirmation: refused, nothing sent', () => {
  const { gate, sent } = makeGate('confirm');
  const p = gate.propose([point('sakasti.gain', -6)]);
  gate.setSoft('off');
  expectGateError(() => gate.confirm(p.changeId, { step: 1, restatementHash: p.restatementHash }), 'dsp_write_disabled');
  assert.equal(sent.length, 0);
  assert.equal(gate.list()[0]?.status, 'pending');
});

test('preset recall through the gate is zone pa and needs two confirmations', () => {
  const { gate, sent } = makeGate('confirm');
  const p = gate.propose([{ kind: 'preset', presetId: 4, label: 'Recall preset mute' }]);
  assert.deepEqual(p.zones, ['pa']);
  assert.equal(p.requiredConfirmations, 2);
  gate.confirm(p.changeId, { step: 1 });
  assert.equal(sent.length, 0);
  gate.confirm(p.changeId, { step: 2, restatementHash: p.restatementHash });
  assert.equal(sent.length, 1);
  const body = decodePacket(sent[0]!)!;
  assert.equal(body[0], 0x8c);
  assert.equal(body.readUInt32BE(1), 4);
});

test('reset item: apply runs only on final confirmation', () => {
  const { gate, sent } = makeGate('confirm');
  let applied = 0;
  const p = gate.propose([{ kind: 'reset', label: 'Reset', apply: () => void (applied += 1) }]);
  assert.equal(p.requiredConfirmations, 2);
  gate.confirm(p.changeId, { step: 1 });
  assert.equal(applied, 0);
  gate.confirm(p.changeId, { step: 2, restatementHash: p.restatementHash });
  assert.equal(applied, 1);
  assert.equal(sent.length, 0);
});

test('wrong step order and double step 1 are rejected', () => {
  const { gate } = makeGate('confirm');
  const p = gate.propose([point('router.in1.out2.on', true)]);
  expectGateError(() => gate.confirm(p.changeId, { step: 2, restatementHash: p.restatementHash }), 'wrong_step');
  gate.confirm(p.changeId, { step: 1 });
  expectGateError(() => gate.confirm(p.changeId, { step: 1 }), 'wrong_step');
});

test('list is newest first; audit ring keeps the last 200 entries', () => {
  const { gate } = makeGate('confirm');
  const first = gate.propose([point('sakasti.gain', -6)]);
  const second = gate.propose([point('sakasti.gain', -7)]);
  assert.equal(gate.list()[0]?.changeId, second.changeId);
  assert.equal(gate.list()[1]?.changeId, first.changeId);
  for (let i = 0; i < 250; i++) {
    gate.propose([point('sakasti.gain', -1)]);
  }
  assert.equal(gate.audit().length, 200);
});

test('HTTP: presets and reset return 403 dsp_write_disabled when the gate is off, and change nothing', async () => {
  const manager = new SoundManager({ mode: 'simulation', dspWriteMode: 'off' });
  const { app } = createServer({ manager, enableTelemetry: false });
  manager.setMicVolume('kapula1', 30);

  const reset = await app.inject({ method: 'POST', url: '/api/v1/reset' });
  assert.equal(reset.statusCode, 403);
  assert.equal(reset.json().error, 'dsp_write_disabled');
  assert.equal(manager.getChannel('kapula1')?.volumePercent, 30);

  const preset = await app.inject({ method: 'POST', url: '/api/v1/presets/mute' });
  assert.equal(preset.statusCode, 403);
  assert.equal(preset.json().error, 'dsp_write_disabled');
  assert.equal(manager.getSnapshot().currentPreset.key, 'normal');

  manager.close();
  await app.close();
});

test('HTTP: reset and preset propose (202), then apply only after both confirmations', async () => {
  const manager = new SoundManager({ mode: 'simulation', dspWriteMode: 'confirm', dspSoftMode: 'confirm' });
  const { app } = createServer({ manager, enableTelemetry: false });
  manager.setMicVolume('kapula1', 30);

  const reset = await app.inject({ method: 'POST', url: '/api/v1/reset' });
  assert.equal(reset.statusCode, 202);
  const rp = reset.json().proposal;
  assert.equal(rp.status, 'pending');
  assert.equal(rp.requiredConfirmations, 2);
  assert.equal(manager.getChannel('kapula1')?.volumePercent, 30);

  const url = `/api/v1/dsp/changes/${rp.changeId}/confirm`;
  const bad = await app.inject({ method: 'POST', url, payload: { step: 2, restatementHash: rp.restatementHash } });
  assert.equal(bad.statusCode, 409);
  assert.equal(bad.json().error, 'wrong_step');

  const s1 = await app.inject({ method: 'POST', url, payload: { step: 1 } });
  assert.equal(s1.statusCode, 200);
  assert.equal(s1.json().proposal.nextStep.startsWith('Restate and confirm: '), true);
  assert.equal(manager.getChannel('kapula1')?.volumePercent, 30);

  const wrong = await app.inject({ method: 'POST', url, payload: { step: 2, restatementHash: 'nope' } });
  assert.equal(wrong.statusCode, 409);
  assert.equal(wrong.json().error, 'hash_mismatch');
  assert.equal(manager.getChannel('kapula1')?.volumePercent, 30);

  const s2 = await app.inject({ method: 'POST', url, payload: { step: 2, restatementHash: rp.restatementHash } });
  assert.equal(s2.statusCode, 200);
  assert.equal(s2.json().proposal.status, 'applied');
  assert.equal(manager.getChannel('kapula1')?.volumePercent, 75);

  const preset = await app.inject({ method: 'POST', url: '/api/v1/presets/mute' });
  assert.equal(preset.statusCode, 202);
  const pp = preset.json().proposal;
  const pUrl = `/api/v1/dsp/changes/${pp.changeId}/confirm`;
  await app.inject({ method: 'POST', url: pUrl, payload: { step: 1 } });
  const pDone = await app.inject({ method: 'POST', url: pUrl, payload: { step: 2, restatementHash: pp.restatementHash } });
  assert.equal(pDone.statusCode, 200);
  assert.equal(manager.getSnapshot().currentPreset.key, 'mute');

  const again = await app.inject({ method: 'POST', url: pUrl, payload: { step: 2, restatementHash: pp.restatementHash } });
  assert.equal(again.statusCode, 409);
  assert.equal(again.json().error, 'already_applied');

  const unknown = await app.inject({
    method: 'POST',
    url: '/api/v1/dsp/changes/00000000-0000-0000-0000-000000000000/confirm',
    payload: { step: 1 },
  });
  assert.equal(unknown.statusCode, 404);

  const badStep = await app.inject({ method: 'POST', url, payload: { step: 3 } });
  assert.equal(badStep.statusCode, 400);

  const list = await app.inject({ method: 'GET', url: '/api/v1/dsp/changes' });
  assert.equal(list.statusCode, 200);
  const body = list.json();
  assert.equal(body.mode, 'confirm');
  assert.equal(body.changes[0].changeId, pp.changeId);
  assert.ok(body.audit.length > 0);

  manager.close();
  await app.close();
});

test('soft layer starts off; effective is confirm only when hard and soft are both confirm', () => {
  const gate = new DspChangeGate({ mode: 'confirm', send: () => {} });
  assert.deepEqual(gate.getState(), { hard: 'confirm', soft: 'off', effective: 'off' });
  assert.equal(gate.getMode(), 'off');
  gate.setSoft('confirm');
  assert.deepEqual(gate.getState(), { hard: 'confirm', soft: 'confirm', effective: 'confirm' });
  gate.setSoft('off');
  assert.deepEqual(gate.getState(), { hard: 'confirm', soft: 'off', effective: 'off' });
});

test('soft confirm is refused with hard_gate_off while hard is off; state is unchanged', () => {
  const changes: string[] = [];
  const gate = new DspChangeGate({ mode: 'off', send: () => {}, onChange: (s) => changes.push(s.effective) });
  expectGateError(() => gate.setSoft('confirm'), 'hard_gate_off');
  assert.deepEqual(gate.getState(), { hard: 'off', soft: 'off', effective: 'off' });
  assert.equal(changes.length, 0);
  // soft off is always allowed, and is a no-op here
  assert.deepEqual(gate.setSoft('off'), { hard: 'off', soft: 'off', effective: 'off' });
  assert.equal(changes.length, 0);
});

test('onChange fires only when the soft layer actually changes', () => {
  const seen: Array<{ hard: string; soft: string; effective: string }> = [];
  const gate = new DspChangeGate({ mode: 'confirm', send: () => {}, onChange: (s) => seen.push(s) });
  gate.setSoft('confirm');
  gate.setSoft('confirm');
  gate.setSoft('off');
  assert.deepEqual(
    seen.map((s) => s.effective),
    ['confirm', 'off'],
  );
});

test('soft off between proposal and final confirmation: the final step is refused and nothing is sent', () => {
  const { gate, sent } = makeGate('confirm');
  const p = gate.propose([point('sakasti.gain', -6)]);
  gate.setSoft('off');
  expectGateError(() => gate.confirm(p.changeId, { step: 1, restatementHash: p.restatementHash }), 'dsp_write_disabled');
  assert.equal(sent.length, 0);
});

test('action item: label, zone and restatement are kept; pa actions carry the PA prefix; apply runs on the final step only', () => {
  const { gate, sent } = makeGate('confirm');
  let applied = 0;
  const p = gate.propose([
    { kind: 'action', label: 'Mic Kapula 1', zone: 'pa', restatement: 'Mic Kapula 1: on → off', apply: () => void (applied += 1) },
  ]);
  assert.equal(p.requiredConfirmations, 2);
  assert.deepEqual(p.zones, ['pa']);
  assert.equal(p.restatement, 'SALI/PA CHANGE — Mic Kapula 1: on → off');
  assert.equal(p.items[0]?.kind, 'action');
  assert.equal(p.items[0]?.label, 'Mic Kapula 1');
  gate.confirm(p.changeId, { step: 1 });
  assert.equal(applied, 0);
  gate.confirm(p.changeId, { step: 2, restatementHash: p.restatementHash });
  assert.equal(applied, 1);
  assert.equal(sent.length, 0);
});

test('stream and radio zones need one confirmation and carry no PA prefix', () => {
  const { gate } = makeGate('confirm');
  const p = gate.propose([
    { kind: 'action', label: 'Mix Striimi master', zone: 'stream', restatement: 'Mix Striimi master: 75% → 60%', apply: () => {} },
  ]);
  assert.equal(p.requiredConfirmations, 1);
  assert.deepEqual(p.zones, ['stream']);
  assert.equal(p.restatement, 'Mix Striimi master: 75% → 60%');
});

test('HTTP: GET and PUT /api/v1/dsp/gate; PUT confirm while hard is off gives 409 hard_gate_off; health and status carry writeGate', async () => {
  const off = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, dspWriteMode: 'off' });
  const offApp = createServer({ manager: off, enableTelemetry: false });
  try {
    const got = await offApp.app.inject({ method: 'GET', url: '/api/v1/dsp/gate' });
    assert.equal(got.statusCode, 200);
    assert.deepEqual(got.json(), { hard: 'off', soft: 'off', effective: 'off' });

    const refused = await offApp.app.inject({ method: 'PUT', url: '/api/v1/dsp/gate', payload: { mode: 'confirm' } });
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.json().error, 'hard_gate_off');
    assert.equal(off.getWriteGateState().soft, 'off');

    const bad = await offApp.app.inject({ method: 'PUT', url: '/api/v1/dsp/gate', payload: { mode: 'yes' } });
    assert.equal(bad.statusCode, 400);

    const health = await offApp.app.inject({ method: 'GET', url: '/health' });
    assert.deepEqual(health.json().writeGate, { hard: 'off', soft: 'off', effective: 'off' });
    const status = await offApp.app.inject({ method: 'GET', url: '/api/v1/status' });
    assert.deepEqual(status.json().writeGate, { hard: 'off', soft: 'off', effective: 'off' });
  } finally {
    off.close();
    await offApp.app.close();
  }

  const on = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, dspWriteMode: 'confirm' });
  const events: string[] = [];
  on.on('gate_change', (s: { effective: string }) => events.push(s.effective));
  const onApp = createServer({ manager: on, enableTelemetry: false });
  try {
    const put = await onApp.app.inject({ method: 'PUT', url: '/api/v1/dsp/gate', payload: { mode: 'confirm' } });
    assert.equal(put.statusCode, 200);
    assert.deepEqual(put.json(), { hard: 'confirm', soft: 'confirm', effective: 'confirm' });
    assert.deepEqual(events, ['confirm']);
    const back = await onApp.app.inject({ method: 'PUT', url: '/api/v1/dsp/gate', payload: { mode: 'off' } });
    assert.deepEqual(back.json(), { hard: 'confirm', soft: 'off', effective: 'off' });
    assert.deepEqual(events, ['confirm', 'off']);
  } finally {
    on.close();
    await onApp.app.close();
  }
});
