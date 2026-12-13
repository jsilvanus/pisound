import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';
import { SoundManager } from '../src/manager.js';
import { SoundwebSimulator } from '../src/soundweb/simulator.js';
import { MSG_SET, VD_AUDIO } from '../src/protocol/london-di.js';
import { buildEffectiveCatalog, type BasePoint } from '../src/dsp/discovery/labels.js';
import { buildValueItem, buildCatalogTree, decodeCatalogValue, matchesSearch, findCatalogPoint } from '../src/dsp/discovery/catalog-view.js';
import { resolveWatch, emptyWatchConfig } from '../src/dsp/discovery/watch.js';
import { DspValueCache, dbToGainRaw, rawKeyOf } from '../src/dsp/values.js';
import { WATCH_KEYS, watchTestCatalog } from './watch-catalog.js';

const AT = '2026-12-13T10:00:00.000Z';

function withManager<T>(fn: (manager: SoundManager) => Promise<T>): Promise<T> {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, effectiveCatalog: watchTestCatalog() });
  return fn(manager).finally(() => manager.close());
}

function get(app: ReturnType<typeof createServer>['app'], url: string) {
  return app.inject({ method: 'GET', url });
}

test('catalog tree: objects, then groups, then points, with the per-point fields', async () => {
  await withManager(async (manager) => {
    const { app, stop } = createServer({ manager, enableTelemetry: false });
    try {
      const res = await get(app, '/api/v1/dsp/catalog');
      assert.equal(res.statusCode, 200);
      const tree = res.json();
      assert.equal(tree.source, 'generated');
      assert.equal(tree.count, 6);
      assert.deepEqual(
        tree.objects.map((o: { address: number }) => o.address),
        [260, 300, 400],
      );
      const mixer = tree.objects[0];
      assert.equal(mixer.name, 'Mic Mixer');
      assert.deepEqual(
        mixer.groups.map((g: { name: string }) => g.name),
        ['Channel 3', 'Channel 4'],
      );
      const gain = mixer.groups[0].points[0];
      assert.equal(gain.key, 'o260.p300');
      assert.equal(gain.id, 'mic-mixer.ch3.gain');
      assert.equal(gain.label, 'Channel 3 gain');
      assert.deepEqual(gain.aliases, ['mixer.ch3.gain']);
      assert.equal(gain.kind, 'gain');
      assert.equal(gain.zone, 'pa');
      for (const field of ['unit', 'editable', 'subscribable', 'visible', 'subscribe', 'min', 'max', 'designValue']) {
        assert.ok(field in gain, `point carries ${field}`);
      }
    } finally {
      await stop();
    }
  });
});

test('catalog search: terms match label, slug, name or alias, case-insensitive, all terms must match', async () => {
  await withManager(async (manager) => {
    const { app, stop } = createServer({ manager, enableTelemetry: false });
    try {
      const keysOf = (tree: { objects: { groups: { points: { key: string }[] }[] }[] }) =>
        tree.objects.flatMap((o) => o.groups.flatMap((g) => g.points.map((p) => p.key)));
      const search = async (q: string) => keysOf((await get(app, `/api/v1/dsp/catalog?q=${encodeURIComponent(q)}`)).json());

      assert.deepEqual(await search('GAIN'), ['o260.p300', 'o260.p310'], 'name, case-insensitive');
      assert.deepEqual(await search('ch4 gain'), ['o260.p310'], 'every term must match');
      assert.deepEqual(await search('Channel 3 gain'), ['o260.p300'], 'label, not only the slug');
      assert.deepEqual(await search('mixer.ch3.gain'), ['o260.p300'], 'alias matches');
      assert.deepEqual(await search('card level'), ['o300.p1'], 'label of an object without groups');
      assert.deepEqual(await search('nothing-like-this'), []);
      const none = (await get(app, '/api/v1/dsp/catalog?q=nothing-like-this')).json();
      assert.equal(none.count, 0);
      assert.deepEqual(none.objects, []);
    } finally {
      await stop();
    }
  });
});

