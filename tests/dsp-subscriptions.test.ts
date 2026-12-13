import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SubscriptionManager,
  planDspSubscriptions,
  staleThresholdMs,
  type DspSubscriptionPlan,
  type DspSubscriptionTarget,
} from '../src/dsp/discovery/subscriptions.js';
import { DspValueCache } from '../src/dsp/values.js';
import { DSP_POINTS, loadEffectiveCatalog } from '../src/dsp/points.js';
import { emptyWatchConfig, resolveWatch, type WatchConfig } from '../src/dsp/discovery/watch.js';
import { decodePacket, MSG_SET, MSG_SET_PERCENT } from '../src/protocol/london-di.js';
import { WATCH_KEYS, watchTestCatalog } from './watch-catalog.js';

const ALLOWED_TYPES = new Set([0x89, 0x8a, 0x8e, 0x8f]);
const TIMING = { staleMs: 1000, meterRateMs: 500 };

interface Sent {
  type: number;
  objectAddress: number;
  paramId: number;
  rateMs: number | undefined;
}

/** Decodes a packet the manager wrote. The checksum must be valid. */
function decodeSent(packet: Buffer): Sent {
  const body = decodePacket(packet);
  assert.ok(body, 'every packet must have a valid checksum');
  return {
    type: body[0]!,
    objectAddress: body.readUIntBE(4, 3),
    paramId: body.readUInt16BE(7),
    rateMs: body.length >= 13 ? body.readUInt32BE(9) : undefined,
  };
}

/** A mock socket: records every packet written while connected, refuses writes while down. */
function mockSocket() {
  const state = { up: true };
  const written: Buffer[] = [];
  return {
    state,
    written,
    send: (packet: Buffer): boolean => {
      if (!state.up) return false;
      written.push(packet);
      return true;
    },
    /** Returns and clears what was written since the last call, decoded. */
    take(): Sent[] {
      return written.splice(0).map(decodeSent);
    },
  };
}

function target(objectAddress: number, paramId: number, channel: 'state' | 'percent', rateMs = 100, meter = false): DspSubscriptionTarget {
  return { objectAddress, paramId, channel, rateMs, meter };
}

function plan(base: DspSubscriptionTarget[], meters: DspSubscriptionTarget[] = []): DspSubscriptionPlan {
  return { base, meters };
}

/** Sorts sent packets into a comparable string list, e.g. "0x89 260:300 @100". */
function describe(list: Sent[]): string[] {
  return list.map((s) => `0x${s.type.toString(16)} ${s.objectAddress}:${s.paramId}${s.rateMs === undefined ? '' : ` @${s.rateMs}`}`).sort();
}

function assertOnlySubscriptionTypes(list: Sent[]): void {
  for (const s of list) {
    assert.ok(ALLOWED_TYPES.has(s.type), `only 0x89/0x8A/0x8E/0x8F may be written, got 0x${s.type.toString(16)}`);
  }
}

function fixture(overrides: Partial<{ now: () => number }> = {}) {
  const clock = { t: 0 };
  const sock = mockSocket();
  const cache = new DspValueCache();
  const manager = new SubscriptionManager({
    send: sock.send,
    stale: cache,
    now: overrides.now ?? (() => clock.t),
    timing: TIMING,
  });
  return { clock, sock, cache, manager };
}

const GAIN_OBJ = 260;
const GAIN = 300;
const MUTE = 301;
const CH4_GAIN = 310;
const METER_OBJ = 300;
const METER = 1;

