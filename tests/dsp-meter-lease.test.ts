import test from 'node:test';
import assert from 'node:assert/strict';
import { SubscriptionManager, type DspSubscriptionTarget } from '../src/dsp/discovery/subscriptions.js';
import {
  MAX_METER_LEASES,
  MeterLeaseError,
  MeterLeases,
  clampMeterLeaseMs,
  readMeterLeaseDefaultMs,
} from '../src/dsp/discovery/meter-leases.js';
import { decodePacket } from '../src/protocol/london-di.js';
import { createServer } from '../src/server.js';
import { SoundManager } from '../src/manager.js';

const ALLOWED_TYPES = new Set([0x89, 0x8a, 0x8e, 0x8f]);
const TIMING = { staleMs: 1000, meterRateMs: 500 };
const METER_OBJ = 300;
const METER = 1;
const DEFAULT = 30000;

/** A mock socket that records every packet written, decoded as type, object:param and rate. */
function mockSocket() {
  const written: { type: number; objectAddress: number; paramId: number }[] = [];
  return {
    written,
    send: (packet: Buffer): boolean => {
      const body = decodePacket(packet);
      assert.ok(body, 'every packet must have a valid checksum');
      assert.ok(ALLOWED_TYPES.has(body[0]!), `only subscription packets may be written, got 0x${body[0]!.toString(16)}`);
      written.push({ type: body[0]!, objectAddress: body.readUIntBE(4, 3), paramId: body.readUInt16BE(7) });
      return true;
    },
    take(): string[] {
      return written.splice(0).map((s) => `0x${s.type.toString(16)} ${s.objectAddress}:${s.paramId}`);
    },
  };
}

/**
 * A subscription manager with one meter candidate, and a lease registry wired to it the same way the
 * SoundManager wires them. The clock is a plain variable the test moves.
 */
function fixture(defaultTtlMs?: number) {
  const clock = { t: 0 };
  let nextId = 0;
  const sock = mockSocket();
  const subs = new SubscriptionManager({ send: sock.send, now: () => clock.t, timing: TIMING });
  subs.configure({
    base: [],
    meters: [{ objectAddress: METER_OBJ, paramId: METER, channel: 'state', rateMs: 500, meter: true } satisfies DspSubscriptionTarget],
  });
  const leases = new MeterLeases({
    acquire: () => subs.acquireMeters(),
    release: () => subs.releaseMeters(),
    now: () => clock.t,
    defaultTtlMs,
    newId: () => `lease-${++nextId}`,
  });
  return { clock, sock, subs, leases };
}

const METER_PACKET_SUB = '0x89 300:1';
const METER_PACKET_UNSUB = '0x8a 300:1';

test('lease: create acquires the meters (one SUBSCRIBE) and reports the default ttl', () => {
  const { sock, subs, leases } = fixture();
  assert.deepEqual(sock.take(), []);
  const lease = leases.create();
  assert.equal(lease.leaseId, 'lease-1');
  assert.equal(lease.ttlMs, DEFAULT);
  assert.equal(lease.expiresAt, new Date(DEFAULT).toISOString());
  assert.equal(subs.meterWatcherCount, 1);
  assert.deepEqual(sock.take(), [METER_PACKET_SUB]);
});

test('lease: expiry releases the meters and sends UNSUBSCRIBE, from sweep() and from any call', () => {
  const { clock, sock, subs, leases } = fixture();
  leases.create(10000);
  sock.take();

  clock.t = 9999;
  assert.equal(leases.sweep(), 0, 'not yet expired');
  assert.equal(subs.meterWatcherCount, 1);

  clock.t = 10000;
  assert.equal(leases.sweep(), 1, 'expires at its expiry time');
  assert.equal(subs.meterWatcherCount, 0);
  assert.equal(subs.isSubscribed(METER_OBJ, METER), false);
  assert.deepEqual(sock.take(), [METER_PACKET_UNSUB]);

  // A lapsed lease is gone for every call, even when the timer has not swept yet.
  leases.create(5000);
  sock.take();
  clock.t += 5000;
  assert.equal(leases.status().active, 0, 'status() sweeps first');
  assert.equal(subs.meterWatcherCount, 0);
  assert.deepEqual(sock.take(), [METER_PACKET_UNSUB]);
});

test('lease: renew extends the expiry and does not add a watcher', () => {
  const { clock, sock, subs, leases } = fixture();
  const first = leases.create(10000);
  sock.take();

  clock.t = 8000;
  const renewed = leases.renew(first.leaseId);
  assert.equal(renewed.leaseId, first.leaseId);
  assert.equal(renewed.expiresAt, new Date(8000 + 10000).toISOString());
  assert.equal(subs.meterWatcherCount, 1, 'renewing is not a second watcher');
  assert.equal(sock.take().length, 0, 'renewing sends nothing');

  clock.t = 15000;
  assert.equal(leases.sweep(), 0, 'the renewal kept it alive past the original expiry');
  clock.t = 18000;
  assert.equal(leases.sweep(), 1, 'and it expires at the renewed time');
  assert.deepEqual(sock.take(), [METER_PACKET_UNSUB]);
});

