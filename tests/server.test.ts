import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../src/server.js';
import { SoundManager } from '../src/manager.js';

/** Both gate layers open, so older mic and mix routes answer 202 with a proposal. */
const openGate = () => new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, dspWriteMode: 'confirm', dspSoftMode: 'confirm' });

/** Confirms a proposal through every step; the final step carries the restatement hash. */
async function confirmAll(app: FastifyInstance, proposal: { changeId: string; requiredConfirmations: number; restatementHash: string }) {
  for (let step = 1; step <= proposal.requiredConfirmations; step++) {
    const payload = step === proposal.requiredConfirmations ? { step, restatementHash: proposal.restatementHash } : { step };
    const res = await app.inject({ method: 'POST', url: `/api/v1/dsp/changes/${proposal.changeId}/confirm`, payload });
    assert.equal(res.statusCode, 200, res.body);
  }
}

test('server: returns health, status, and input profiles', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  const { app, stop } = createServer({ manager });

  const healthRes = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(healthRes.statusCode, 200);

  const statusRes = await app.inject({ method: 'GET', url: '/api/v1/status' });
  assert.equal(statusRes.statusCode, 200);
  assert.equal(statusRes.json().channels.length, 26);

  const profilesRes = await app.inject({ method: 'GET', url: '/api/v1/profiles' });
  assert.equal(profilesRes.statusCode, 200);
  assert.ok(profilesRes.json().profiles.length >= 8);

  await stop();
});

test('server: assigns profile and updates EQ / AGC via REST', async () => {
  const manager = openGate();
  const { app, stop } = createServer({ manager });

  // 1. Assign guitar profile to wired10: a pa proposal, applied only after both confirmations
  const profileRes = await app.inject({
    method: 'POST',
    url: '/api/v1/mics/wired10/profile',
    payload: { profile: 'guitar' },
  });
  assert.equal(profileRes.statusCode, 202);
  assert.equal(profileRes.json().proposal.requiredConfirmations, 2);
  await confirmAll(app, profileRes.json().proposal);
  assert.equal(manager.getChannel('wired10')?.profile, 'guitar');
  assert.equal(manager.getChannel('wired10')?.volumePercent, 70);

  // 2. Set AGC config
  const agcRes = await app.inject({
    method: 'POST',
    url: '/api/v1/mics/kapula1/agc',
    payload: { mode: 'agc-pi', targetDbfs: -20, attackTimeMs: 250 },
  });
  assert.equal(agcRes.statusCode, 200);
  assert.equal(agcRes.json().agc.mode, 'agc-pi');
  assert.equal(agcRes.json().agc.targetDbfs, -20);

  // 3. Set EQ config
  const eqRes = await app.inject({
    method: 'POST',
    url: '/api/v1/mics/kapula1/eq',
    payload: { hpfHz: 90, lowDb: -2.0 },
  });
  assert.equal(eqRes.statusCode, 200);
  assert.equal(eqRes.json().eq.hpfHz, 90);
  assert.equal(eqRes.json().eq.lowDb, -2.0);

  await stop();
});

