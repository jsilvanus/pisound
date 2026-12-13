import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';
import { SoundManager } from '../src/manager.js';
import {
  SweepError,
  SweepRunner,
  SweepWaiter,
  selectSweepPoints,
  sweepRead,
  type SweepIo,
  type SweepPoint,
} from '../src/dsp/discovery/sweep.js';
import { decodePacket } from '../src/protocol/london-di.js';
import { WATCH_KEYS, watchTestCatalog } from './watch-catalog.js';

const READ_TYPES = new Set([0x89, 0x8a]);

interface Sent {
  type: number;
  objectAddress: number;
  paramId: number;
}

function decodeSent(packet: Buffer): Sent {
  const body = decodePacket(packet);
  assert.ok(body, 'every packet must have a valid checksum');
  return { type: body[0]!, objectAddress: body.readUIntBE(4, 3), paramId: body.readUInt16BE(7) };
}

function point(objectAddress: number, paramId: number, subscribable = true): SweepPoint {
  return { key: `o${objectAddress}.p${paramId}`, objectAddress, paramId, subscribable };
}

interface FakeDeviceOptions {
  /** Points that answer a SUBSCRIBE with a value. */
  answers?: (objectAddress: number, paramId: number) => boolean;
  /** Points held by the subscription manager. */
  managed?: Set<string>;
  /** Points with a cached value. */
  cached?: Set<string>;
  /** Make the nth SUBSCRIBE (1-based) throw, like a broken socket write. */
  throwOnSubscribe?: number;
  /** Socket down: every write returns false. */
  connected?: boolean;
  /** Answer delay in ms. Undefined answers synchronously, as the simulator does. */
  delayMs?: number;
}

/** A fake DSP: answers SUBSCRIBE for the chosen points and records every packet written. */
function fakeDevice(opts: FakeDeviceOptions = {}) {
  const sent: Sent[] = [];
  const waiter = new SweepWaiter();
  let subscribes = 0;
  const io: SweepIo = {
    waiter,
    managed: (o, p) => opts.managed?.has(`o${o}.p${p}`) ?? false,
    hasValue: (o, p) => opts.cached?.has(`o${o}.p${p}`) ?? false,
    send: (packet) => {
      const s = decodeSent(packet);
      sent.push(s);
      if (opts.connected === false) return false;
      if (s.type === 0x89) {
        subscribes += 1;
        if (opts.throwOnSubscribe === subscribes) throw new Error('socket write failed');
        const answers = opts.answers ? opts.answers(s.objectAddress, s.paramId) : true;
        if (answers) {
          const deliver = () => waiter.noteValue(s.objectAddress, s.paramId);
          if (opts.delayMs === undefined) deliver();
          else setTimeout(deliver, opts.delayMs);
        }
      }
      return true;
    },
  };
  return { io, sent };
}

const shape = (list: Sent[]): string[] => list.map((s) => `${s.type.toString(16)} ${s.objectAddress}:${s.paramId}`);

// ---- sweepRead ----

test('sweepRead: answered points are confirmed, silent ones unconfirmed', async () => {
  const dev = fakeDevice({ answers: (_o, p) => p === 1 || p === 3 });
  const points = [1, 2, 3, 4, 5].map((p) => point(300, p));
  const result = await sweepRead(points, dev.io, { batch: 2, timeoutMs: 30 });
  assert.deepEqual([...result.confirmed].sort(), ['o300.p1', 'o300.p3']);
  assert.deepEqual([...result.unconfirmed].sort(), ['o300.p2', 'o300.p4', 'o300.p5']);
});

test('sweepRead: every subscribe is followed by its unsubscribe, also for silent points', async () => {
  const dev = fakeDevice({ answers: () => false });
  const points = [1, 2, 3].map((p) => point(300, p));
  await sweepRead(points, dev.io, { batch: 2, timeoutMs: 20 });
  const subs = dev.sent.filter((s) => s.type === 0x89).map((s) => s.paramId).sort();
  const unsubs = dev.sent.filter((s) => s.type === 0x8a).map((s) => s.paramId).sort();
  assert.deepEqual(subs, [1, 2, 3]);
  assert.deepEqual(unsubs, subs, 'one UNSUBSCRIBE per SUBSCRIBE');
});