test('lease: renew with a new ttl replaces the ttl; an expired lease cannot be renewed', () => {
  const { clock, leases } = fixture();
  const lease = leases.create(10000);
  clock.t = 1000;
  assert.equal(leases.renew(lease.leaseId, 60000).ttlMs, 60000);

  clock.t = 61001;
  assert.throws(
    () => leases.renew(lease.leaseId),
    (err: unknown) => err instanceof MeterLeaseError && err.code === 'unknown_lease' && err.status === 404,
  );
});

test('lease: delete releases now, and a second delete is unknown_lease', () => {
  const { sock, subs, leases } = fixture();
  const lease = leases.create();
  sock.take();
  leases.delete(lease.leaseId);
  assert.equal(subs.meterWatcherCount, 0);
  assert.deepEqual(sock.take(), [METER_PACKET_UNSUB]);
  assert.throws(
    () => leases.delete(lease.leaseId),
    (err: unknown) => err instanceof MeterLeaseError && err.code === 'unknown_lease',
  );
  assert.equal(subs.meterWatcherCount, 0, 'a refused delete releases nothing more');
});

test('lease: two live leases are one SUBSCRIBE; the meters go off with the last one', () => {
  const { sock, subs, leases } = fixture();
  const a = leases.create();
  const b = leases.create();
  assert.deepEqual(sock.take(), [METER_PACKET_SUB], 'the second lease adds no packet');
  assert.equal(subs.meterWatcherCount, 2);

  leases.delete(a.leaseId);
  assert.equal(sock.take().length, 0, 'one lease left: stays subscribed');
  assert.equal(subs.isSubscribed(METER_OBJ, METER), true);

  leases.delete(b.leaseId);
  assert.deepEqual(sock.take(), [METER_PACKET_UNSUB]);
  assert.equal(subs.meterWatcherCount, 0);
});

test('lease: at most MAX_METER_LEASES live leases; renewing at the cap is allowed; expiry frees a slot', () => {
  const { clock, leases } = fixture();
  assert.equal(MAX_METER_LEASES, 8);
  const ids: string[] = [];
  for (let i = 0; i < MAX_METER_LEASES; i++) ids.push(leases.create().leaseId);

  assert.throws(
    () => leases.create(),
    (err: unknown) => err instanceof MeterLeaseError && err.code === 'too_many_leases' && err.status === 409,
  );
  assert.equal(leases.status().active, MAX_METER_LEASES, 'the refused create left nothing behind');

  assert.equal(leases.renew(ids[0]!).leaseId, ids[0], 'renewing an existing lease is not a new one');

  leases.delete(ids[1]!);
  assert.equal(leases.create().ttlMs, DEFAULT, 'a released slot can be used again');

  // Everything expires; the slots come back with the time.
  clock.t = DEFAULT + 1;
  assert.equal(leases.status().active, 0);
  assert.equal(leases.create().ttlMs, DEFAULT);
});

test('lease: ttl is clamped to [5 s, 120 s] and rounded; a non-number is bad_ttl', () => {
  const { leases } = fixture();
  assert.equal(leases.create(1).ttlMs, 5000, 'below the minimum: 5 s');
  assert.equal(leases.create(1e9).ttlMs, 120000, 'above the maximum: 120 s');
  assert.equal(leases.create(12345.6).ttlMs, 12346, 'rounded to whole ms');
  assert.equal(leases.create(60000).ttlMs, 60000);
  assert.equal(leases.create().ttlMs, DEFAULT, 'no ttl: the default');

  for (const bad of ['abc', NaN, Infinity, null, {}]) {
    assert.throws(
      () => leases.create(bad),
      (err: unknown) => err instanceof MeterLeaseError && err.code === 'bad_ttl' && err.status === 400,
      `ttlMs ${String(bad)} must be refused`,
    );
  }
});

test('lease: the default comes from PISOUND_DSP_METER_LEASE_MS, clamped; unset or junk is 30 s', () => {
  assert.equal(clampMeterLeaseMs(1), 5000);
  assert.equal(clampMeterLeaseMs(999999), 120000);
  assert.equal(readMeterLeaseDefaultMs({}), DEFAULT);
  assert.equal(readMeterLeaseDefaultMs({ PISOUND_DSP_METER_LEASE_MS: '' }), DEFAULT);
  assert.equal(readMeterLeaseDefaultMs({ PISOUND_DSP_METER_LEASE_MS: 'soon' }), DEFAULT);
  assert.equal(readMeterLeaseDefaultMs({ PISOUND_DSP_METER_LEASE_MS: '1' }), 5000);
  assert.equal(readMeterLeaseDefaultMs({ PISOUND_DSP_METER_LEASE_MS: '999999' }), 120000);
  assert.equal(readMeterLeaseDefaultMs({ PISOUND_DSP_METER_LEASE_MS: '60000' }), 60000);

  const { leases } = fixture(1);
  assert.equal(leases.status().defaultTtlMs, 5000, 'a constructed default is clamped too');
  assert.equal(leases.create().ttlMs, 5000);
});

