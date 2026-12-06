import test from 'node:test';
import assert from 'node:assert/strict';
import { AgcGate, AgcGateError } from '../src/dsp/agc-gate.js';
import { SoundManager, type SoundManagerOptions } from '../src/manager.js';
import { createServer } from '../src/server.js';
import type { MicChannelState } from '../src/types.js';

/** Captures every packet the manager hands to the DSP socket (the simulator), from now on. */
function captureSends(manager: SoundManager): Buffer[] {
  const sent: Buffer[] = [];
  const internal = manager as unknown as { soundweb: { send: (packet: Buffer) => void } };
  internal.soundweb.send = (packet: Buffer) => {
    sent.push(packet);
  };
  return sent;
}

/** Makes a manager with the general write gate closed (hard and soft off), AGC layers as given. */
function makeManager(options: Pick<SoundManagerOptions, 'agcWriteMode' | 'agcSoftMode'> = {}): SoundManager {
  return new SoundManager({
    mode: 'simulation',
    enableAutoPiLoop: false,
    dspWriteMode: 'off',
    dspSoftMode: 'off',
    ...options,
  });
}

/**
 * Quiet voice on kapula1 (agc-pi, on by default): peak -30 dBFS against a -22 target, so the rider
 * ramps the fader up. Ticks 5 x 100 ms. Returns the channel after the ticks.
 */
function runQuietVoice(manager: SoundManager): MicChannelState {
  manager.updateChannelMeter('kapula1', -30);
  for (let i = 0; i < 5; i++) manager.tickAutoPi(100);
  return manager.getChannel('kapula1')!;
}

/** Sets up a second agc-pi channel (madonna1, on) and a non-AGC channel (wired1, on) and loud meters. */
function setUpTwoChannels(manager: SoundManager): void {
  manager.setMicState('madonna1', true);
  manager.setChannelAgc('madonna1', { mode: 'agc-pi' });
  manager.setChannelAgc('wired1', { mode: 'none' });
  manager.updateChannelMeter('kapula1', -30);
  manager.updateChannelMeter('madonna1', -30);
  manager.updateChannelMeter('wired1', -30);
}

test('AgcGate: hard layer from env (exactly bypass), soft starts off, effective needs both', () => {
  const saved = process.env.PISOUND_AGC_WRITE;
  try {
    delete process.env.PISOUND_AGC_WRITE;
    assert.deepEqual(new AgcGate().getState(), { hard: 'off', soft: 'off', effective: 'off' });

    process.env.PISOUND_AGC_WRITE = 'bypass';
    assert.deepEqual(new AgcGate().getState(), { hard: 'bypass', soft: 'off', effective: 'off' });

    process.env.PISOUND_AGC_WRITE = 'BYPASS';
    assert.equal(new AgcGate().getState().hard, 'off');
    process.env.PISOUND_AGC_WRITE = 'confirm';
    assert.equal(new AgcGate().getState().hard, 'off');
  } finally {
    if (saved === undefined) delete process.env.PISOUND_AGC_WRITE;
    else process.env.PISOUND_AGC_WRITE = saved;
  }
});

test('AgcGate: soft bypass with hard off throws hard_gate_off; off is immediate and notifies', () => {
  const changes: string[] = [];
  const gate = new AgcGate({ mode: 'off', onChange: (s) => changes.push(s.effective) });
  assert.throws(
    () => gate.setSoft('bypass'),
    (err: unknown) => err instanceof AgcGateError && err.code === 'hard_gate_off',
  );
  assert.deepEqual(gate.getState(), { hard: 'off', soft: 'off', effective: 'off' });

  const open = new AgcGate({ mode: 'bypass' });
  assert.equal(open.setSoft('bypass').effective, 'bypass');
  assert.equal(open.setSoft('off').effective, 'off');

  // Notifications: only real changes, and the soft layer change itself.
  const both = new AgcGate({ mode: 'bypass', onChange: (s) => changes.push(s.effective) });
  both.setSoft('bypass');
  both.setSoft('bypass');
  both.setSoft('off');
  assert.deepEqual(changes, ['bypass', 'off']);
});

test('default (both layers off): quiet voice moves the volume, sends zero packets, agcDryRun true', () => {
  const saved = process.env.PISOUND_AGC_WRITE;
  try {
    delete process.env.PISOUND_AGC_WRITE;
    const manager = makeManager();
    const sent = captureSends(manager);
    const before = manager.getChannel('kapula1')!.volumePercent;

    const kapula1 = runQuietVoice(manager);

    assert.ok(kapula1.volumePercent > before, `expected fader to rise from ${before}, got ${kapula1.volumePercent}`);
    assert.equal(sent.length, 0);
    assert.equal(kapula1.agcDryRun, true);
    assert.deepEqual(manager.getAgcGateState(), { hard: 'off', soft: 'off', effective: 'off' });
    manager.close();
  } finally {
    if (saved !== undefined) process.env.PISOUND_AGC_WRITE = saved;
  }
});