test('sweepRead: batches are subscribed then unsubscribed one batch at a time', async () => {
  const dev = fakeDevice();
  await sweepRead([1, 2, 3, 4, 5].map((p) => point(300, p)), dev.io, { batch: 2, timeoutMs: 30 });
  assert.deepEqual(shape(dev.sent), [
    '89 300:1', '89 300:2', '8a 300:1', '8a 300:2',
    '89 300:3', '89 300:4', '8a 300:3', '8a 300:4',
    '89 300:5', '8a 300:5',
  ]);
});

test('sweepRead: only SUBSCRIBE and UNSUBSCRIBE packets are written', async () => {
  const dev = fakeDevice({ answers: (_o, p) => p % 2 === 0 });
  await sweepRead([1, 2, 3, 4].map((p) => point(300, p)), dev.io, { batch: 3, timeoutMs: 20 });
  assert.ok(dev.sent.length > 0);
  for (const s of dev.sent) assert.ok(READ_TYPES.has(s.type), `unexpected message type 0x${s.type.toString(16)}`);
});

test('sweepRead: a point held by the subscription manager is read from the cache and never touched', async () => {
  const dev = fakeDevice({ managed: new Set(['o300.p2']), cached: new Set(['o300.p2']) });
  const result = await sweepRead([point(300, 1), point(300, 2)], dev.io, { batch: 5, timeoutMs: 20 });
  assert.equal(dev.sent.some((s) => s.paramId === 2), false, 'no packet for the managed point');
  assert.deepEqual(result.skippedManaged, ['o300.p2']);
  assert.ok(result.confirmed.includes('o300.p2'), 'cached managed point counts as confirmed');
});

test('sweepRead: a managed point with no cached value is reported unconfirmed, still not touched', async () => {
  const dev = fakeDevice({ managed: new Set(['o300.p2']) });
  const result = await sweepRead([point(300, 2)], dev.io, { timeoutMs: 20 });
  assert.equal(dev.sent.length, 0);
  assert.deepEqual(result.unconfirmed, ['o300.p2']);
});

test('sweepRead: non-subscribable (string) points are skipped without a packet', async () => {
  const dev = fakeDevice();
  const result = await sweepRead([point(300, 1, false), point(300, 2)], dev.io, { timeoutMs: 20 });
  assert.equal(dev.sent.some((s) => s.paramId === 1), false);
  assert.deepEqual(result.skippedNotSubscribable, ['o300.p1']);
  assert.deepEqual(result.confirmed, ['o300.p2']);
});

test('sweepRead: a write error mid-batch still unsubscribes what was subscribed, then fails', async () => {
  const dev = fakeDevice({ throwOnSubscribe: 3 });
  const points = [1, 2, 3, 4].map((p) => point(300, p));
  await assert.rejects(sweepRead(points, dev.io, { batch: 4, timeoutMs: 20 }), /socket write failed/);
  const unsubs = dev.sent.filter((s) => s.type === 0x8a).map((s) => s.paramId).sort();
  assert.deepEqual(unsubs, [1, 2], 'exactly the points subscribed before the error are unsubscribed');
});

test('sweepRead: a socket that is down marks everything unconfirmed and sends nothing it did not subscribe', async () => {
  const dev = fakeDevice({ connected: false });
  const result = await sweepRead([point(300, 1), point(300, 2)], dev.io, { batch: 5, timeoutMs: 20 });
  assert.deepEqual(result.unconfirmed, ['o300.p1', 'o300.p2']);
  assert.equal(dev.sent.filter((s) => s.type === 0x8a).length, 0, 'nothing was subscribed, so nothing to unsubscribe');
});

test('sweepRead: a late answer after the timeout is not confirmed', async () => {
  const dev = fakeDevice({ delayMs: 60 });
  const result = await sweepRead([point(300, 1)], dev.io, { timeoutMs: 10 });
  assert.deepEqual(result.unconfirmed, ['o300.p1']);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(dev.sent.filter((s) => s.type === 0x8a).length, 1, 'still unsubscribed');
});

