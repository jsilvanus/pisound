import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { SoundManager } from '../src/manager.js';
import { createServer } from '../src/server.js';
import { decodePacket, paramIdForChannelMute } from '../src/protocol/london-di.js';

type Mode = 'off' | 'confirm';

/** Manager with both gate layers set, and a recorder in place of the DSP socket. Packets are cleared after setup. */
function harness(hard: Mode, soft: Mode) {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, dspWriteMode: hard, dspSoftMode: soft });
  const sent: Buffer[] = [];
  const soundweb = (manager as unknown as { soundweb: { send: (p: Buffer) => void } }).soundweb;
  soundweb.send = (packet: Buffer) => {
    sent.push(packet);
  };
  const { app } = createServer({ manager, enableTelemetry: false });
  sent.length = 0;
  return { manager, app, sent };
}

/** Confirms a proposal through every step. Step 2 (or the only step) carries the restatement hash. */
async function confirmAll(app: FastifyInstance, proposal: { changeId: string; requiredConfirmations: number; restatementHash: string }) {
  let last: { status: string } | undefined;
  for (let step = 1; step <= proposal.requiredConfirmations; step++) {
    const payload = step === proposal.requiredConfirmations ? { step, restatementHash: proposal.restatementHash } : { step };
    const res = await app.inject({ method: 'POST', url: `/api/v1/dsp/changes/${proposal.changeId}/confirm`, payload });
    assert.equal(res.statusCode, 200, res.body);
    last = res.json().proposal;
  }
  return last;
}

test('legacy writes with the gate off: 403 dsp_write_disabled, no state change, zero packets (hard off, and hard confirm with soft off)', async () => {
  for (const [hard, soft] of [
    ['off', 'off'],
    ['confirm', 'off'],
  ] as const) {
    const { manager, app, sent } = harness(hard, soft);
    const before = manager.getChannel('kapula1')?.isOn;
    const calls: Array<[string, object | undefined]> = [
      ['/api/v1/mics/kapula1/state', { on: false }],
      ['/api/v1/mics/kapula1/toggle', undefined],
      ['/api/v1/mics/kapula1/solo', undefined],
      ['/api/v1/mics/kapula1/volume', { volumePercent: 40 }],
      ['/api/v1/mics/kapula1/profile', { profile: 'guitar' }],
      ['/api/v1/groups/wireless/mute-all', undefined],
      ['/api/v1/groups/wireless/unmute-all', undefined],
      ['/api/v1/mixes/sali/master/volume', { volumePercent: 60 }],
      ['/api/v1/mixes/sali/master/mute', { muted: true }],
      ['/api/v1/mixes/sali/channels/kapula1', { enabled: false }],
      ['/api/v1/mixes/sali/channels/kapula1/toggle', undefined],
      ['/api/v1/mixes/striimi/master/volume', { volumePercent: 60 }],
    ];
    for (const [url, payload] of calls) {
      const res = await app.inject({ method: 'POST', url, ...(payload ? { payload } : {}) });
      assert.equal(res.statusCode, 403, `${url} (${hard}/${soft}): ${res.body}`);
      assert.equal(res.json().error, 'dsp_write_disabled', url);
    }
    assert.equal(sent.length, 0, `packets sent with the gate off (${hard}/${soft})`);
    assert.equal(manager.getChannel('kapula1')?.isOn, before);
    assert.equal(manager.getChannel('kapula1')?.volumePercent, 75);
    assert.equal(manager.getMixMasterState('sali')?.volumePercent, 80);
    assert.equal(manager.getMixMasterState('sali')?.isMuted, false);
    assert.equal(manager.getDspGate().list().length, 0);
    manager.close();
    await app.close();
  }
});

test('soft confirm with hard off: PUT gives 409 hard_gate_off and legacy writes stay refused', async () => {
  const { manager, app, sent } = harness('off', 'off');
  const put = await app.inject({ method: 'PUT', url: '/api/v1/dsp/gate', payload: { mode: 'confirm' } });
  assert.equal(put.statusCode, 409);
  assert.equal(put.json().error, 'hard_gate_off');
  const res = await app.inject({ method: 'POST', url: '/api/v1/mics/kapula1/state', payload: { on: false } });
  assert.equal(res.statusCode, 403);
  assert.equal(sent.length, 0);
  manager.close();
  await app.close();
});

test('hard confirm and soft off (default): every legacy write is 403; soft on opens proposals', async () => {
  const { manager, app, sent } = harness('confirm', 'off');
  const off = await app.inject({ method: 'POST', url: '/api/v1/mics/kapula1/state', payload: { on: false } });
  assert.equal(off.statusCode, 403);
  const on = await app.inject({ method: 'PUT', url: '/api/v1/dsp/gate', payload: { mode: 'confirm' } });
  assert.equal(on.statusCode, 200);
  const proposed = await app.inject({ method: 'POST', url: '/api/v1/mics/kapula1/state', payload: { on: false } });
  assert.equal(proposed.statusCode, 202);
  assert.equal(sent.length, 0);
  manager.close();
  await app.close();
});

