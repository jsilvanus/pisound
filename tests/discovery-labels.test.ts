import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDesignXml } from '../src/dsp/discovery/design-import.js';
import { buildCatalog, saveCatalog, type CatalogSource } from '../src/dsp/discovery/catalog.js';
import {
  buildEffectiveCatalog,
  buildGeneratedEffectiveCatalog,
  basePointsFromGenerated,
  LabelLayerError,
  loadLabelLayer,
  parseLabelLayer,
  type LabelLayer,
} from '../src/dsp/discovery/labels.js';
import { DSP_POINTS, loadEffectiveCatalog, builtinBasePoints } from '../src/dsp/points.js';

const FIXTURE = readFileSync(fileURLToPath(new URL('./fixtures/design-sample.device', import.meta.url)), 'utf8');
const SOURCE: CatalogSource = { file: 'design-sample.device', sha256: 'test', importedAt: '2026-12-13T00:00:00.000Z' };

function generated() {
  return buildCatalog(importDesignXml(FIXTURE), SOURCE);
}

function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'pisound-labels-'));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const LABELS: LabelLayer = parseLabelLayer({
  points: {
    'o260.p300': { label: 'Speech mic 4 gain', zone: 'input', aliases: ['mic4.gain'], editable: true },
    'o260.p301': { aliases: ['mic4.mute'], editable: true },
    'o300.p30': { zone: 'stream' },
  },
  objects: {
    '260': { label: 'Speech mixer', zone: 'sakasti' },
    '300': { label: 'Source select', zone: 'radio' },
  },
});

test('labels: point label beats the generated default, object label does not rename points', () => {
  const cat = buildGeneratedEffectiveCatalog(generated(), LABELS);
  const gain = cat.find('o260.p300')!;
  assert.equal(gain.label, 'Speech mic 4 gain');
  assert.equal(gain.objectLabel, 'Speech mixer');
  // Unlabelled point of the same object keeps its generated label, not the object label.
  const other = cat.find('o260.p0')!;
  assert.notEqual(other.label, 'Speech mixer');
  assert.equal(other.label, 'Mic Mixer Lectern Gain');
});

test('labels: zone precedence is point > object > default pa', () => {
  const cat = buildGeneratedEffectiveCatalog(generated(), LABELS);
  // Point zone wins over the object zone (object 300 is radio).
  const srcPoint = cat.find('o300.p30')!;
  assert.equal(srcPoint.zone, 'stream');
  assert.equal(srcPoint.zoneSource, 'point');
  // Object zone applies to points without their own zone (object 260 is sakasti).
  const mixer = cat.find('o260.p0')!;
  assert.equal(mixer.zone, 'sakasti');
  assert.equal(mixer.zoneSource, 'object');
  // A point labelled with a zone-less entry inherits the object zone too.
  assert.equal(cat.find('o260.p301')!.zone, 'sakasti');
  assert.equal(cat.find('o260.p300')!.zone, 'input');
});

test('labels: unlabelled points default to zone pa and not editable', () => {
  const cat = buildGeneratedEffectiveCatalog(generated(), null);
  for (const p of cat.list()) {
    assert.equal(p.zone, 'pa', p.key);
    assert.equal(p.zoneSource, 'default', p.key);
    assert.equal(p.editable, false, p.key);
    assert.deepEqual(p.aliases, []);
    assert.equal(p.objectLabel, null);
  }
});

test('labels: editable comes only from the point entry', () => {
  const cat = buildGeneratedEffectiveCatalog(generated(), LABELS);
  assert.equal(cat.find('o260.p300')!.editable, true);
  assert.equal(cat.find('o260.p0')!.editable, false);
  // Object entries do not grant editing.
  assert.equal(cat.find('o300.p30')!.editable, false);
});

test('lookup: id, raw key, slug and alias resolve to the same point', () => {
  const cat = buildGeneratedEffectiveCatalog(generated(), LABELS);
  const p = cat.find('o260.p300')!;
  assert.equal(cat.find(p.slug), p);
  assert.equal(cat.find(p.id), p);
  assert.equal(cat.find('mic4.gain'), p);
  assert.equal(cat.find('mic4.mute'), cat.find('o260.p301'));
  assert.equal(cat.find('no.such.point'), undefined);
  // Exact match only: no case folding.
  assert.equal(cat.find('MIC4.GAIN'), undefined);
});

