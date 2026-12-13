import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WatchError,
  WatchStore,
  applyPointPatch,
  assertEditableChange,
  canonicalizeWatch,
  checkBudget,
  loadWatchFile,
  parseWatchConfig,
  parseWatchPatch,
  readSubscriptionBudget,
  resolveWatch,
  saveWatchFile,
  type WatchConfig,
  type WatchEntry,
} from '../src/dsp/discovery/watch.js';
import { WATCH_KEYS, watchTestCatalog } from './watch-catalog.js';

const cfg = (entries: WatchEntry[]): WatchConfig => ({ schemaVersion: 1, entries });

function settingOf(config: WatchConfig, key: string) {
  const catalog = watchTestCatalog();
  const s = resolveWatch(catalog, config).points.find((p) => p.key === key);
  assert.ok(s, `no setting for ${key}`);
  return s;
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof WatchError, `expected WatchError, got ${String(err)}`);
    return err.code;
  }
  assert.fail('expected a WatchError');
}

// ---- Resolution order ----

test('watch resolve: unset points are hidden, not subscribed, not editable; meters default to 500 ms', () => {
  const r = resolveWatch(watchTestCatalog(), cfg([]));
  assert.equal(r.points.length, 6);
  assert.equal(r.subscribed, 0);
  assert.deepEqual(r.warnings, []);
  for (const p of r.points) {
    assert.equal(p.visible, false);
    assert.equal(p.subscribe, false);
    assert.equal(p.editable, false);
  }
  assert.equal(settingOf(cfg([]), WATCH_KEYS.ch3Gain).rateMs, 100);
  assert.equal(settingOf(cfg([]), WATCH_KEYS.meter).rateMs, 500);
});

test('watch resolve: a point entry beats a group entry, which beats an object entry', () => {
  const config = cfg([
    { target: { object: 260 }, visible: true, subscribe: true },
    { target: { group: { object: 260, group: 'Channel 3' } }, visible: false },
    { target: { point: WATCH_KEYS.ch3Gain }, visible: true },
  ]);
  assert.equal(settingOf(config, WATCH_KEYS.ch3Gain).visible, true, 'point wins over group');
  assert.equal(settingOf(config, WATCH_KEYS.ch3Mute).visible, false, 'group wins over object');
  assert.equal(settingOf(config, WATCH_KEYS.ch4Gain).visible, true, 'object applies outside the group');
  // subscribe is set only at object level, so it still reaches the group's points.
  assert.equal(settingOf(config, WATCH_KEYS.ch3Mute).subscribe, true);
});

test('watch resolve: precedence is per field, so one point can override only one setting', () => {
  const config = cfg([
    { target: { group: { object: 260, group: 'Channel 3' } }, visible: true, rateMs: 200, subscribe: true },
    { target: { point: WATCH_KEYS.ch3Gain }, rateMs: 50 },
  ]);
  const gain = settingOf(config, WATCH_KEYS.ch3Gain);
  assert.equal(gain.rateMs, 50);
  assert.equal(gain.visible, true);
  assert.equal(gain.subscribe, true);
  assert.equal(settingOf(config, WATCH_KEYS.ch3Mute).rateMs, 200);
});

test('watch resolve: an explicit false on a point overrides a true on the group', () => {
  const config = cfg([
    { target: { group: { object: 260, group: 'Channel 3' } }, subscribe: true },
    { target: { point: WATCH_KEYS.ch3Gain }, subscribe: false },
  ]);
  assert.equal(settingOf(config, WATCH_KEYS.ch3Gain).subscribe, false);
  assert.equal(settingOf(config, WATCH_KEYS.ch3Mute).subscribe, true);
});