test('server: supports multi-mix REST routes with Sali toggle and Striimi gain', async () => {
  const manager = openGate();
  const { app, stop } = createServer({ manager, enableTelemetry: false });

  // 1. GET /api/v1/mixes
  const mixesRes = await app.inject({ method: 'GET', url: '/api/v1/mixes' });
  assert.equal(mixesRes.statusCode, 200);
  assert.equal(mixesRes.json().mixes.length, 3);

  // 2. GET /api/v1/mixes/sali
  const saliRes = await app.inject({ method: 'GET', url: '/api/v1/mixes/sali' });
  assert.equal(saliRes.statusCode, 200);
  assert.equal(saliRes.json().config.controlType, 'gain');
  assert.equal(saliRes.json().channels.length, 26);

  // 3. POST /api/v1/mixes/sali/channels/kapula1 with enabled: false: a pa proposal (2 confirmations)
  const saliToggleRes = await app.inject({
    method: 'POST',
    url: '/api/v1/mixes/sali/channels/kapula1',
    payload: { enabled: false },
  });
  assert.equal(saliToggleRes.statusCode, 202);
  assert.equal(saliToggleRes.json().proposal.requiredConfirmations, 2);
  await confirmAll(app, saliToggleRes.json().proposal);
  assert.equal(manager.getMix('sali').channels.find((c) => c.id === 'kapula1')?.send.enabled, false);

  // 4. POST /api/v1/mixes/sali/channels/kapula1 with volumePercent: pa proposal
  const saliGainRes = await app.inject({
    method: 'POST',
    url: '/api/v1/mixes/sali/channels/kapula1',
    payload: { volumePercent: 78 },
  });
  assert.equal(saliGainRes.statusCode, 202);
  await confirmAll(app, saliGainRes.json().proposal);
  assert.equal(manager.getMix('sali').channels.find((c) => c.id === 'kapula1')?.send.volumePercent, 78);

  // 5. Striimi channel gain is a stream proposal: one confirmation
  const striimiGainRes = await app.inject({
    method: 'POST',
    url: '/api/v1/mixes/striimi/channels/kapula1',
    payload: { volumePercent: 88 },
  });
  assert.equal(striimiGainRes.statusCode, 202);
  assert.equal(striimiGainRes.json().proposal.requiredConfirmations, 1);
  assert.deepEqual(striimiGainRes.json().proposal.zones, ['stream']);
  await confirmAll(app, striimiGainRes.json().proposal);
  assert.equal(manager.getMix('striimi').channels.find((c) => c.id === 'kapula1')?.send.volumePercent, 88);

  // 6. Master controls: striimi volume is one confirmation, sali mute is two
  const masterVolRes = await app.inject({
    method: 'POST',
    url: '/api/v1/mixes/striimi/master/volume',
    payload: { volumePercent: 92 },
  });
  assert.equal(masterVolRes.statusCode, 202);
  assert.equal(masterVolRes.json().proposal.requiredConfirmations, 1);
  await confirmAll(app, masterVolRes.json().proposal);
  assert.equal(manager.getMixMasterState('striimi')?.volumePercent, 92);

  // Striimi has no master mute (P71 has no output mute): 409, nothing proposed, state untouched.
  const masterMuteRes = await app.inject({
    method: 'POST',
    url: '/api/v1/mixes/striimi/master/mute',
    payload: { muted: true },
  });
  assert.equal(masterMuteRes.statusCode, 409);
  assert.deepEqual(masterMuteRes.json(), { error: 'no_master_mute' });
  assert.equal(manager.getMixMasterState('striimi')?.isMuted, false);

  // Sali does have a master mute.
  const saliMuteRes = await app.inject({
    method: 'POST',
    url: '/api/v1/mixes/sali/master/mute',
    payload: { muted: true },
  });
  assert.equal(saliMuteRes.statusCode, 202);
  assert.equal(saliMuteRes.json().proposal.requiredConfirmations, 2);
  await confirmAll(app, saliMuteRes.json().proposal);
  assert.equal(manager.getMixMasterState('sali')?.isMuted, true);

  await stop();
});

test('server: provides active probing and health metadata', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  const { app, stop } = createServer({ manager });

  const healthRes = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(healthRes.statusCode, 200);
  const health = healthRes.json();
  assert.equal(health.status, 'ok');
  assert.equal(health.service, 'pisound');
  assert.equal(health.mode, 'simulation');
  assert.equal(health.soundweb.status, 'simulated');
  assert.equal(typeof health.activeMics.total, 'number');

  const probeRes = await app.inject({ method: 'GET', url: '/api/v1/probe' });
  assert.equal(probeRes.statusCode, 200);
  const probe = probeRes.json();
  assert.equal(probe.ok, true);
  assert.equal(probe.service, 'pisound');
  assert.equal(probe.soundweb.reachable, true);
  assert.equal(probe.soundweb.status, 'simulated');

  await stop();
});