test('catalog search: channelName (dock-derived) is searchable', () => {
  const base: BasePoint[] = [
    {
      key: 'o500.p10',
      slug: 'speech.ch4.gain',
      objectAddress: 500,
      objectName: 'Speech Mixer',
      paramId: 10,
      group: 'Channel 4',
      channelName: 'Lectern wireless',
      name: 'Gain',
      defaultLabel: 'Speech Mixer Lectern wireless Gain',
      kind: 'gain',
      unit: 'dB',
      min: null,
      max: null,
      designValue: null,
      subscribable: true,
      verified: true,
    },
  ];
  const catalog = buildEffectiveCatalog('generated', base, null);
  const point = catalog.find('o500.p10')!;
  assert.equal(point.channelName, 'Lectern wireless');
  assert.equal(matchesSearch(point, 'lectern'), true);
  assert.equal(matchesSearch(point, 'podium'), false);
  const tree = buildCatalogTree(catalog, resolveWatch(catalog, emptyWatchConfig()), { q: 'lectern' });
  assert.equal(tree.objects[0]!.groups[0]!.channelName, 'Lectern wireless');
});

test('catalog tree: visible=1 keeps only watch-visible points; object keeps one object', async () => {
  await withManager(async (manager) => {
    const { app, stop } = createServer({ manager, enableTelemetry: false });
    try {
      assert.equal((await get(app, '/api/v1/dsp/catalog?visible=1')).json().count, 0, 'nothing is visible before watch config');

      const patched = await app.inject({
        method: 'PATCH',
        url: `/api/v1/dsp/watch/${encodeURIComponent(WATCH_KEYS.ch3Gain)}`,
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ visible: true }),
      });
      assert.equal(patched.statusCode, 200);

      const visible = (await get(app, '/api/v1/dsp/catalog?visible=1')).json();
      assert.equal(visible.count, 1);
      assert.equal(visible.objects[0].groups[0].points[0].key, 'o260.p300');
      assert.equal(visible.objects[0].groups[0].points[0].visible, true);

      const object = (await get(app, '/api/v1/dsp/catalog?object=300')).json();
      assert.equal(object.count, 1);
      assert.equal(object.objects[0].address, 300);
      assert.equal(object.query.object, 300);

      assert.equal((await get(app, '/api/v1/dsp/catalog?visible=yes')).statusCode, 400);
      assert.equal((await get(app, '/api/v1/dsp/catalog?object=abc')).json().error, 'bad_object_address');
      assert.equal((await get(app, '/api/v1/dsp/catalog?object=16777216')).statusCode, 400);
    } finally {
      await stop();
    }
  });
});

test('catalog point: raw key, slug and alias resolve to the same point; unknown is 404', async () => {
  await withManager(async (manager) => {
    const { app, stop } = createServer({ manager, enableTelemetry: false });
    try {
      const byKey = (await get(app, '/api/v1/dsp/catalog/o260.p300')).json();
      const bySlug = (await get(app, '/api/v1/dsp/catalog/mic-mixer.ch3.gain')).json();
      const byAlias = (await get(app, '/api/v1/dsp/catalog/mixer.ch3.gain')).json();
      assert.equal(byKey.key, 'o260.p300');
      assert.deepEqual(bySlug, byKey);
      assert.deepEqual(byAlias, byKey);

      const missing = await get(app, '/api/v1/dsp/catalog/o999.p1');
      assert.equal(missing.statusCode, 404);
      assert.equal(missing.json().error, 'unknown_point');
    } finally {
      await stop();
    }
  });
});

test('values: every catalog point with a value, with raw key, lastSeenAt, stale and source', async () => {
  await withManager(async (manager) => {
    const cache = manager.getDspCache();
    cache.setRaw(260, 300, dbToGainRaw(-6), AT, 'sweep');
    cache.setRaw(260, 301, 1, AT, 'subscribe');
    cache.setStale(260, 301, true);
    const { app, stop } = createServer({ manager, enableTelemetry: false });
    try {
      const body = (await get(app, '/api/v1/dsp/values')).json();
      assert.equal(typeof body.at, 'string');
      assert.equal(body.values.length, 2);
      const gain = body.values.find((v: { key: string }) => v.key === 'o260.p300');
      assert.equal(gain.pointId, 'mic-mixer.ch3.gain');
      assert.equal(gain.value, -6);
      assert.equal(gain.raw, dbToGainRaw(-6));
      assert.equal(gain.source, 'sweep');
      assert.equal(gain.stale, false);
      assert.equal(gain.lastSeenAt, AT);
      const mute = body.values.find((v: { key: string }) => v.key === 'o260.p301');
      assert.equal(mute.value, true);
      assert.equal(mute.source, 'subscribe');
      assert.equal(mute.stale, true);
    } finally {
      await stop();
    }
  });
});