test('watch resolve: an alias, a slug and the raw key all target the same point', () => {
  const byKey = settingOf(cfg([{ target: { point: WATCH_KEYS.ch3Gain }, visible: true }]), WATCH_KEYS.ch3Gain);
  const byAlias = settingOf(cfg([{ target: { point: 'mixer.ch3.gain' }, visible: true }]), WATCH_KEYS.ch3Gain);
  const bySlug = settingOf(cfg([{ target: { point: 'mic-mixer.ch3.gain' }, visible: true }]), WATCH_KEYS.ch3Gain);
  assert.deepEqual(byAlias, byKey);
  assert.deepEqual(bySlug, byKey);
});

test('watch resolve: an unknown target is a warning, not an error, and changes nothing', () => {
  const r = resolveWatch(watchTestCatalog(), cfg([{ target: { point: 'nope.p1' }, visible: true }]));
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0] ?? '', /matches no point/);
  assert.equal(r.points.filter((p) => p.visible).length, 0);
});

// ---- Clamping: subscribe and editable ----

test('watch resolve: subscribable:false points never subscribe, even when an object says so', () => {
  const config = cfg([{ target: { object: 260 }, subscribe: true, visible: true }]);
  const label = settingOf(config, WATCH_KEYS.ch4Label);
  assert.equal(label.visible, true);
  assert.equal(label.subscribe, false);
  assert.equal(settingOf(config, WATCH_KEYS.ch3Gain).subscribe, true);
});

test('watch resolve: editable needs the label layer, a writable kind and an editable entry', () => {
  const config = cfg([
    { target: { object: 260 }, editable: true },
    { target: { object: 300 }, editable: true },
    { target: { object: 400 }, editable: true },
  ]);
  assert.equal(settingOf(config, WATCH_KEYS.ch3Gain).editable, true, 'labelled editable gain');
  assert.equal(settingOf(config, WATCH_KEYS.ch3Mute).editable, true, 'labelled editable mute');
  assert.equal(settingOf(config, WATCH_KEYS.ch4Gain).editable, false, 'unlabelled point is never editable');
  assert.equal(settingOf(config, WATCH_KEYS.ch4Label).editable, false, 'string kind is never editable');
  assert.equal(settingOf(config, WATCH_KEYS.meter).editable, false, 'meter kind is never editable');
  assert.equal(settingOf(config, WATCH_KEYS.raw).editable, false, 'raw kind is never editable');
});

test('watch resolve: editable is not granted by an entry alone when the label layer says no', () => {
  const catalog = watchTestCatalog(null);
  const r = resolveWatch(catalog, cfg([{ target: { point: WATCH_KEYS.ch3Gain }, editable: true }]));
  assert.equal(r.points.find((p) => p.key === WATCH_KEYS.ch3Gain)?.editable, false);
});

// ---- Budget ----

test('watch budget: counts only effective subscribe points', () => {
  const config = cfg([{ target: { object: 260 }, subscribe: true }]);
  // Object 260 has 4 points, but the string point is not subscribable: 3 count.
  assert.equal(resolveWatch(watchTestCatalog(), config).subscribed, 3);
});

test('watch budget: over the limit throws subscription_budget_exceeded with used and max', () => {
  const r = resolveWatch(watchTestCatalog(), cfg([{ target: { object: 260 }, subscribe: true }]));
  assert.equal(codeOf(() => checkBudget(r, 2)), 'subscription_budget_exceeded');
  assert.doesNotThrow(() => checkBudget(r, 3));
  try {
    checkBudget(r, 2);
  } catch (err) {
    assert.deepEqual((err as WatchError).details, { used: 3, max: 2 });
  }
});

test('watch budget: PISOUND_DSP_MAX_SUBS defaults to 800 and rejects nonsense with a warning', () => {
  assert.deepEqual(readSubscriptionBudget({}), { max: 800, warnings: [] });
  assert.deepEqual(readSubscriptionBudget({ PISOUND_DSP_MAX_SUBS: '50' }), { max: 50, warnings: [] });
  const bad = readSubscriptionBudget({ PISOUND_DSP_MAX_SUBS: '-3' });
  assert.equal(bad.max, 800);
  assert.equal(bad.warnings.length, 1);
});

