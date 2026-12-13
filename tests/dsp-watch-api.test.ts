import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/server.js';
import { SoundManager } from '../src/manager.js';
import { WATCH_KEYS, watchTestCatalog } from './watch-catalog.js';

async function withServer(
  opts: { path?: string; maxSubs?: number } | undefined,
  fn: (ctx: { app: ReturnType<typeof createServer>['app']; path: string | undefined; manager: SoundManager }) => Promise<void>,
): Promise<void> {
  const manager = new SoundManager({
    mode: 'simulation',
    enableAutoPiLoop: false,
    effectiveCatalog: watchTestCatalog(),
    dspWatchPath: opts?.path,
    dspMaxSubs: opts?.maxSubs ?? 800,
  });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  try {
    await fn({ app, path: opts?.path, manager });
  } finally {
    await stop();
  }
}

async function tempWatchPath(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'pisound-watch-api-'));
  return { dir, path: join(dir, 'watch.json') };
}

const PUT = (payload: unknown, role?: string) => ({
  method: 'PUT' as const,
  url: '/api/v1/dsp/watch',
  headers: { 'content-type': 'application/json', ...(role ? { 'x-pisound-role': role } : {}) },
  payload: JSON.stringify(payload),
});

const PATCH = (pointId: string, payload: unknown, role?: string) => ({
  method: 'PATCH' as const,
  url: `/api/v1/dsp/watch/${encodeURIComponent(pointId)}`,
  headers: { 'content-type': 'application/json', ...(role ? { 'x-pisound-role': role } : {}) },
  payload: JSON.stringify(payload),
});

test('watch route: GET returns the view shape with an empty config', async () => {
  await withServer(undefined, async ({ app }) => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/dsp/watch' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['budget', 'catalog', 'entries', 'persistent', 'points', 'schemaVersion', 'warnings']);
    assert.deepEqual(body.entries, []);
    assert.deepEqual(body.budget, { max: 800, used: 0 });
    assert.equal(body.persistent, false);
    assert.equal(body.catalog, 'generated');
    assert.deepEqual(body.points, []);
  });
});