test('value item: a stale entry keeps its source, and enum points decode to their label', () => {
  const cache = new DspValueCache();
  cache.setRaw(260, 300, dbToGainRaw(0), AT, 'sweep');
  cache.setStale(260, 300, true);
  const catalog = watchTestCatalog();
  const point = catalog.find(WATCH_KEYS.ch3Gain)!;
  const item = buildValueItem(point, cache.getAt(260, 300))!;
  assert.equal(item.key, rawKeyOf(260, 300));
  assert.equal(item.stale, true);
  assert.equal(item.source, 'sweep');
  assert.equal(buildValueItem(point, undefined), undefined);

  const enumBase: BasePoint = {
    key: 'o600.p5',
    slug: 'router.mode',
    objectAddress: 600,
    objectName: 'Router',
    paramId: 5,
    group: '',
    name: 'Mode',
    defaultLabel: 'Router Mode',
    kind: 'enum',
    unit: null,
    min: 0,
    max: 2,
    designValue: null,
    valueStrings: ['Off', 'Local', 'Remote'],
    subscribable: true,
    verified: false,
  };
  const enumPoint = buildEffectiveCatalog('generated', [enumBase], null).find('o600.p5')!;
  assert.equal(decodeCatalogValue(enumPoint, 2), 'Remote');
  assert.equal(decodeCatalogValue(enumPoint, undefined), null);
});

test('dsp_value event carries the raw key of the catalog point', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, effectiveCatalog: watchTestCatalog() });
  try {
    const events: { key: string; pointId: string; stale: boolean; source: string }[] = [];
    manager.on('dsp_value', (item: (typeof events)[number]) => events.push(item));
    await manager.getEffectiveCatalog();

    // Feed one SET message as the simulator would deliver it (a private socket stands in for the DSP).
    const sim = (manager as unknown as { soundweb: SoundwebSimulator }).soundweb;
    const body = Buffer.alloc(13);
    body[0] = MSG_SET;
    body.writeUInt16BE(1, 1);
    body[3] = VD_AUDIO;
    body.writeUIntBE(260, 4, 3);
    body.writeUInt16BE(300, 7);
    body.writeInt32BE(dbToGainRaw(-3), 9);
    sim.emit('message', body);

    assert.equal(events.length, 1);
    assert.equal(events[0]!.key, 'o260.p300');
    assert.equal(events[0]!.pointId, 'mic-mixer.ch3.gain');
    assert.equal(events[0]!.source, 'subscribe');
    assert.equal(events[0]!.stale, false);

    // A value for an address outside the catalog is not announced.
    const other = Buffer.from(body);
    other.writeUIntBE(999, 4, 3);
    sim.emit('message', other);
    assert.equal(events.length, 1);
  } finally {
    manager.close();
  }
});

test('catalog tree: unknown point lookups and empty searches never throw', () => {
  const catalog = watchTestCatalog();
  const resolution = resolveWatch(catalog, emptyWatchConfig());
  assert.equal(findCatalogPoint(catalog, resolution, 'nope'), undefined);
  const tree = buildCatalogTree(catalog, resolution, { q: '   ' });
  assert.equal(tree.query.q, null);
  assert.equal(tree.count, 6);
});

test('catalog tree: an object without a name (built-in catalog) is shown by its address', () => {
  const base: BasePoint[] = [
    {
      key: 'o359.p0',
      slug: 'sakasti.gain',
      objectAddress: 359,
      objectName: '',
      paramId: 0,
      group: '',
      name: 'Gain',
      defaultLabel: 'Sakasti/Seimi output gain',
      kind: 'gain',
      unit: 'dB',
      min: null,
      max: null,
      designValue: null,
      subscribable: true,
      verified: true,
    },
  ];
  const catalog = buildEffectiveCatalog('builtin', base, null);
  const tree = buildCatalogTree(catalog, resolveWatch(catalog, emptyWatchConfig()));
  assert.equal(tree.objects[0]!.name, 'object 359');
  assert.equal(tree.objects[0]!.label, 'object 359');
  assert.equal(tree.objects[0]!.groups[0]!.points[0]!.objectName, 'object 359');
});
