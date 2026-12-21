import test from 'node:test';
import assert from 'node:assert/strict';
import { SoundManager } from '../src/manager.js';
import { createServer } from '../src/server.js';
import { ARMING_RESTATEMENT } from '../src/dsp/feedback-guard.js';

const report = { freqHz: 1250, levelDbfs: -14, prominenceDb: 22, growthDb: 8, windows: 3, at: Date.now(), source: 'pivoice' };

function server(mode?: string) {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, feedbackGuardMode: mode });
  const sent: Buffer[] = [];
  (manager as unknown as { soundweb: { send: (p: Buffer) => void } }).soundweb.send = (p) => sent.push(p);
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  return { app, stop, sent };
}

test('guard is off by default: GET shows off and a report sends nothing', async () => {
  const { app, stop, sent } = server();
  try {
    const got = await app.inject({ method: 'GET', url: '/api/v1/feedback-guard' });
    assert.equal(got.json().effective, 'off');
    const rep = await app.inject({ method: 'POST', url: '/api/v1/feedback-guard/report', payload: report });
    assert.equal(rep.statusCode, 202);
    assert.equal(rep.json().action, 'none');
    assert.equal(sent.length, 0);
  } finally {
    await stop?.();
  }
});

test('arming mute needs hard mute and the exact restatement; a report then mutes only Main L/R', async () => {
  const { app, stop, sent } = server('mute');
  try {
    const noText = await app.inject({ method: 'PUT', url: '/api/v1/feedback-guard', payload: { mode: 'mute' } });
    assert.equal(noText.statusCode, 409);
    const ok = await app.inject({ method: 'PUT', url: '/api/v1/feedback-guard', payload: { mode: 'mute', restatement: ARMING_RESTATEMENT } });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().effective, 'mute');
    const rep = await app.inject({ method: 'POST', url: '/api/v1/feedback-guard/report', payload: report });
    assert.equal(rep.json().action, 'mute');
    assert.equal(sent.length, 2);
  } finally {
    await stop?.();
  }
});

test('soft cannot go above hard: hard alert refuses mute', async () => {
  const { app, stop } = server('alert');
  try {
    const res = await app.inject({ method: 'PUT', url: '/api/v1/feedback-guard', payload: { mode: 'mute', restatement: ARMING_RESTATEMENT } });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'hard_gate_off');
  } finally {
    await stop?.();
  }
});

test('bad report is rejected', async () => {
  const { app, stop } = server('alert');
  try {
    const res = await app.inject({ method: 'POST', url: '/api/v1/feedback-guard/report', payload: { freqHz: 'x' } });
    assert.equal(res.statusCode, 400);
  } finally {
    await stop?.();
  }
});
