/**
 * CLI tests for `pisound dsp catalog | read | dump | watch`. The CLI runs as a child process against
 * a fake local pisound: plain HTTP for the catalog, values and sweep routes, and a text/event-stream
 * route that the test feeds by hand. Synthetic catalog only; nothing here touches a DSP.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCatalogTree, buildValuesFromCatalog } from '../src/dsp/discovery/catalog-view.js';
import { resolveWatch, emptyWatchConfig } from '../src/dsp/discovery/watch.js';
import { DspValueCache, dbToGainRaw } from '../src/dsp/values.js';
import { SseParser, ANSI, type ValueItem } from '../src/dsp/cli-format.js';
import { watchTestCatalog } from './watch-catalog.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = resolve(ROOT, 'src', 'cli.ts');
const AT = '2026-12-13T10:00:00.000Z';

interface Fake {
  url: string;
  sweepBodies: unknown[];
  eventStreams: number;
  /** Meter leases created (POST) and released (DELETE) through the lease route. */
  leasesCreated: number;
  leasesReleased: number;
  send(event: string, data: unknown): void;
  close(): Promise<void>;
}

/** Fixture values: gain -6 dB read by sweep, mic 3 mute stale, meter at -4 dB. */
function fixtureValues(): ValueItem[] {
  const catalog = watchTestCatalog();
  const cache = new DspValueCache();
  cache.setRaw(260, 300, dbToGainRaw(-6), AT, 'sweep');
  cache.setRaw(260, 301, 0, AT, 'subscribe');
  cache.setStale(260, 301, true);
  cache.setRaw(300, 1, -40000, AT, 'subscribe');
  return buildValuesFromCatalog(catalog, cache, AT).values;
}