test('sweepRead: reports progress up to the total', async () => {
  const dev = fakeDevice();
  const progress: Array<[number, number]> = [];
  await sweepRead([point(300, 1), point(300, 2), point(300, 3)], dev.io, {
    batch: 2,
    timeoutMs: 20,
    onProgress: (done, total) => progress.push([done, total]),
  });
  assert.deepEqual(progress.at(-1), [3, 3]);
});

// ---- SweepRunner ----

function runnerWith(io: SweepIo, extra: Partial<ConstructorParameters<typeof SweepRunner>[0]> = {}) {
  return new SweepRunner({
    catalog: async () => watchTestCatalog(),
    io,
    maxPoints: 5000,
    readEnabled: () => true,
    batch: 10,
    timeoutMs: 20,
    ...extra,
  });
}

async function waitForJob(runner: SweepRunner, id: string) {
  for (let i = 0; i < 500; i++) {
    const job = runner.get(id);
    if (job && job.state !== 'running') return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('job did not finish');
}

test('SweepRunner: a second sweep while one runs is refused with sweep_in_progress', async () => {
  const dev = fakeDevice({ delayMs: 40 });
  const runner = runnerWith(dev.io, { timeoutMs: 200 });
  const { id } = await runner.start({ object: 260 });
  await assert.rejects(runner.start({ object: 300 }), (err: unknown) => {
    assert.ok(err instanceof SweepError);
    assert.equal(err.code, 'sweep_in_progress');
    assert.equal(err.status, 409);
    return true;
  });
  const job = await waitForJob(runner, id);
  assert.equal(job.state, 'done');
  await runner.start({ object: 260 });
});

test('SweepRunner: a sweep that fails is recorded as failed and releases the lock', async () => {
  const dev = fakeDevice({ throwOnSubscribe: 1 });
  const runner = runnerWith(dev.io);
  const { id } = await runner.start({ object: 260 });
  const job = await waitForJob(runner, id);
  assert.equal(job.state, 'failed');
  assert.match(job.error ?? '', /socket write failed/);
  await runner.start({ object: 260 });
});

test('SweepRunner: the job reports confirmed, unconfirmed keys and skipped counts', async () => {
  // ch3 gain is held by a subscription (no cached value, so unconfirmed); ch3 mute and ch4 gain answer; ch4 label is a string.
  const dev = fakeDevice({ managed: new Set([WATCH_KEYS.ch3Gain]) });
  const runner = runnerWith(dev.io);
  const { id } = await runner.start({ object: 260 });
  const job = await waitForJob(runner, id);
  assert.equal(job.state, 'done');
  assert.equal(job.progress.total, 4);
  assert.deepEqual(job.skipped, { managed: 1, notSubscribable: 1 });
  assert.deepEqual(job.unconfirmed, [WATCH_KEYS.ch3Gain], 'managed point without a cached value');
  assert.equal(job.confirmed, 2);
  assert.equal(dev.sent.some((s) => s.paramId === 300), false, 'managed point is never subscribed by the sweep');
});

test('SweepRunner: reads are cut when PISOUND_DSP_READ=0', async () => {
  const dev = fakeDevice();
  const runner = runnerWith(dev.io, { readEnabled: () => false });
  await assert.rejects(runner.start({ object: 260 }), (err: unknown) => err instanceof SweepError && err.code === 'read_disabled');
  assert.equal(dev.sent.length, 0);
});

test('SweepRunner: keeps the last 5 jobs', async () => {
  const dev = fakeDevice();
  const runner = runnerWith(dev.io);
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) {
    const { id } = await runner.start({ object: 300 });
    ids.push(id);
    await waitForJob(runner, id);
  }
  assert.equal(runner.get(ids[0]!), undefined, 'the oldest job is pruned');
  for (const id of ids.slice(1)) assert.ok(runner.get(id), 'the last five are kept');
});

// ---- selection ----