test('subscriptions: diff sends only the difference and only subscription types are written', () => {
  const { sock, manager } = fixture();

  manager.configure(plan([target(GAIN_OBJ, GAIN, 'state'), target(GAIN_OBJ, GAIN, 'percent'), target(GAIN_OBJ, MUTE, 'state')]));
  const first = sock.take();
  assert.deepEqual(
    describe(first),
    ['0x89 260:300 @100', '0x89 260:301 @100', '0x8e 260:300 @100'],
  );
  assert.equal(manager.subscribedCount, 2);

  // Same plan again: nothing to send.
  manager.configure(plan([target(GAIN_OBJ, GAIN, 'state'), target(GAIN_OBJ, GAIN, 'percent'), target(GAIN_OBJ, MUTE, 'state')]));
  assert.equal(sock.take().length, 0, 'an unchanged plan must not resend anything');

  // Gain rate changes, a new channel-4 gain is added, the mute is removed.
  manager.configure(
    plan([
      target(GAIN_OBJ, GAIN, 'state', 250),
      target(GAIN_OBJ, GAIN, 'percent', 250),
      target(GAIN_OBJ, CH4_GAIN, 'state'),
      target(GAIN_OBJ, CH4_GAIN, 'percent'),
    ]),
  );
  const second = sock.take();
  assertOnlySubscriptionTypes(second);
  assert.deepEqual(describe(second), [
    '0x89 260:300 @250',
    '0x89 260:310 @100',
    '0x8a 260:301',
    '0x8e 260:300 @250',
    '0x8e 260:310 @100',
  ]);
  assert.equal(manager.isSubscribed(GAIN_OBJ, MUTE), false);
  assert.equal(manager.isSubscribed(GAIN_OBJ, CH4_GAIN, 'percent'), true);
});

test('subscriptions: emptying the plan unsubscribes everything and writes only 0x8A / 0x8F', () => {
  const { sock, manager } = fixture();
  manager.configure(plan([target(GAIN_OBJ, GAIN, 'state'), target(GAIN_OBJ, GAIN, 'percent')]));
  sock.take();

  manager.configure(plan([]));
  const sent = sock.take();
  assertOnlySubscriptionTypes(sent);
  assert.deepEqual(describe(sent), ['0x8a 260:300', '0x8f 260:300']);
  assert.equal(manager.subscribedCount, 0);
});

test('subscriptions: a packet the socket refuses is not recorded, so the next apply retries it', () => {
  const { sock, manager } = fixture();
  sock.state.up = false;
  manager.configure(plan([target(GAIN_OBJ, GAIN, 'state')]));
  assert.equal(sock.take().length, 0);
  assert.equal(manager.isSubscribed(GAIN_OBJ, GAIN), false);

  sock.state.up = true;
  manager.configure(plan([target(GAIN_OBJ, GAIN, 'state')]));
  assert.deepEqual(describe(sock.take()), ['0x89 260:300 @100']);
});

test('subscriptions: reconnect resubscribes everything wanted and clears the stale flags', () => {
  const { sock, cache, manager } = fixture();
  manager.configure(plan([target(GAIN_OBJ, GAIN, 'state'), target(GAIN_OBJ, MUTE, 'state')]));
  sock.take();
  cache.setRaw(GAIN_OBJ, GAIN, 1000);

  // Link drops: values are unverified now.
  sock.state.up = false;
  manager.onDisconnected();
  assert.equal(cache.isStale(GAIN_OBJ, GAIN), true);
  assert.equal(cache.getAt(GAIN_OBJ, GAIN)?.stale, true);

  // A plan change while down goes nowhere.
  manager.configure(plan([target(GAIN_OBJ, GAIN, 'state')]));
  assert.equal(sock.take().length, 0);

  // Reconnect: the device has forgotten every subscription, so everything wanted goes out again.
  sock.state.up = true;
  manager.onConnected();
  const again = sock.take();
  assertOnlySubscriptionTypes(again);
  assert.deepEqual(describe(again), ['0x89 260:300 @100']);
  assert.equal(cache.isStale(GAIN_OBJ, GAIN), false);
});

test('subscriptions: watchdog marks silent points stale and resubscribes at most once per window', () => {
  const { clock, sock, cache, manager } = fixture();
  manager.configure(plan([target(GAIN_OBJ, GAIN, 'state')]));
  sock.take(); // subscribed at t=0

  clock.t = 500;
  manager.checkStale();
  assert.equal(cache.isStale(GAIN_OBJ, GAIN), false, 'within the stale window nothing is flagged');
  assert.equal(sock.take().length, 0);

  clock.t = 1500;
  manager.checkStale();
  assert.equal(cache.isStale(GAIN_OBJ, GAIN), true, 'silent past 1000 ms is stale');
  assert.deepEqual(describe(sock.take()), ['0x89 260:300 @100'], 'a silent point is subscribed again');

  clock.t = 1600;
  manager.checkStale();
  assert.equal(sock.take().length, 0, 'no second resubscribe inside the same window');
  assert.equal(cache.isStale(GAIN_OBJ, GAIN), true);

  // The device answers the subscribe with the current value: fresh again.
  clock.t = 1700;
  manager.noteValue(GAIN_OBJ, GAIN);
  assert.equal(manager.lastSeenAt(GAIN_OBJ, GAIN), 1700);
  assert.equal(cache.isStale(GAIN_OBJ, GAIN), false);

  clock.t = 2000;
  manager.checkStale();
  assert.equal(cache.isStale(GAIN_OBJ, GAIN), false);
});

