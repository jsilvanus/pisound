import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDesignXml, type DesignImport } from '../src/dsp/discovery/design-import.js';
import {
  buildCatalog,
  dockLabel,
  loadCatalog,
  saveCatalog,
  slugPart,
  type CatalogSource,
} from '../src/dsp/discovery/catalog.js';

const FIXTURE = readFileSync(fileURLToPath(new URL('./fixtures/design-sample.device', import.meta.url)), 'utf8');

const SOURCE: CatalogSource = { file: 'design-sample.device', sha256: 'test', importedAt: '2026-12-13T00:00:00.000Z' };

test('catalog: two builds from the same design give identical output and slugs', () => {
  const a = buildCatalog(importDesignXml(FIXTURE), SOURCE);
  const b = buildCatalog(importDesignXml(FIXTURE), SOURCE);
  assert.deepEqual(a, b);
  assert.deepEqual(
    a.points.map((p) => [p.key, p.slug]),
    b.points.map((p) => [p.key, p.slug]),
  );
});

test('catalog: slugs do not depend on the order objects appear in the design', () => {
  const design = importDesignXml(FIXTURE);
  const reversed: DesignImport = { ...design, objects: [...design.objects].reverse() };
  const slugsOf = (cat: ReturnType<typeof buildCatalog>) => new Map(cat.points.map((p) => [p.key, p.slug]));
  assert.deepEqual(slugsOf(buildCatalog(reversed, SOURCE)), slugsOf(buildCatalog(design, SOURCE)));
});

test('catalog: points are sorted by object address then param id, with raw keys and readable slugs', () => {
  const cat = buildCatalog(importDesignXml(FIXTURE), SOURCE);
  const order = cat.points.map((p) => [p.objectAddress, p.paramId]);
  const sorted = [...order].sort((x, y) => x[0]! - y[0]! || x[1]! - y[1]!);
  assert.deepEqual(order, sorted);

  const ch4 = cat.points.find((p) => p.key === 'o260.p300')!;
  assert.equal(ch4.slug, 'mic-mixer.channel-4.gain');
  assert.equal(ch4.objectName, 'Mic Mixer');
  assert.equal(ch4.group, 'Channel 4');
  assert.equal(ch4.kind, 'gain');
  assert.equal(ch4.unit, 'dB');
  assert.equal(ch4.min, -400000);
  assert.equal(ch4.max, 100000);
  assert.equal(ch4.designValue, 0);

  // Empty group is omitted from the slug.
  const main = cat.points.find((p) => p.key === 'o260.p20000')!;
  assert.equal(main.slug, 'mic-mixer.main.gain');
  const router = cat.points.find((p) => p.key === 'o334.p0')!;
  assert.equal(router.slug, 'router.input-1.on');
});

test('catalog: mixer channel 4 gets its input dock name as channelName', () => {
  const cat = buildCatalog(importDesignXml(FIXTURE), SOURCE);
  const ch4 = cat.points.find((p) => p.key === 'o260.p300')!;
  assert.equal(ch4.channelName, 'Organ');
  const ch4Mute = cat.points.find((p) => p.key === 'o260.p301')!;
  assert.equal(ch4Mute.channelName, 'Organ');
  const ch1 = cat.points.find((p) => p.key === 'o260.p0')!;
  assert.equal(ch1.channelName, 'Lectern');
  // Not a channel group: no channelName.
  const main = cat.points.find((p) => p.key === 'o260.p20000')!;
  assert.equal(main.channelName, undefined);
});

test('catalog: string-class points are not subscribable; others are', () => {
  const cat = buildCatalog(importDesignXml(FIXTURE), SOURCE);
  const strings = cat.points.filter((p) => p.kind === 'string');
  assert.ok(strings.length > 0, 'fixture has string parameters');
  for (const p of strings) assert.equal(p.subscribable, false, p.key);
  const gain = cat.points.find((p) => p.key === 'o260.p300')!;
  assert.equal(gain.subscribable, true);
});

