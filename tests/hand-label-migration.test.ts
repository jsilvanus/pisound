import test from 'node:test';
import assert from 'node:assert/strict';
import { DSP_POINTS, builtinBasePoints } from '../src/dsp/points.js';
import { buildEffectiveCatalog, buildGeneratedEffectiveCatalog, parseLabelLayer } from '../src/dsp/discovery/labels.js';
import type { GeneratedCatalog } from '../src/dsp/discovery/catalog.js';
import { buildHandLabelLayer, isInsideRepo, rawKeyOf } from '../scripts/export-hand-labels.js';

/**
 * A synthetic generated catalog built only from the hand points. No design data is involved:
 * object names are invented and slugs are opaque, so the only link to the hand ids is the label file.
 */
function syntheticGeneratedCatalog(): GeneratedCatalog {
  const addresses = [...new Set(DSP_POINTS.map((p) => p.objectAddress))].sort((a, b) => a - b);
  return {
    schemaVersion: 1,
    source: { file: 'synthetic-test', sha256: '0'.repeat(64), importedAt: '2026-12-13T00:00:00.000Z' },
    objects: addresses.map((address) => ({
      address,
      name: `Synthetic object ${address}`,
      classId: 0,
      inputs: [],
      outputs: [],
    })),
    points: DSP_POINTS.map((p, i) => ({
      key: rawKeyOf(p),
      slug: `synthetic-${i}`,
      objectAddress: p.objectAddress,
      objectName: `Synthetic object ${p.objectAddress}`,
      paramId: p.paramId,
      name: `Param ${p.paramId}`,
      group: '',
      kind: p.kind,
      unit: null,
      min: null,
      max: null,
      designValue: null,
      subscribable: true,
      verified: p.verified,
    })),
  };
}

test('hand labels: one entry per hand point, keyed by raw key, old id as the only alias', () => {
  const layer = buildHandLabelLayer();
  assert.equal(Object.keys(layer.points).length, DSP_POINTS.length);
  assert.equal(DSP_POINTS.length, 467);
  for (const p of DSP_POINTS) {
    const entry = layer.points[rawKeyOf(p)];
    assert.ok(entry, `missing ${rawKeyOf(p)}`);
    assert.equal(entry.label, p.label);
    assert.equal(entry.zone, p.zone);
    assert.equal(entry.editable, p.writable);
    assert.deepEqual(entry.aliases, [p.id]);
  }
});

test('hand labels: the exported file passes the label loader validation', () => {
  const layer = buildHandLabelLayer();
  assert.doesNotThrow(() => parseLabelLayer(JSON.parse(JSON.stringify(layer))));
});

test('hand labels: every old id resolves through the generated catalog and label file to the same object, param, zone and editable', () => {
  const layer = buildHandLabelLayer();
  const cat = buildGeneratedEffectiveCatalog(syntheticGeneratedCatalog(), parseLabelLayer(JSON.parse(JSON.stringify(layer))));
  assert.equal(cat.warnings.length, 0, cat.warnings.join('; '));
  assert.equal(cat.points.length, 467);

  let resolved = 0;
  for (const p of DSP_POINTS) {
    const byOldId = cat.find(p.id);
    assert.ok(byOldId, `old id ${p.id} does not resolve`);
    assert.equal(byOldId.objectAddress, p.objectAddress, `${p.id}: objectAddress`);
    assert.equal(byOldId.paramId, p.paramId, `${p.id}: paramId`);
    assert.equal(byOldId.zone, p.zone, `${p.id}: zone`);
    assert.equal(byOldId.editable, p.writable, `${p.id}: editable`);
    assert.equal(byOldId.kind, p.kind, `${p.id}: kind`);
    assert.equal(byOldId.label, p.label, `${p.id}: label`);
    // The raw key resolves to the same point as the old id.
    assert.equal(cat.find(rawKeyOf(p)), byOldId, `${p.id}: raw key`);
    resolved++;
  }
  assert.equal(resolved, 467);
});

test('hand labels: the built-in fallback catalog and the migrated generated catalog agree on every point', () => {
  const builtin = buildEffectiveCatalog('builtin', builtinBasePoints(), null);
  const migrated = buildGeneratedEffectiveCatalog(syntheticGeneratedCatalog(), buildHandLabelLayer());
  for (const p of builtin.list()) {
    const q = migrated.find(p.id);
    assert.ok(q, p.id);
    assert.equal(q.objectAddress, p.objectAddress, p.id);
    assert.equal(q.paramId, p.paramId, p.id);
    assert.equal(q.zone, p.zone, p.id);
    assert.equal(q.editable, p.editable, p.id);
  }
});

test('hand labels: an output path inside this repository is refused, outside is allowed', () => {
  assert.equal(isInsideRepo('/home/user/pisound/labels.json', '/home/user/pisound'), true);
  assert.equal(isInsideRepo('/home/user/pisound', '/home/user/pisound'), true);
  assert.equal(isInsideRepo('/home/user/pisound/sub/../../venue/labels.json', '/home/user/pisound'), false);
  assert.equal(isInsideRepo('/home/user/venue-private/labels.json', '/home/user/pisound'), false);
  assert.equal(isInsideRepo('/home/user/pisound-venue/labels.json', '/home/user/pisound'), false);
});