test('subscriptions: a point that never answers is stale from its subscribe time, measured from the first subscribe', () => {
  const { clock, cache, manager } = fixture();
  clock.t = 10_000;
  manager.configure(plan([target(GAIN_OBJ, GAIN, 'state')]));
  clock.t = 10_900;
  manager.checkStale();
  assert.equal(cache.isStale(GAIN_OBJ, GAIN), false);
  clock.t = 11_100;
  manager.checkStale();
  assert.equal(cache.isStale(GAIN_OBJ, GAIN), true);
});

test('subscriptions: meter points are refcounted by watchers and unsubscribed with the last one', () => {
  const { sock, manager } = fixture();
  const meter = target(METER_OBJ, METER, 'state', 500, true);
  manager.configure(plan([target(GAIN_OBJ, GAIN, 'state')], [meter]));
  const idle = sock.take();
  assert.deepEqual(describe(idle), ['0x89 260:300 @100'], 'no watcher means no meter packet');

  manager.acquireMeters();
  assert.deepEqual(describe(sock.take()), ['0x89 300:1 @500']);
  manager.acquireMeters();
  assert.equal(sock.take().length, 0, 'a second watcher adds no packet');
  assert.equal(manager.meterWatcherCount, 2);

  manager.releaseMeters();
  assert.equal(sock.take().length, 0, 'one watcher still attached: stays subscribed');
  assert.equal(manager.isSubscribed(METER_OBJ, METER), true);

  manager.releaseMeters();
  const last = sock.take();
  assertOnlySubscriptionTypes(last);
  assert.deepEqual(describe(last), ['0x8a 300:1']);
  assert.equal(manager.isSubscribed(METER_OBJ, METER), false);

  manager.releaseMeters();
  assert.equal(manager.meterWatcherCount, 0, 'extra release is ignored');
  assert.equal(sock.take().length, 0);
});

test('subscriptions: meter staleness follows max(2 s, 5 intervals) and is judged against the meter rate', () => {
  const { clock, sock, cache, manager } = fixture();
  manager.configure(plan([], [target(METER_OBJ, METER, 'state', 500, true)]));
  manager.acquireMeters();
  sock.take();

  assert.equal(staleThresholdMs(true, 500, TIMING), 2500);
  clock.t = 2400;
  manager.checkStale();
  assert.equal(cache.isStale(METER_OBJ, METER), false);
  clock.t = 2600;
  manager.checkStale();
  assert.equal(cache.isStale(METER_OBJ, METER), true);
});