test('lookup: alias that equals another point slug or key is rejected', () => {
  const base = basePointsFromGenerated(generated());
  const labels = parseLabelLayer({ points: { 'o260.p300': { aliases: ['o260.p301'] } } });
  assert.throws(() => buildEffectiveCatalog('generated', base, labels), /claimed by/);
  const dup = parseLabelLayer({
    points: { 'o260.p300': { aliases: ['shared'] }, 'o260.p301': { aliases: ['shared'] } },
  });
  assert.throws(() => buildEffectiveCatalog('generated', base, dup), /alias "shared" is claimed/);
});

test('list: every point once, in catalog order, and a copy each time', () => {
  const cat = buildGeneratedEffectiveCatalog(generated(), LABELS);
  const list = cat.list();
  assert.equal(list.length, generated().points.length);
  assert.deepEqual(
    list.map((p) => p.key),
    generated().points.map((p) => p.key),
  );
  list.pop();
  assert.equal(cat.list().length, generated().points.length);
});

test('labels: entries that match nothing are reported as warnings, not errors', () => {
  const labels = parseLabelLayer({
    points: { 'o999.p1': { label: 'ghost' } },
    objects: { '999': { zone: 'pa' } },
  });
  const cat = buildGeneratedEffectiveCatalog(generated(), labels);
  assert.equal(cat.warnings.length, 2);
  assert.match(cat.warnings[0]!, /o999\.p1/);
  assert.match(cat.warnings[1]!, /object 999/);
});

test('validation: a complete valid layer parses', () => {
  assert.deepEqual(
    parseLabelLayer({ schemaVersion: 1, points: { 'o1.p2': { label: ' x ', zone: 'meter', aliases: ['a'], editable: false } } }),
    { points: { 'o1.p2': { label: 'x', zone: 'meter', aliases: ['a'], editable: false } }, objects: {} },
  );
});

test('validation: bad label files are rejected and every problem is listed', () => {
  const bad: unknown[] = [
    [],
    { points: { 'bogus-key': {} } },
    { points: { 'o1.p2': { zone: 'kitchen' } } },
    { points: { 'o1.p2': { editable: 'yes' } } },
    { points: { 'o1.p2': { aliases: ['a', 'a'] } } },
    { points: { 'o1.p2': { aliases: [' padded'] } } },
    { points: { 'o1.p2': { label: '' } } },
    { points: { 'o1.p2': { colour: 'red' } } },
    { objects: { 'mixer': { zone: 'pa' } } },
    { objects: { '16777216': { zone: 'pa' } } },
    { objects: { '5': { zone: 'nope' } } },
    { extra: true },
    { schemaVersion: 2 },
  ];
  for (const value of bad) {
    assert.throws(() => parseLabelLayer(value), LabelLayerError, JSON.stringify(value));
  }
  try {
    parseLabelLayer({ points: { 'o1.p2': { zone: 'kitchen', editable: 'yes' } } });
    assert.fail('expected an error');
  } catch (err) {
    assert.match((err as Error).message, /zone "kitchen"/);
    assert.match((err as Error).message, /editable must be true or false/);
  }
});

test('validation: loadLabelLayer reports bad JSON and bad content with the path', async () => {
  await withTmp(async (dir) => {
    const badJson = join(dir, 'bad.json');
    writeFileSync(badJson, '{ "points": ');
    await assert.rejects(loadLabelLayer(badJson), (err: Error) => err instanceof LabelLayerError && err.message.includes(badJson));
    const badZone = join(dir, 'zone.json');
    writeFileSync(badZone, JSON.stringify({ points: { 'o1.p2': { zone: 'kitchen' } } }));
    await assert.rejects(loadLabelLayer(badZone), (err: Error) => err instanceof LabelLayerError && err.message.includes(badZone));
  });
});