test('selectSweepPoints: object by address and by name, group, alias and explicit points', () => {
  const catalog = watchTestCatalog();
  assert.equal(selectSweepPoints(catalog, { object: 260 }, 5000).points.length, 4);
  assert.equal(selectSweepPoints(catalog, { object: '260' }, 5000).points.length, 4);
  assert.equal(selectSweepPoints(catalog, { object: 'mic mixer' }, 5000).points.length, 4);
  assert.equal(selectSweepPoints(catalog, { object: 260, group: 'Channel 3' }, 5000).points.length, 2);
  assert.equal(selectSweepPoints(catalog, { group: 'Channel 3' }, 5000).points.length, 2);
  const byAlias = selectSweepPoints(catalog, { points: ['mixer.ch3.gain'] }, 5000).points;
  assert.deepEqual(byAlias.map((p) => p.key), [WATCH_KEYS.ch3Gain]);
  assert.equal(selectSweepPoints(catalog, { all: true }, 5000).points.length, 6);
});

test('selectSweepPoints: refusals carry the right codes', () => {
  const catalog = watchTestCatalog();
  const code = (body: unknown, max = 5000): string => {
    try {
      selectSweepPoints(catalog, body, max);
    } catch (err: unknown) {
      if (err instanceof SweepError) return err.code;
      throw err;
    }
    return 'ok';
  };
  assert.equal(code({ object: 999 }), 'unknown_object');
  assert.equal(code({ object: 260, group: 'Nope' }), 'unknown_group');
  assert.equal(code({ points: ['nope'] }), 'unknown_point');
  assert.equal(code({}), 'bad_sweep', 'no selector');
  assert.equal(code({ all: false }), 'bad_sweep', 'all must be true');
  assert.equal(code({ all: true, object: 260 }), 'bad_sweep', 'all is not combined');
  assert.equal(code({ object: 260, points: [WATCH_KEYS.ch3Gain] }), 'bad_sweep', 'points is not combined');
  assert.equal(code({ object: 260, extra: 1 }), 'bad_sweep', 'unknown field');
  assert.equal(code(['all']), 'bad_sweep', 'body must be an object');
  assert.equal(code({ all: true }, 5), 'sweep_too_large', 'cap applies to all selections');
  assert.equal(code({ object: 260 }, 3), 'sweep_too_large');
});

// ---- HTTP and manager (simulator) ----

/** Records every packet the simulator is asked to write, then passes it on. */
function recordSimulator(manager: SoundManager): Sent[] {
  const sw = (manager as unknown as { soundweb: { send: (p: Buffer) => boolean } }).soundweb;
  const original = sw.send.bind(sw);
  const sent: Sent[] = [];
  sw.send = (packet: Buffer) => {
    sent.push(decodeSent(packet));
    return original(packet);
  };
  return sent;
}

const JSON_HEADERS = { 'content-type': 'application/json' };

async function pollJob(app: ReturnType<typeof createServer>['app'], id: string) {
  for (let i = 0; i < 200; i++) {
    const res = await app.inject({ method: 'GET', url: `/api/v1/dsp/sweep/${id}` });
    const job = res.json() as { state: string };
    if (job.state !== 'running') return { status: res.statusCode, job: res.json() as Record<string, unknown> };
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('sweep did not finish');
}

test('sweep HTTP: POST answers 202 with an id, GET reports done, values land in the cache as sweep', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, effectiveCatalog: watchTestCatalog() });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  try {
    const sent = recordSimulator(manager);
    const post = await app.inject({ method: 'POST', url: '/api/v1/dsp/sweep', headers: JSON_HEADERS, payload: JSON.stringify({ object: 260 }) });
    assert.equal(post.statusCode, 202);
    const { id } = post.json() as { id: string };
    const { status, job } = await pollJob(app, id);
    assert.equal(status, 200);
    assert.equal(job.state, 'done');
    assert.deepEqual(job.progress, { done: 4, total: 4 });
    assert.equal(job.confirmed, 3, 'three subscribable points answer, the string label is skipped');
    assert.deepEqual(job.unconfirmed, []);
    assert.deepEqual(job.skipped, { managed: 0, notSubscribable: 1 });

    const entry = manager.getDspCache().getAt(260, 300);
    assert.ok(entry, 'value cached');
    assert.equal(entry.source, 'sweep');

    assert.ok(sent.length > 0);
    for (const s of sent) {
      assert.ok(READ_TYPES.has(s.type), `unexpected message type 0x${s.type.toString(16)}`);
      assert.equal(s.objectAddress, 260, 'only the selected object is touched');
    }
    const subs = sent.filter((s) => s.type === 0x89).length;
    assert.equal(sent.filter((s) => s.type === 0x8a).length, subs, 'every subscribe is unsubscribed');
  } finally {
    await stop();
  }
});