test('catalog: slug collision keeps the first point bare and suffixes later ones with ~paramId', () => {
  const design: DesignImport = {
    nodeName: 'X',
    skipped: { logicObjects: 0, linkingObjects: 0 },
    objects: [
      obj(30, 'Dup', [param(5, 'Gain', 'Channel 1')]),
      obj(10, 'Dup', [param(5, 'Gain', 'Channel 1')]),
      obj(20, 'Dup', [param(5, 'Gain', 'Channel 1')]),
    ],
  };
  const cat = buildCatalog(design, SOURCE);
  // Processed by address: 10 (bare), 20 (~5), 30 (~5 is taken, so ~5~o30).
  assert.deepEqual(
    cat.points.map((p) => [p.key, p.slug]),
    [
      ['o10.p5', 'dup.channel-1.gain'],
      ['o20.p5', 'dup.channel-1.gain~5'],
      ['o30.p5', 'dup.channel-1.gain~5~o30'],
    ],
  );
  const slugs = new Set(cat.points.map((p) => p.slug));
  assert.equal(slugs.size, 3);
});

test('catalog: a repeated raw key inside one object is refused', () => {
  const design: DesignImport = {
    nodeName: 'X',
    skipped: { logicObjects: 0, linkingObjects: 0 },
    objects: [obj(10, 'A', [param(5, 'Gain', ''), param(5, 'Mute', '')])],
  };
  assert.throws(() => buildCatalog(design, SOURCE), /duplicate raw key o10\.p5/);
});

test('catalog: channel dock fallback and prefix stripping', () => {
  const design: DesignImport = {
    nodeName: 'X',
    skipped: { logicObjects: 0, linkingObjects: 0 },
    objects: [
      {
        address: 50,
        name: 'Card',
        classId: 16,
        inputs: [' [31] WL1', ' [32] '],
        outputs: [],
        params: [param(1, 'Gain', 'Channel 1'), param(2, 'Gain', 'Channel 2'), param(3, 'Gain', 'Channel 3')],
      },
    ],
  };
  const cat = buildCatalog(design, SOURCE);
  assert.equal(cat.points.find((p) => p.paramId === 1)!.channelName, 'WL1');
  // Unlabelled dock falls back to the channel number.
  assert.equal(cat.points.find((p) => p.paramId === 2)!.channelName, 'Channel 2');
  // No dock at all falls back as well.
  assert.equal(cat.points.find((p) => p.paramId === 3)!.channelName, 'Channel 3');
});

test('catalog: helpers strip the dock prefix and fold accents in slugs', () => {
  assert.equal(dockLabel(' [31] WL1'), 'WL1');
  assert.equal(dockLabel('Pulpit & Floor'), 'Pulpit & Floor');
  assert.equal(dockLabel(' [7] '), '');
  assert.equal(slugPart('Kanttori Äänen Ö'), 'kanttori-aanen-o');
});

test('catalog: save and load round-trip, with no temp files left behind', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pisound-catalog-'));
  try {
    const cat = buildCatalog(importDesignXml(FIXTURE), SOURCE);
    const path = join(dir, 'nested', 'catalog.json');
    await saveCatalog(path, cat);
    const loaded = await loadCatalog(path);
    assert.deepEqual(loaded, cat);
    assert.deepEqual(readdirSync(join(dir, 'nested')), ['catalog.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('catalog: loadCatalog refuses a file that is not a generated catalog', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pisound-catalog-'));
  try {
    const path = join(dir, 'bad.json');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(path, JSON.stringify({ hello: 1 }));
    await assert.rejects(loadCatalog(path), /not a schema 1 generated catalog/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function param(id: number, name: string, group: string) {
  return { id, name, classId: 106, group, min: -400000, max: 100000, designValue: 0 };
}

function obj(address: number, name: string, params: ReturnType<typeof param>[]) {
  return { address, name, classId: 320, inputs: [], outputs: [], params };
}