test('hard bypass + soft off: still zero packets (soft layer is the switch)', () => {
  const manager = makeManager({ agcWriteMode: 'bypass' });
  const sent = captureSends(manager);

  const kapula1 = runQuietVoice(manager);

  assert.equal(manager.getAgcGateState().effective, 'off');
  assert.equal(sent.length, 0);
  assert.equal(kapula1.agcDryRun, true);
  manager.close();
});

test('soft bypass with hard off: refused with hard_gate_off, and PUT /api/v1/agc/gate answers 409', async () => {
  const manager = makeManager();
  const sent = captureSends(manager);
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  try {
    assert.throws(() => manager.setAgcGateSoft('bypass'), (err: unknown) => err instanceof AgcGateError && err.code === 'hard_gate_off');

    const res = await app.inject({ method: 'PUT', url: '/api/v1/agc/gate', payload: { mode: 'bypass' } });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'hard_gate_off');
    assert.deepEqual(manager.getAgcGateState(), { hard: 'off', soft: 'off', effective: 'off' });

    runQuietVoice(manager);
    assert.equal(sent.length, 0);
  } finally {
    await stop();
    manager.close();
  }
});

test('both layers bypass: packets only for agc-pi channels, while the general write gate stays off', () => {
  const manager = makeManager({ agcWriteMode: 'bypass', agcSoftMode: 'bypass' });
  setUpTwoChannels(manager);
  const sent = captureSends(manager);

  // Record which channels the loop actually moved (each move is one packet).
  const moved: string[] = [];
  manager.on('mic_change', (ch: MicChannelState) => moved.push(ch.id));

  for (let i = 0; i < 5; i++) manager.tickAutoPi(100);

  assert.equal(manager.getAgcGateState().effective, 'bypass');
  assert.equal(manager.getWriteGateState().effective, 'off', 'general write gate must stay off');
  assert.ok(sent.length > 0, 'expected fader packets');
  assert.equal(sent.length, moved.length, 'one packet per moved channel');
  assert.ok(moved.length > 0 && moved.every((id) => id === 'kapula1' || id === 'madonna1'), `moved: ${moved.join(',')}`);
  assert.equal(manager.getChannel('wired1')!.agcDryRun, false, 'wired1 is not agc-pi: nothing computed for it');
  assert.equal(manager.getChannel('kapula1')!.agcDryRun, false);
  assert.equal(manager.getChannel('madonna1')!.agcDryRun, false);

  // The general gate still refuses a proposal at the same time.
  assert.throws(() => manager.getDspGate().propose([{ kind: 'point', pointId: 'sakasti.gain', value: 0 }]), /write gate is off|dsp_write_disabled/);
  manager.close();
});

test('PUT /api/v1/agc/gate off is immediate and stops sends', async () => {
  const manager = makeManager({ agcWriteMode: 'bypass', agcSoftMode: 'bypass' });
  const sent = captureSends(manager);
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  try {
    runQuietVoice(manager);
    const beforeOff = sent.length;
    assert.ok(beforeOff > 0);

    const off = await app.inject({ method: 'PUT', url: '/api/v1/agc/gate', payload: { mode: 'off' } });
    assert.equal(off.statusCode, 200);
    assert.deepEqual(off.json(), { hard: 'bypass', soft: 'off', effective: 'off' });

    const got = await app.inject({ method: 'GET', url: '/api/v1/agc/gate' });
    assert.equal(got.json().effective, 'off');

    manager.updateChannelMeter('kapula1', -14); // loud: ramp down, would send if bypass
    for (let i = 0; i < 5; i++) manager.tickAutoPi(100);
    assert.equal(sent.length, beforeOff, 'no packets after PUT off');
    assert.equal(manager.getChannel('kapula1')!.agcDryRun, true);
  } finally {
    await stop();
    manager.close();
  }
});

test('HTTP: bad mode is 400; health and status carry agcGate next to writeGate', async () => {
  const manager = makeManager({ agcWriteMode: 'bypass' });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  try {
    const bad = await app.inject({ method: 'PUT', url: '/api/v1/agc/gate', payload: { mode: 'confirm' } });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error, 'bad_mode');

    const on = await app.inject({ method: 'PUT', url: '/api/v1/agc/gate', payload: { mode: 'bypass' } });
    assert.equal(on.statusCode, 200);
    assert.equal(on.json().effective, 'bypass');

    const health = await app.inject({ method: 'GET', url: '/health' });
    assert.deepEqual(health.json().agcGate, { hard: 'bypass', soft: 'bypass', effective: 'bypass' });
    const status = await app.inject({ method: 'GET', url: '/api/v1/status' });
    assert.deepEqual(status.json().agcGate, { hard: 'bypass', soft: 'bypass', effective: 'bypass' });
    assert.deepEqual(status.json().writeGate, { hard: 'off', soft: 'off', effective: 'off' });
  } finally {
    await stop();
    manager.close();
  }
});