test('sweep HTTP: a point held by a standing subscription is not touched by the sweep', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, effectiveCatalog: watchTestCatalog() });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  try {
    await manager.setWatch({ entries: [{ target: { point: WATCH_KEYS.ch3Gain }, subscribe: true }] });
    const sent = recordSimulator(manager);
    const post = await app.inject({ method: 'POST', url: '/api/v1/dsp/sweep', headers: JSON_HEADERS, payload: JSON.stringify({ object: 260 }) });
    const { id } = post.json() as { id: string };
    const { job } = await pollJob(app, id);
    assert.equal(job.state, 'done');
    assert.deepEqual(job.skipped, { managed: 1, notSubscribable: 1 });
    assert.equal(sent.some((s) => s.paramId === 300), false, 'managed point gets no packet from the sweep');
    assert.equal(manager.getDspCache().getAt(260, 300)?.source, 'subscribe', 'value keeps its subscribe source');
  } finally {
    await stop();
  }
});

test('sweep HTTP: refusals and unknown ids', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, effectiveCatalog: watchTestCatalog(), dspSweepMax: 3 });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  const post = (payload: unknown) => app.inject({ method: 'POST', url: '/api/v1/dsp/sweep', headers: JSON_HEADERS, payload: JSON.stringify(payload) });
  try {
    assert.equal((await post({})).statusCode, 400);
    const unknownObject = await post({ object: 999 });
    assert.equal(unknownObject.statusCode, 404);
    assert.equal((unknownObject.json() as { error: string }).error, 'unknown_object');
    const tooLarge = await post({ object: 260 });
    assert.equal(tooLarge.statusCode, 400);
    assert.equal((tooLarge.json() as { error: string }).error, 'sweep_too_large');
    const missing = await app.inject({ method: 'GET', url: '/api/v1/dsp/sweep/00000000-0000-4000-8000-000000000000' });
    assert.equal(missing.statusCode, 404);
  } finally {
    await stop();
  }
});

test('sweep HTTP: the cap is read from PISOUND_DSP_SWEEP_MAX when no option is given', async () => {
  const saved = process.env.PISOUND_DSP_SWEEP_MAX;
  process.env.PISOUND_DSP_SWEEP_MAX = '2';
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, effectiveCatalog: watchTestCatalog() });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  try {
    const res = await app.inject({ method: 'POST', url: '/api/v1/dsp/sweep', headers: JSON_HEADERS, payload: JSON.stringify({ all: true }) });
    assert.equal(res.statusCode, 400);
    assert.equal((res.json() as { max: number }).max, 2);
  } finally {
    await stop();
    if (saved === undefined) delete process.env.PISOUND_DSP_SWEEP_MAX;
    else process.env.PISOUND_DSP_SWEEP_MAX = saved;
  }
});

test('sweep HTTP: PISOUND_DSP_READ=0 refuses the sweep with 409 read_disabled', async () => {
  const saved = process.env.PISOUND_DSP_READ;
  process.env.PISOUND_DSP_READ = '0';
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, effectiveCatalog: watchTestCatalog() });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  try {
    const res = await app.inject({ method: 'POST', url: '/api/v1/dsp/sweep', headers: JSON_HEADERS, payload: JSON.stringify({ object: 260 }) });
    assert.equal(res.statusCode, 409);
    assert.equal((res.json() as { error: string }).error, 'read_disabled');
  } finally {
    await stop();
    if (saved === undefined) delete process.env.PISOUND_DSP_READ;
    else process.env.PISOUND_DSP_READ = saved;
  }
});