test('both layers confirm: mic mute is a 202 proposal; step 1 sends nothing; the final step sends one mute and changes state', async () => {
  const { manager, app, sent } = harness('confirm', 'confirm');
  const channel = manager.getChannel('kapula1');
  assert.equal(channel?.isOn, true);

  const res = await app.inject({ method: 'POST', url: '/api/v1/mics/kapula1/state', payload: { on: false } });
  assert.equal(res.statusCode, 202);
  const p = res.json().proposal;
  assert.equal(p.requiredConfirmations, 2);
  assert.deepEqual(p.zones, ['pa']);
  assert.equal(p.restatement, 'SALI/PA CHANGE — Mic Kapula 1: on → off');
  assert.equal(sent.length, 0);
  assert.equal(manager.getChannel('kapula1')?.isOn, true);

  const step1 = await app.inject({ method: 'POST', url: `/api/v1/dsp/changes/${p.changeId}/confirm`, payload: { step: 1 } });
  assert.equal(step1.statusCode, 200);
  assert.equal(sent.length, 0);
  assert.equal(manager.getChannel('kapula1')?.isOn, true);

  const step2 = await app.inject({
    method: 'POST',
    url: `/api/v1/dsp/changes/${p.changeId}/confirm`,
    payload: { step: 2, restatementHash: p.restatementHash },
  });
  assert.equal(step2.statusCode, 200);
  assert.equal(step2.json().proposal.status, 'applied');
  assert.equal(sent.length, 1);
  const body = decodePacket(sent[0]!)!;
  assert.equal(body[0], 0x88);
  assert.equal(body.readUInt16BE(7), paramIdForChannelMute(channel!.channelIndex));
  assert.equal(body.readInt32BE(9), 1, 'mute raw value');
  assert.equal(manager.getChannel('kapula1')?.isOn, false);
  manager.close();
  await app.close();
});

test('striimi mix master volume is one confirmation (zone stream)', async () => {
  const { manager, app, sent } = harness('confirm', 'confirm');
  const before = manager.getMixMasterState('striimi')?.volumePercent;
  const res = await app.inject({ method: 'POST', url: '/api/v1/mixes/striimi/master/volume', payload: { volumePercent: 60 } });
  assert.equal(res.statusCode, 202);
  const p = res.json().proposal;
  assert.equal(p.requiredConfirmations, 1);
  assert.deepEqual(p.zones, ['stream']);
  assert.equal(p.restatement, `Mix Striimi master: ${before}% → 60%`);
  assert.equal(manager.getMixMasterState('striimi')?.volumePercent, before);
  assert.equal(sent.length, 0);
  await confirmAll(app, p);
  assert.equal(manager.getMixMasterState('striimi')?.volumePercent, 60);
  assert.equal(sent.length, 1);
  manager.close();
  await app.close();
});

test('sali master volume is two confirmations (zone pa) and the restatement names the old and new value', async () => {
  const { manager, app, sent } = harness('confirm', 'confirm');
  const res = await app.inject({ method: 'POST', url: '/api/v1/mixes/sali/master/volume', payload: { volumePercent: 60 } });
  const p = res.json().proposal;
  assert.equal(p.requiredConfirmations, 2);
  assert.equal(p.restatement, 'SALI/PA CHANGE — Mix Puhemikit master: 80% → 60%');
  await confirmAll(app, p);
  assert.equal(manager.getMixMasterState('sali')?.volumePercent, 60);
  assert.equal(sent.length, 1);
  manager.close();
  await app.close();
});

test('validation happens before proposing: unknown mic or mix 404, bad values 400, no_master_mute 409, nothing proposed', async () => {
  const { manager, app } = harness('confirm', 'confirm');
  const cases: Array<[string, object | undefined, number, string?]> = [
    ['/api/v1/mics/nope/state', { on: false }, 404],
    ['/api/v1/mics/nope/toggle', undefined, 404],
    ['/api/v1/mics/kapula1/volume', { volumePercent: 150 }, 400],
    ['/api/v1/mics/kapula1/profile', { profile: 'nonsense' }, 400],
    ['/api/v1/mixes/nope/master/volume', { volumePercent: 10 }, 404],
    ['/api/v1/mixes/sali/channels/nope', { enabled: true }, 404],
    ['/api/v1/mixes/sali/channels/kapula1', {}, 400],
    ['/api/v1/mixes/striimi/master/mute', { muted: true }, 409, 'no_master_mute'],
    ['/api/v1/mixes/striimi/channels/kapula1', { volumePercent: 10 }, 202],
  ];
  for (const [url, payload, status, error] of cases) {
    const res = await app.inject({ method: 'POST', url, ...(payload ? { payload } : {}) });
    assert.equal(res.statusCode, status, `${url}: ${res.body}`);
    if (error) assert.equal(res.json().error, error);
  }
  assert.equal(manager.getDspGate().list().length, 1, 'only the valid striimi channel proposal exists');
  manager.close();
  await app.close();
});

test('group mute proposal names the mics it would change and applies muteGroup on confirmation', async () => {
  const { manager, app, sent } = harness('confirm', 'confirm');
  const res = await app.inject({ method: 'POST', url: '/api/v1/groups/handheld/mute-all' });
  assert.equal(res.statusCode, 202);
  const p = res.json().proposal;
  assert.match(p.restatement, /^SALI\/PA CHANGE — Group handheld: mute /);
  assert.equal(manager.getChannel('kapula1')?.isOn, true);
  await confirmAll(app, p);
  assert.equal(manager.getChannel('kapula1')?.isOn, false);
  assert.ok(sent.length >= 1);
  manager.close();
  await app.close();
});

test('direct manager methods stay callable without the gate', () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, dspWriteMode: 'off' });
  manager.setMicState('kapula1', false);
  assert.equal(manager.getChannel('kapula1')?.isOn, false);
  manager.close();
});
