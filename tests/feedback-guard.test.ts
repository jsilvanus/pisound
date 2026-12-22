import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_NODE_ID, buildSetMutePacket } from '../src/protocol/london-di.js';
import { objectIdBytes } from '../src/dsp/points.js';
import { FeedbackGuard, FeedbackGuardError, ARMING_RESTATEMENT, type FeedbackReport } from '../src/dsp/feedback-guard.js';

const REPORT: FeedbackReport = { freqHz: 1250, levelDbfs: -12, prominenceDb: 24, growthDb: 9, windows: 3, at: 1000, source: 'pivoice' };

function make(options: { mode?: string; softMode?: 'off' | 'alert' | 'mute' } = {}) {
  const sent: Buffer[] = [];
  const guard = new FeedbackGuard({ mode: options.mode ?? 'off', softMode: options.softMode, send: (p) => sent.push(p), now: () => 5000 });
  return { guard, sent };
}

test('off by default: a report does nothing', () => {
  const { guard, sent } = make();
  const ev = guard.onReport(REPORT);
  assert.equal(ev.action, 'none');
  assert.equal(sent.length, 0);
  assert.equal(guard.getState().effective, 'off');
});

test('soft layer cannot go above hard', () => {
  const { guard } = make({ mode: 'alert' });
  assert.throws(() => guard.setSoft('mute', ARMING_RESTATEMENT), (err: unknown) => err instanceof FeedbackGuardError && err.code === 'hard_gate_off');
  assert.equal(guard.getState().soft, 'off');
});

test('alert records the report and sends nothing', () => {
  const { guard, sent } = make({ mode: 'alert' });
  guard.setSoft('alert');
  const ev = guard.onReport(REPORT);
  assert.equal(ev.action, 'alert');
  assert.equal(sent.length, 0);
  assert.equal(guard.getState().events.length, 1);
});

test('arming mute needs the exact restatement', () => {
  const { guard } = make({ mode: 'mute' });
  assert.throws(() => guard.setSoft('mute'), (err: unknown) => err instanceof FeedbackGuardError && err.code === 'restatement_required');
  assert.throws(() => guard.setSoft('mute', 'mute the PA'), FeedbackGuardError);
  assert.equal(guard.setSoft('mute', ARMING_RESTATEMENT).effective, 'mute');
});

test('mute sends only the two Main mute packets and sets the banner', () => {
  const { guard, sent } = make({ mode: 'mute' });
  guard.setSoft('mute', ARMING_RESTATEMENT);
  const ev = guard.onReport(REPORT);
  assert.equal(ev.action, 'mute');
  assert.equal(ev.sent, 2);
  assert.equal(sent.length, 2);
  const expected = [32, 33].map((param) => buildSetMutePacket(param, true, DEFAULT_NODE_ID, Buffer.from(objectIdBytes(361))));
  assert.deepEqual(sent.map((p) => p.toString('hex')), expected.map((p) => p.toString('hex')));
  assert.equal(guard.getState().mutedByGuard, true);
  assert.equal(guard.getState().mutedAt, 5000);
});

test('the guard never sends an unmute', () => {
  const { guard, sent } = make({ mode: 'mute' });
  guard.setSoft('mute', ARMING_RESTATEMENT);
  guard.onReport(REPORT);
  const before = sent.map((p) => p.toString('hex'));
  guard.clearBanner();
  assert.equal(guard.getState().mutedByGuard, false);
  assert.deepEqual(sent.map((p) => p.toString('hex')), before);
});

test('event log is bounded', () => {
  const { guard } = make({ mode: 'alert' });
  guard.setSoft('alert');
  for (let i = 0; i < 80; i++) guard.onReport(REPORT);
  assert.equal(guard.getState().events.length, 50);
});


test('start-up soft layer comes from the env start value and never starts in mute', () => {
  const prevStart = process.env.PISOUND_FEEDBACK_GUARD_START;
  try {
    process.env.PISOUND_FEEDBACK_GUARD_START = 'alert';
    const alert = new FeedbackGuard({ mode: 'mute', send: () => {} });
    assert.equal(alert.getState().soft, 'alert');
    assert.equal(alert.getState().effective, 'alert');

    process.env.PISOUND_FEEDBACK_GUARD_START = 'mute';
    const capped = new FeedbackGuard({ mode: 'mute', send: () => {} });
    assert.equal(capped.getState().soft, 'alert', 'mute in the env must start at alert');

    process.env.PISOUND_FEEDBACK_GUARD_START = 'off';
    assert.equal(new FeedbackGuard({ mode: 'mute', send: () => {} }).getState().soft, 'off');

    delete process.env.PISOUND_FEEDBACK_GUARD_START;
    assert.equal(new FeedbackGuard({ mode: 'mute', send: () => {} }).getState().soft, 'off');
  } finally {
    if (prevStart === undefined) delete process.env.PISOUND_FEEDBACK_GUARD_START; else process.env.PISOUND_FEEDBACK_GUARD_START = prevStart;
  }
});

test('a guard started at alert with hard mute does not mute on a report until armed', () => {
  const sent: Buffer[] = [];
  const guard = new FeedbackGuard({ mode: 'mute', softMode: 'mute', send: (p) => sent.push(p), now: () => 1 });
  assert.equal(guard.getState().soft, 'alert');
  const ev = guard.onReport(REPORT);
  assert.equal(ev.action, 'alert');
  assert.equal(sent.length, 0);
});

test('a start-up value cannot exceed the hard layer', () => {
  const guard = new FeedbackGuard({ mode: 'off', softMode: 'alert', send: () => {} });
  assert.equal(guard.getState().soft, 'off');
});