test('subscriptions: the legacy plan (built-in catalog, no watch config) subscribes what subscribeDspPoints did', async () => {
  const catalog = await loadEffectiveCatalog({});
  assert.equal(catalog.source, 'builtin');
  const legacy = planDspSubscriptions({
    catalog,
    resolution: resolveWatch(catalog, emptyWatchConfig()),
    watchConfigured: false,
    readEnabled: true,
    metersOn: false,
    meterRateMs: 500,
  });
  assert.equal(legacy.meters.length, DSP_POINTS.filter((p) => p.kind === 'meter').length);
  assert.ok(legacy.base.every((t) => !t.meter), 'meters are not in the base set unless PISOUND_DSP_METERS=1');

  const { sock, manager } = fixture();
  manager.configure(legacy);
  const sent = sock.take();
  assertOnlySubscriptionTypes(sent);

  // The same packets the old code sent: SUBSCRIBE 100 ms per unique non-meter point, SUBSCRIBE PERCENT except on P71.
  const expected: string[] = [];
  const seen = new Set<string>();
  for (const p of DSP_POINTS) {
    if (p.kind === 'meter') continue;
    const key = `${p.objectAddress}:${p.paramId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    expected.push(`0x89 ${key} @100`);
    if (p.objectAddress !== 334) expected.push(`0x8e ${key} @100`);
  }
  assert.deepEqual(describe(sent), expected.sort());
});

test('subscriptions: PISOUND_DSP_METERS=1 (metersOn) keeps meters subscribed without a watcher, raw only', async () => {
  const catalog = await loadEffectiveCatalog({});
  const p = planDspSubscriptions({
    catalog,
    resolution: resolveWatch(catalog, emptyWatchConfig()),
    watchConfigured: false,
    readEnabled: true,
    metersOn: true,
    meterRateMs: 250,
  });
  const { sock, manager } = fixture();
  manager.configure(p);
  const meterKeys = new Set(DSP_POINTS.filter((x) => x.kind === 'meter').map((x) => `${x.objectAddress}:${x.paramId}`));
  const meterPackets = sock.take().filter((s) => meterKeys.has(`${s.objectAddress}:${s.paramId}`));
  assert.ok(meterPackets.length > 0);
  assert.ok(meterPackets.every((s) => s.type === 0x89 && s.rateMs === 250));
});

test('subscriptions: PISOUND_DSP_READ=0 (readEnabled false) plans nothing', async () => {
  const catalog = await loadEffectiveCatalog({});
  const p = planDspSubscriptions({
    catalog,
    resolution: resolveWatch(catalog, emptyWatchConfig()),
    watchConfigured: false,
    readEnabled: false,
    metersOn: true,
    meterRateMs: 500,
  });
  assert.equal(p.base.length + p.meters.length, 0);
});

test('subscriptions: watch plan subscribes exactly the subscribe:true points, and meters only while watched', () => {
  const catalog = watchTestCatalog();
  const config: WatchConfig = {
    schemaVersion: 1,
    entries: [
      { target: { point: WATCH_KEYS.ch3Gain }, subscribe: true, rateMs: 200 },
      { target: { point: WATCH_KEYS.ch3Mute }, subscribe: true },
      { target: { point: WATCH_KEYS.ch4Label }, subscribe: true }, // not subscribable: clamped off by resolveWatch
    ],
  };
  const resolution = resolveWatch(catalog, config);
  const p = planDspSubscriptions({
    catalog,
    resolution,
    watchConfigured: true,
    readEnabled: true,
    metersOn: false,
    meterRateMs: 500,
  });

  const { sock, manager } = fixture();
  manager.configure(p);
  const sent = sock.take();
  assertOnlySubscriptionTypes(sent);
  assert.deepEqual(describe(sent), [
    '0x89 260:300 @200',
    '0x89 260:301 @100',
    '0x8e 260:300 @200',
  ]);

  manager.acquireMeters();
  assert.deepEqual(describe(sock.take()), ['0x89 300:1 @500']);
});

test('subscriptions: cache entries carry lastSeenAt from the value message and the stale flag', () => {
  const cache = new DspValueCache();
  const body = Buffer.alloc(13);
  body[0] = MSG_SET;
  body.writeUInt16BE(1, 1);
  body[3] = 0x03;
  body.writeUIntBE(GAIN_OBJ, 4, 3);
  body.writeUInt16BE(GAIN, 7);
  body.writeInt32BE(42, 9);
  const hit = cache.applyAddressedMessage(body, '2026-12-13T10:00:00.000Z');
  assert.equal(hit?.msgType, MSG_SET);
  const entry = cache.getAt(GAIN_OBJ, GAIN);
  assert.equal(entry?.raw, 42);
  assert.equal(entry?.lastSeenAt, '2026-12-13T10:00:00.000Z');
  assert.equal(entry?.at, entry?.lastSeenAt);
  assert.equal(entry?.stale, false);
  assert.equal(cache.getAt(GAIN_OBJ, MUTE), undefined);

  body[0] = MSG_SET_PERCENT;
  cache.applyAddressedMessage(body, '2026-12-13T10:00:05.000Z');
  assert.equal(cache.getAt(GAIN_OBJ, GAIN)?.lastSeenAt, '2026-12-13T10:00:05.000Z');
});