// ---- Validation and canonical targets ----

test('watch parse: accepts every target shape and reports all problems at once', () => {
  const ok = parseWatchConfig({
    entries: [
      { target: { point: 'o260.p300' }, visible: true },
      { target: { object: 260 }, subscribe: true, rateMs: 200 },
      { target: { group: { object: 260, group: 'Channel 3' } }, editable: false },
    ],
  });
  assert.equal(ok.entries.length, 3);

  const err = (() => {
    try {
      parseWatchConfig({
        entries: [
          { target: { point: 'o1.p1', object: 1 }, visible: true },
          { target: { object: 99999999 }, visible: true },
          { target: { point: 'x' }, rateMs: 5 },
          { target: { point: 'y' } },
          { target: { point: 'z' }, color: 'red' },
        ],
        extra: 1,
      });
    } catch (e) {
      return e as WatchError;
    }
    return null;
  })();
  assert.ok(err instanceof WatchError);
  assert.equal(err.code, 'bad_watch');
  for (const fragment of ['exactly one of point', 'object must be', 'rateMs must be', 'sets no field', 'unknown key "color"', 'unknown top-level key "extra"']) {
    assert.match(err.message, new RegExp(fragment.replace(/[()]/g, '\\$&')));
  }
});

test('watch canonicalize: points are stored as raw keys, and two entries for one point are refused', () => {
  const catalog = watchTestCatalog();
  const canon = canonicalizeWatch(catalog, cfg([{ target: { point: 'mixer.ch3.gain' }, visible: true }]));
  assert.deepEqual(canon.entries[0]?.target, { point: WATCH_KEYS.ch3Gain });

  assert.equal(
    codeOf(() =>
      canonicalizeWatch(
        catalog,
        cfg([
          { target: { point: WATCH_KEYS.ch3Gain }, visible: true },
          { target: { point: 'mic-mixer.ch3.gain' }, subscribe: true },
        ]),
      ),
    ),
    'duplicate_target',
  );
  assert.equal(
    codeOf(() => canonicalizeWatch(catalog, cfg([{ target: { point: 'nope' }, visible: true }]))),
    'unknown_target',
  );
  assert.equal(
    codeOf(() => canonicalizeWatch(catalog, cfg([{ target: { object: 12345 }, visible: true }]))),
    'unknown_target',
  );
});

// ---- Role gate ----

test('watch role gate: changing editable needs role admin; visible and subscribe do not', () => {
  const catalog = watchTestCatalog();
  const before = cfg([]);
  const editable = cfg([{ target: { point: WATCH_KEYS.ch3Gain }, editable: true }]);
  const visible = cfg([{ target: { point: WATCH_KEYS.ch3Gain }, visible: true, subscribe: true }]);

  assert.equal(codeOf(() => assertEditableChange(catalog, before, editable, undefined)), 'admin_required');
  assert.equal(codeOf(() => assertEditableChange(catalog, before, editable, 'operator')), 'admin_required');
  assert.equal(codeOf(() => assertEditableChange(catalog, before, editable, 'Admin')), 'admin_required');
  assert.doesNotThrow(() => assertEditableChange(catalog, before, editable, 'admin'));
  assert.doesNotThrow(() => assertEditableChange(catalog, before, visible, undefined));
  // Removing an editable entry is also a change of editable.
  assert.equal(codeOf(() => assertEditableChange(catalog, editable, before, undefined)), 'admin_required');
  // Keeping the same editable value is not a change.
  assert.doesNotThrow(() => assertEditableChange(catalog, editable, editable, undefined));
});

// ---- Patch ----

test('watch patch: parse accepts null to clear and refuses empty or unknown fields', () => {
  assert.deepEqual(parseWatchPatch({ visible: true, rateMs: null }), { visible: true, rateMs: null });
  assert.equal(codeOf(() => parseWatchPatch({})), 'bad_patch');
  assert.equal(codeOf(() => parseWatchPatch({ target: 'x' })), 'bad_patch');
  assert.equal(codeOf(() => parseWatchPatch({ rateMs: 'fast' })), 'bad_patch');
});