async function startFake(): Promise<Fake> {
  const catalog = watchTestCatalog();
  const sweepBodies: unknown[] = [];
  const streams: ServerResponse[] = [];
  const fake: Fake = {
    url: '',
    sweepBodies,
    eventStreams: 0,
    leasesCreated: 0,
    leasesReleased: 0,
    send(event, data) {
      for (const res of streams) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    close: async () => {},
  };

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readBody = (req: IncomingMessage) =>
    new Promise<string>((resolveBody) => {
      let text = '';
      req.on('data', (c: Buffer) => (text += c.toString('utf8')));
      req.on('end', () => resolveBody(text));
    });

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    if (req.method === 'GET' && url.pathname === '/api/v1/dsp/catalog') {
      const q = url.searchParams.get('q') ?? undefined;
      return json(res, 200, buildCatalogTree(catalog, resolveWatch(catalog, emptyWatchConfig()), { q }));
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/dsp/values') {
      return json(res, 200, { values: fixtureValues(), at: AT });
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/dsp/sweep') {
      sweepBodies.push(JSON.parse((await readBody(req)) || '{}'));
      return json(res, 202, { id: 'job-1' });
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/dsp/sweep/job-1') {
      return json(res, 200, {
        id: 'job-1',
        state: 'done',
        progress: { done: 1, total: 1 },
        confirmed: 1,
        unconfirmed: ['o260.p301'],
        skipped: { managed: 0, notSubscribable: 0 },
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/dsp/meters/lease') {
      fake.leasesCreated += 1;
      return json(res, 201, { leaseId: `lease-${fake.leasesCreated}`, expiresAt: AT, ttlMs: 30000 });
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/dsp/meters/lease') {
      return json(res, 200, {
        active: fake.leasesCreated - fake.leasesReleased,
        max: 8,
        defaultTtlMs: 30000,
        minTtlMs: 5000,
        maxTtlMs: 120000,
        soonestExpiresAt: fake.leasesCreated > fake.leasesReleased ? AT : null,
      });
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/v1/dsp/meters/lease/')) {
      fake.leasesReleased += 1;
      return json(res, 200, { released: url.pathname.split('/').pop() });
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/events') {
      fake.eventStreams += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('event: snapshot\ndata: {}\n\n');
      streams.push(res);
      req.on('close', () => streams.splice(streams.indexOf(res), 1));
      return;
    }
    json(res, 404, { error: 'not_found' });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  fake.url = `http://127.0.0.1:${port}`;
  fake.close = async () => {
    for (const res of streams) res.destroy();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return fake;
}

interface Run {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  exit: Promise<number | null>;
}

function runCli(fake: Fake, args: string[]): Run {
  const child = spawn(process.execPath, ['--import', 'tsx', CLI, ...args], {
    cwd: ROOT,
    env: { ...process.env, PISOUND_API_URL: fake.url, NO_COLOR: '1' },
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
  child.stderr.on('data', (c: Buffer) => (err += c.toString('utf8')));
  const exit = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
  return { child, stdout: () => out, stderr: () => err, exit };
}

async function waitFor(what: () => boolean, label: string, timeoutMs = 10000): Promise<void> {
  const started = Date.now();
  while (!what()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('dsp catalog: prints the tree and filters by search words', async () => {
  const fake = await startFake();
  try {
    const run = runCli(fake, ['dsp', 'catalog', 'ch4']);
    assert.equal(await run.exit, 0, run.stderr());
    const out = run.stdout();
    assert.match(out, /DSP CATALOG \(2 points, generated\)/);
    assert.match(out, /Mic Mixer/);
    assert.match(out, /o260\.p310/);
    assert.doesNotMatch(out, /o260\.p300/);
  } finally {
    await fake.close();
  }
});

test('dsp catalog: an unknown flag prints usage and exits 1', async () => {
  const fake = await startFake();
  try {
    const run = runCli(fake, ['dsp', 'catalog', '--json']);
    assert.equal(await run.exit, 1);
    assert.match(run.stderr(), /Usage: pisound dsp catalog/);
  } finally {
    await fake.close();
  }
});

test('dsp read <point>: sweeps just that point, then prints its value and unit', async () => {
  const fake = await startFake();
  try {
    const run = runCli(fake, ['dsp', 'read', 'mixer.ch3.gain']);
    assert.equal(await run.exit, 0, run.stderr());
    assert.deepEqual(fake.sweepBodies, [{ points: ['o260.p300'] }], 'alias resolves to the raw key of the point');
    const line = run.stdout().split('\n').find((l) => l.includes('o260.p300'));
    assert.ok(line, 'the point is printed');
    assert.match(line!, /Channel 3 gain/);
    assert.match(line!, /-6\.00$/);
    assert.match(run.stdout(), /Confirmed 1 of 1/);
  } finally {
    await fake.close();
  }
});

test('dsp read <object>: an object name sweeps the object and prints every point with its stale flag', async () => {
  const fake = await startFake();
  try {
    const run = runCli(fake, ['dsp', 'read', 'Mic Mixer']);
    assert.equal(await run.exit, 0, run.stderr());
    assert.deepEqual(fake.sweepBodies, [{ object: 260 }]);
    const lines = run.stdout().split('\n');
    const mute = lines.find((l) => l.includes('o260.p301'));
    assert.ok(mute?.trimEnd().endsWith('stale'), 'a stale value is flagged');
    assert.ok(lines.some((l) => l.includes('o260.p310')), 'every point of the object is listed');
    assert.doesNotMatch(run.stdout(), /o300\.p1/, 'other objects are not listed');
    assert.match(run.stdout(), /No answer: 1/);
  } finally {
    await fake.close();
  }
});

test('dsp read: an unknown id exits 1 with a hint', async () => {
  const fake = await startFake();
  try {
    const run = runCli(fake, ['dsp', 'read', 'nothing-here']);
    assert.equal(await run.exit, 1);
    assert.match(run.stderr(), /No DSP point or object "nothing-here"/);
    assert.deepEqual(fake.sweepBodies, [], 'nothing is swept');
  } finally {
    await fake.close();
  }
});

test('dsp dump --json: sweeps the whole catalog and prints the values as the API gives them', async () => {
  const fake = await startFake();
  try {
    const run = runCli(fake, ['dsp', 'dump', '--json']);
    assert.equal(await run.exit, 0, run.stderr());
    assert.deepEqual(fake.sweepBodies, [{ all: true }]);
    const body = JSON.parse(run.stdout()) as { values: ValueItem[]; at: string };
    assert.equal(body.at, AT);
    assert.deepEqual(
      body.values.map((v) => v.key),
      ['o260.p300', 'o260.p301', 'o300.p1'],
    );
  } finally {
    await fake.close();
  }
});

test('dsp dump: table lists every catalog point, unread ones with a dash', async () => {
  const fake = await startFake();
  try {
    const run = runCli(fake, ['dsp', 'dump']);
    assert.equal(await run.exit, 0, run.stderr());
    const out = run.stdout();
    assert.match(out, /Mic Mixer \(object 260\)/);
    for (const key of ['o260.p300', 'o260.p310', 'o300.p1', 'o400.p2']) assert.match(out, new RegExp(key.replace('.', '\\.')));
    const unread = out.split('\n').find((l) => l.includes('o260.p310'));
    assert.ok(unread?.trimEnd().endsWith(' -'), 'an unread point shows a dash');
  } finally {
    await fake.close();
  }
});

test('dsp watch: redraws in place from the event stream and exits cleanly on Ctrl-C', async () => {
  const fake = await startFake();
  const run = runCli(fake, ['dsp', 'watch', 'gain']);
  try {
    await waitFor(() => run.stdout().includes('-6.00'), 'the initial value');
    assert.equal(fake.eventStreams, 1, 'the watch is an SSE client');

    fake.send('dsp_value', {
      pointId: 'mic-mixer.ch3.gain',
      key: 'o260.p300',
      raw: dbToGainRaw(-9),
      value: -9,
      at: '2026-12-13T10:00:05.000Z',
      lastSeenAt: '2026-12-13T10:00:05.000Z',
      stale: false,
      source: 'subscribe',
    });
    await waitFor(() => run.stdout().includes('-9.00'), 'the live update');
    assert.ok(run.stdout().includes(ANSI.home), 'the table is redrawn with a cursor home');

    run.child.kill('SIGINT');
    assert.equal(await run.exit, 0, 'Ctrl-C exits 0');
    assert.ok(run.stdout().includes(ANSI.showCursor), 'the cursor is shown again');
    assert.doesNotMatch(run.stdout(), /mute|Card level/i, 'points outside the filter are not shown');
  } finally {
    if (run.child.exitCode === null) run.child.kill('SIGKILL');
    await fake.close();
  }
});

test('dsp watch --meters: meter points appear only with --meters', async () => {
  const fake = await startFake();
  const plain = runCli(fake, ['dsp', 'watch']);
  try {
    await waitFor(() => plain.stdout().includes('-6.00'), 'the first table');
    assert.doesNotMatch(plain.stdout(), /Card level/, 'meters are hidden by default');
    plain.child.kill('SIGINT');
    await plain.exit;
  } finally {
    if (plain.child.exitCode === null) plain.child.kill('SIGKILL');
  }

  assert.equal(fake.leasesCreated, 0, 'a watch without --meters takes no meter lease');

  const meters = runCli(fake, ['dsp', 'watch', '--meters']);
  try {
    await waitFor(() => meters.stdout().includes('Card level'), 'the meter row');
    assert.match(meters.stdout(), /-4\.00/);
    assert.equal(fake.leasesCreated, 1, '--meters takes one meter lease');
    meters.child.kill('SIGINT');
    assert.equal(await meters.exit, 0);
    assert.equal(fake.leasesReleased, 1, 'Ctrl-C releases the lease before exiting');
  } finally {
    if (meters.child.exitCode === null) meters.child.kill('SIGKILL');
    await fake.close();
  }
});

test('dsp meters: holds a lease until Ctrl-C; status reads the leases without taking one', async () => {
  const fake = await startFake();
  const hold = runCli(fake, ['dsp', 'meters']);
  try {
    await waitFor(() => hold.stdout().includes('Meter lease held'), 'the lease');
    assert.equal(fake.leasesCreated, 1);
    hold.child.kill('SIGINT');
    assert.equal(await hold.exit, 0);
    assert.equal(fake.leasesReleased, 1, 'Ctrl-C releases the lease');
  } finally {
    if (hold.child.exitCode === null) hold.child.kill('SIGKILL');
  }

  const status = runCli(fake, ['dsp', 'meters', 'status']);
  assert.equal(await status.exit, 0);
  assert.match(status.stdout(), /Meter leases: 0 of 8 live/);
  assert.equal(fake.leasesCreated, 1, 'status takes no lease');
  await fake.close();
});

test('SseParser: messages split across chunks, CRLF and comments', () => {
  const parser = new SseParser();
  assert.deepEqual(parser.feed('event: dsp_value\ndata: {"a"'), []);
  assert.deepEqual(parser.feed(':1}\n\n: keep-alive\n\n'), [{ event: 'dsp_value', data: '{"a":1}' }]);
  assert.deepEqual(parser.feed('data: x\r\n\r\n'), [{ event: 'message', data: 'x' }]);
});