test('fallback: no env falls back to the built-in hand catalog with its zones and writable flags', async () => {
  const cat = await loadEffectiveCatalog({});
  assert.equal(cat.source, 'builtin');
  assert.equal(cat.points.length, DSP_POINTS.length);
  assert.deepEqual(cat.warnings, []);
  const sakasti = cat.find('sakasti.gain')!;
  assert.equal(sakasti.zone, 'sakasti');
  assert.equal(sakasti.editable, true);
  assert.equal(sakasti.key, `o${DSP_POINTS.find((p) => p.id === 'sakasti.gain')!.objectAddress}.p0`);
  assert.equal(cat.find(sakasti.key), sakasti);
  // Built-in points keep their own zone when nothing is labelled, and non-writable stays non-editable.
  assert.equal(cat.find('main.l.gain')!.zone, 'pa');
  assert.equal(cat.find('main.l.gain')!.editable, false);
  assert.equal(cat.find('radio.gain')!.zone, 'radio');
  assert.equal(cat.find('radio.gain')!.editable, false);
  assert.equal(cat.find('card.c.ch3.gain')!.editable, true);
  // Keys of the hand catalog are unique.
  assert.equal(new Set(cat.list().map((p) => p.key)).size, DSP_POINTS.length);
});

test('fallback: built-in labels apply by raw key and alias, keeping the built-in zone', async () => {
  await withTmp(async (dir) => {
    const labelsPath = join(dir, 'labels.json');
    // o260.p20000 is the built-in mixer main gain: zone pa, not writable.
    writeFileSync(labelsPath, JSON.stringify({ points: { 'o260.p20000': { aliases: ['speech.main.gain'], label: 'Speech main', editable: true } } }));
    const cat = await loadEffectiveCatalog({ PISOUND_DSP_LABELS_PATH: labelsPath });
    assert.equal(cat.source, 'builtin');
    assert.deepEqual(cat.warnings, []);
    const p = cat.find('speech.main.gain')!;
    assert.equal(p.id, 'mixer.mic.main.gain');
    assert.equal(p.label, 'Speech main');
    assert.equal(p.editable, true);
    assert.equal(p.zone, 'pa');
    assert.equal(cat.find('o260.p20000'), p);
  });
});

test('fallback: generated catalog from PISOUND_DSP_CATALOG_PATH with labels from PISOUND_DSP_LABELS_PATH', async () => {
  await withTmp(async (dir) => {
    const catPath = join(dir, 'catalog.json');
    await saveCatalog(catPath, generated());
    const labelsPath = join(dir, 'labels.json');
    writeFileSync(labelsPath, JSON.stringify({ points: { 'o260.p300': { aliases: ['mic4.gain'], editable: true, zone: 'input' } } }));
    const cat = await loadEffectiveCatalog({ PISOUND_DSP_CATALOG_PATH: catPath, PISOUND_DSP_LABELS_PATH: labelsPath });
    assert.equal(cat.source, 'generated');
    const p = cat.find('mic4.gain')!;
    assert.equal(p.key, 'o260.p300');
    assert.equal(p.editable, true);
    assert.equal(p.zone, 'input');
    assert.equal(cat.find('mic-mixer.channel-4.gain'), p);
  });
});

test('fallback: missing catalog or label file falls back with a warning', async () => {
  await withTmp(async (dir) => {
    const cat = await loadEffectiveCatalog({
      PISOUND_DSP_CATALOG_PATH: join(dir, 'none.json'),
      PISOUND_DSP_LABELS_PATH: join(dir, 'none-labels.json'),
    });
    assert.equal(cat.source, 'builtin');
    assert.equal(cat.warnings.length, 2);
    assert.match(cat.warnings[0]!, /label file not found/);
    assert.match(cat.warnings[1]!, /catalog file not found/);
  });
});

test('fallback: an invalid label file stops the load instead of being applied', async () => {
  await withTmp(async (dir) => {
    const labelsPath = join(dir, 'labels.json');
    writeFileSync(labelsPath, JSON.stringify({ points: { 'o1.p1': { zone: 'kitchen' } } }));
    await assert.rejects(loadEffectiveCatalog({ PISOUND_DSP_LABELS_PATH: labelsPath }), LabelLayerError);
  });
});