test('watch route: PUT validates, saves, and GET shows the resolved points', async () => {
  const { dir, path } = await tempWatchPath();
  try {
    await withServer({ path }, async ({ app }) => {
      const res = await app.inject(
        PUT({ entries: [{ target: { object: 260 }, visible: true }, { target: { point: 'mixer.ch3.gain' }, subscribe: true, rateMs: 200 }] }),
      );
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json() as { persistent: boolean; budget: { used: number }; points: Array<{ key: string; visible: boolean; subscribe: boolean; rateMs: number }>; entries: Array<{ target: unknown }> };
      assert.equal(body.persistent, true);
      assert.equal(body.budget.used, 1);
      assert.deepEqual(body.entries[1]?.target, { point: WATCH_KEYS.ch3Gain }, 'stored as the raw key');
      const gain = body.points.find((p) => p.key === WATCH_KEYS.ch3Gain);
      assert.deepEqual([gain?.visible, gain?.subscribe, gain?.rateMs], [true, true, 200]);

      const saved = JSON.parse(await readFile(path, 'utf8')) as { schemaVersion: number; entries: unknown[] };
      assert.equal(saved.schemaVersion, 1);
      assert.equal(saved.entries.length, 2);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('watch route: PUT with bad shape is 400 bad_watch and saves nothing', async () => {
  const { dir, path } = await tempWatchPath();
  try {
    await withServer({ path }, async ({ app }) => {
      const res = await app.inject(PUT({ entries: [{ target: { point: 'x' }, rateMs: 1 }] }));
      assert.equal(res.statusCode, 400);
      assert.equal((res.json() as { error: string }).error, 'bad_watch');
      const none = await app.inject({ method: 'GET', url: '/api/v1/dsp/watch' });
      assert.deepEqual((none.json() as { entries: unknown[] }).entries, []);
      await assert.rejects(readFile(path, 'utf8'));
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('watch route: PUT with an unknown target is 400 unknown_target; two entries for one point is duplicate_target', async () => {
  await withServer(undefined, async ({ app }) => {
    const unknown = await app.inject(PUT({ entries: [{ target: { point: 'nope' }, visible: true }] }));
    assert.equal(unknown.statusCode, 400);
    assert.equal((unknown.json() as { error: string }).error, 'unknown_target');

    const dup = await app.inject(
      PUT({ entries: [{ target: { point: WATCH_KEYS.ch3Gain }, visible: true }, { target: { point: 'mixer.ch3.gain' }, visible: false }] }),
    );
    assert.equal(dup.statusCode, 400);
    assert.equal((dup.json() as { error: string }).error, 'duplicate_target');
  });
});

test('watch route: changing editable needs x-pisound-role admin (default deny 403 admin_required)', async () => {
  const { dir, path } = await tempWatchPath();
  try {
    await withServer({ path }, async ({ app }) => {
      const payload = { entries: [{ target: { point: WATCH_KEYS.ch3Gain }, editable: true }] };

      const none = await app.inject(PUT(payload));
      assert.equal(none.statusCode, 403);
      assert.equal((none.json() as { error: string }).error, 'admin_required');

      const operator = await app.inject(PUT(payload, 'operator'));
      assert.equal(operator.statusCode, 403);

      const admin = await app.inject(PUT(payload, 'admin'));
      assert.equal(admin.statusCode, 200, admin.body);
      const view = admin.json() as { points: Array<{ key: string; editable: boolean }> };
      assert.equal(view.points.find((p) => p.key === WATCH_KEYS.ch3Gain)?.editable, true);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('watch route: visible and subscribe changes need no role', async () => {
  await withServer(undefined, async ({ app }) => {
    const res = await app.inject(PUT({ entries: [{ target: { object: 260 }, visible: true, subscribe: true }] }));
    assert.equal(res.statusCode, 200);
    const patch = await app.inject(PATCH(WATCH_KEYS.ch4Gain, { visible: false }));
    assert.equal(patch.statusCode, 200);
  });
});

test('watch route: PUT over the budget is 409 subscription_budget_exceeded and saves nothing', async () => {
  const { dir, path } = await tempWatchPath();
  try {
    await withServer({ path, maxSubs: 2 }, async ({ app }) => {
      const res = await app.inject(PUT({ entries: [{ target: { object: 260 }, subscribe: true }] }));
      assert.equal(res.statusCode, 409);
      const body = res.json() as { error: string; used: number; max: number };
      assert.equal(body.error, 'subscription_budget_exceeded');
      assert.equal(body.used, 3);
      assert.equal(body.max, 2);
      await assert.rejects(readFile(path, 'utf8'));
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('watch route: PATCH takes a url-encoded point id (raw key, slug or alias) and returns the effective setting', async () => {
  await withServer(undefined, async ({ app }) => {
    const byAlias = await app.inject(PATCH('mixer.ch3.gain', { visible: true, subscribe: true, rateMs: 150 }));
    assert.equal(byAlias.statusCode, 200, byAlias.body);
    const body = byAlias.json() as {
      target: { point: string };
      entry: { target: unknown; rateMs: number } | null;
      effective: { key: string; visible: boolean; subscribe: boolean; rateMs: number; editable: boolean };
      budget: { max: number; used: number };
    };
    assert.deepEqual(body.target, { point: WATCH_KEYS.ch3Gain });
    assert.deepEqual(body.entry?.target, { point: WATCH_KEYS.ch3Gain });
    assert.deepEqual([body.effective.visible, body.effective.subscribe, body.effective.rateMs], [true, true, 150]);
    assert.deepEqual(body.budget, { max: 800, used: 1 });

    const bySlug = await app.inject(PATCH('mic-mixer.ch3.gain', { rateMs: 75 }));
    assert.equal(bySlug.statusCode, 200);
    assert.equal((bySlug.json() as { effective: { rateMs: number } }).effective.rateMs, 75);
    assert.equal((bySlug.json() as { effective: { visible: boolean } }).effective.visible, true, 'untouched fields stay');

    const cleared = await app.inject(PATCH(WATCH_KEYS.ch3Gain, { visible: null, subscribe: null, rateMs: null }));
    assert.equal(cleared.statusCode, 200);
    assert.equal((cleared.json() as { entry: unknown }).entry, null);
    assert.equal((cleared.json() as { budget: { used: number } }).budget.used, 0);
  });
});

test('watch route: PATCH errors: unknown point 404, bad body 400, editable without admin 403, over budget 409', async () => {
  await withServer({ maxSubs: 1 }, async ({ app }) => {
    const unknown = await app.inject(PATCH('nope.p9', { visible: true }));
    assert.equal(unknown.statusCode, 404);
    assert.equal((unknown.json() as { error: string }).error, 'unknown_point');

    const bad = await app.inject(PATCH(WATCH_KEYS.ch3Gain, { subscribe: 'yes' }));
    assert.equal(bad.statusCode, 400);
    assert.equal((bad.json() as { error: string }).error, 'bad_patch');

    const empty = await app.inject(PATCH(WATCH_KEYS.ch3Gain, {}));
    assert.equal(empty.statusCode, 400);

    const edit = await app.inject(PATCH(WATCH_KEYS.ch3Gain, { editable: true }));
    assert.equal(edit.statusCode, 403);
    assert.equal((edit.json() as { error: string }).error, 'admin_required');

    const over = await app.inject(PATCH(WATCH_KEYS.ch3Gain, { subscribe: true }));
    assert.equal(over.statusCode, 200);
    const second = await app.inject(PATCH(WATCH_KEYS.ch3Mute, { subscribe: true }));
    assert.equal(second.statusCode, 409);
    assert.equal((second.json() as { error: string }).error, 'subscription_budget_exceeded');
  });
});

test('watch route: the saved config survives a restart (a new manager on the same file)', async () => {
  const { dir, path } = await tempWatchPath();
  try {
    await withServer({ path }, async ({ app }) => {
      const res = await app.inject(PATCH(WATCH_KEYS.ch3Gain, { visible: true, subscribe: true }));
      assert.equal(res.statusCode, 200);
    });
    await withServer({ path }, async ({ app }) => {
      const res = await app.inject({ method: 'GET', url: '/api/v1/dsp/watch' });
      const body = res.json() as { entries: unknown[]; budget: { used: number } };
      assert.equal(body.entries.length, 1);
      assert.equal(body.budget.used, 1);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('watch route: CORS preflight allows PATCH and the x-pisound-role header', async () => {
  await withServer(undefined, async ({ app }) => {
    const res = await app.inject({ method: 'OPTIONS', url: '/api/v1/dsp/watch/x' });
    assert.match(String(res.headers['access-control-allow-methods']), /PATCH/);
    assert.match(String(res.headers['access-control-allow-headers']), /X-Pisound-Role/);
  });
});