test('lease: status reports the live count, bounds and the soonest expiry; ids are not listed', () => {
  const { clock, leases } = fixture();
  assert.deepEqual(leases.status(), {
    active: 0,
    max: 8,
    defaultTtlMs: DEFAULT,
    minTtlMs: 5000,
    maxTtlMs: 120000,
    soonestExpiresAt: null,
  });
  leases.create(20000);
  clock.t = 1000;
  leases.create(5000);
  const s = leases.status();
  assert.equal(s.active, 2);
  assert.equal(s.soonestExpiresAt, new Date(6000).toISOString());
  assert.equal(JSON.stringify(s).includes('lease-'), false);
});

// ---- HTTP: the routes, and the SSE change ----

async function withServer(fn: (ctx: { manager: SoundManager; base: string; app: ReturnType<typeof createServer>['app'] }) => Promise<void>) {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  try {
    await fn({ manager, base: url, app });
  } finally {
    await stop();
  }
}

test('lease routes: create 201, status, renew 200, delete 200, then unknown_lease 404', async () => {
  await withServer(async ({ app, manager }) => {
    const created = await app.inject({ method: 'POST', url: '/api/v1/dsp/meters/lease', payload: { ttlMs: 10000 } });
    assert.equal(created.statusCode, 201);
    const lease = created.json() as { leaseId: string; expiresAt: string; ttlMs: number };
    assert.equal(lease.ttlMs, 10000);
    assert.match(lease.leaseId, /^[0-9a-f-]{36}$/);

    const status = (await app.inject({ method: 'GET', url: '/api/v1/dsp/meters/lease' })).json() as Record<string, unknown>;
    assert.equal(status.active, 1);
    assert.equal(status.soonestExpiresAt, lease.expiresAt);
    assert.equal(status.max, 8);

    const renewed = await app.inject({ method: 'POST', url: '/api/v1/dsp/meters/lease', payload: { leaseId: lease.leaseId } });
    assert.equal(renewed.statusCode, 200);
    assert.equal((renewed.json() as { leaseId: string }).leaseId, lease.leaseId);

    const del = await app.inject({ method: 'DELETE', url: `/api/v1/dsp/meters/lease/${lease.leaseId}` });
    assert.equal(del.statusCode, 200);
    assert.equal(manager.getMeterLeaseStatus().active, 0);

    const again = await app.inject({ method: 'DELETE', url: `/api/v1/dsp/meters/lease/${lease.leaseId}` });
    assert.equal(again.statusCode, 404);
    assert.equal((again.json() as { error: string }).error, 'unknown_lease');

    const renewGone = await app.inject({ method: 'POST', url: '/api/v1/dsp/meters/lease', payload: { leaseId: lease.leaseId } });
    assert.equal(renewGone.statusCode, 404);
    assert.equal((renewGone.json() as { error: string }).error, 'unknown_lease');
  });
});

test('lease routes: bad input is refused with 400; the eighth lease is the last, the ninth is 409', async () => {
  await withServer(async ({ app }) => {
    const badTtl = await app.inject({ method: 'POST', url: '/api/v1/dsp/meters/lease', payload: { ttlMs: 'soon' } });
    assert.equal(badTtl.statusCode, 400);
    assert.equal((badTtl.json() as { error: string }).error, 'bad_ttl');

    const badId = await app.inject({ method: 'POST', url: '/api/v1/dsp/meters/lease', payload: { leaseId: 7 } });
    assert.equal(badId.statusCode, 400);
    assert.equal((badId.json() as { error: string }).error, 'bad_lease');

    const ids: string[] = [];
    for (let i = 0; i < MAX_METER_LEASES; i++) {
      const res = await app.inject({ method: 'POST', url: '/api/v1/dsp/meters/lease', payload: {} });
      assert.equal(res.statusCode, 201);
      ids.push((res.json() as { leaseId: string }).leaseId);
    }
    const ninth = await app.inject({ method: 'POST', url: '/api/v1/dsp/meters/lease', payload: {} });
    assert.equal(ninth.statusCode, 409);
    assert.equal((ninth.json() as { error: string }).error, 'too_many_leases');

    for (const id of ids) await app.inject({ method: 'DELETE', url: `/api/v1/dsp/meters/lease/${id}` });
  });
});

test('SSE: an open events stream takes no meter lease, and closing it changes nothing', async () => {
  await withServer(async ({ base, manager }) => {
    const subs = (manager as unknown as { subscriptions: SubscriptionManager }).subscriptions;
    const controller = new AbortController();
    const res = await fetch(`${base}/api/v1/events`, { signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    assert.ok(!first.done, 'the stream sends the snapshot first');
    assert.equal(subs.meterWatcherCount, 0, 'an attached SSE client is not a meter watcher');
    assert.equal(manager.getMeterLeaseStatus().active, 0);

    controller.abort();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(subs.meterWatcherCount, 0);
  });
});