test('watch patch: replaces the entry in place, clears fields, and drops an entry left empty', () => {
  const catalog = watchTestCatalog();
  const start = cfg([
    { target: { object: 260 }, visible: true },
    { target: { point: 'mixer.ch3.gain' }, visible: true, rateMs: 50 },
  ]);
  const a = applyPointPatch(catalog, start, WATCH_KEYS.ch3Gain, { subscribe: true });
  assert.deepEqual(a.entries[1], { target: { point: WATCH_KEYS.ch3Gain }, visible: true, rateMs: 50, subscribe: true });
  assert.equal(a.entries.length, 2);

  const b = applyPointPatch(catalog, a, WATCH_KEYS.ch3Gain, { visible: null, rateMs: null, subscribe: null });
  assert.equal(b.entries.length, 1, 'an entry with no fields left is removed');
  assert.deepEqual(b.entries[0]?.target, { object: 260 });

  const c = applyPointPatch(catalog, b, WATCH_KEYS.ch4Gain, { visible: true });
  assert.deepEqual(c.entries[1], { target: { point: WATCH_KEYS.ch4Gain }, visible: true });
});

// ---- Persistence ----

test('watch persistence: a saved config loads back the same, and a missing file is empty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pisound-watch-'));
  try {
    const path = join(dir, 'nested', 'watch.json');
    assert.deepEqual(await loadWatchFile(path), { schemaVersion: 1, entries: [] });

    const config = cfg([
      { target: { point: WATCH_KEYS.ch3Gain }, visible: true, subscribe: true, rateMs: 200 },
      { target: { group: { object: 260, group: 'Channel 3' } }, editable: true },
    ]);
    await saveWatchFile(path, config);
    assert.deepEqual(await loadWatchFile(path), config);

    // Atomic: no temp file is left behind.
    assert.deepEqual(await readdir(join(dir, 'nested')), ['watch.json']);
    assert.equal((await readFile(path, 'utf8')).endsWith('\n'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('watch persistence: an invalid file is refused, never silently emptied', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pisound-watch-'));
  try {
    const path = join(dir, 'watch.json');
    await writeFile(path, '{not json');
    await assert.rejects(loadWatchFile(path), (err: unknown) => err instanceof WatchError && err.code === 'bad_watch');
    await writeFile(path, JSON.stringify({ entries: [{ target: { point: 'a' } }] }));
    await assert.rejects(loadWatchFile(path), (err: unknown) => err instanceof WatchError && /sets no field/.test(err.message));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('watch store: concurrent updates run one after another and both survive', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pisound-watch-'));
  try {
    const path = join(dir, 'watch.json');
    const store = new WatchStore(path);
    const add = (key: string) => (c: WatchConfig) => ({
      schemaVersion: 1,
      entries: [...c.entries, { target: { point: key }, visible: true }],
    });
    await Promise.all([
      store.update(add(WATCH_KEYS.ch3Gain)),
      store.update(add(WATCH_KEYS.ch3Mute)),
    ]);
    const onDisk = await loadWatchFile(path);
    assert.equal(onDisk.entries.length, 2);
    assert.equal(new WatchStore(path).persistent, true);
    assert.equal(new WatchStore(undefined).persistent, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('watch store: a refused update leaves the saved config untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pisound-watch-'));
  try {
    const path = join(dir, 'watch.json');
    const store = new WatchStore(path);
    await store.update(() => cfg([{ target: { point: WATCH_KEYS.ch3Gain }, visible: true }]));
    await assert.rejects(
      store.update(() => {
        throw new WatchError('subscription_budget_exceeded', 'over');
      }),
    );
    assert.equal((await loadWatchFile(path)).entries.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
