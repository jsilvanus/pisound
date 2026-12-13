import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { importDesignXml } from '../src/dsp/discovery/design-import.js';
import { classify, classIdToKind, classCodec, codecFor } from '../src/dsp/discovery/classes.js';

const FIXTURE = readFileSync(fileURLToPath(new URL('./fixtures/design-sample.device', import.meta.url)), 'utf8');

/** Class ids seen in the real design (count, min, max, example names); the names stay private. */
const OBSERVED: ReadonlyArray<{ classId: number; name: string; kind: string }> = [
  { classId: 106, name: 'Gain', kind: 'gain' },
  { classId: 107, name: 'Meter', kind: 'meter' },
  { classId: 107, name: 'Reference', kind: 'gain' },
  { classId: 111, name: 'Mute', kind: 'mute' },
  { classId: 112, name: 'Polarity', kind: 'bool' },
  { classId: 113, name: 'Phantom Switch', kind: 'enum' },
  { classId: 117, name: 'Delay', kind: 'delay' },
  { classId: 118, name: 'Threshold', kind: 'threshold' },
  { classId: 119, name: 'Ratio', kind: 'ratio' },
  { classId: 121, name: 'Frequency', kind: 'frequency' },
  { classId: 123, name: 'Filter Type', kind: 'enum' },
  { classId: 124, name: 'Slope Type', kind: 'enum' },
  { classId: 125, name: 'Width', kind: 'width' },
  { classId: 126, name: 'Boost/Cut', kind: 'boostcut' },
  { classId: 131, name: 'Attack', kind: 'time' },
  { classId: 138, name: 'Gain', kind: 'enum' },
  { classId: 905, name: 'Input', kind: 'bitmask' },
  { classId: 918, name: 'Naming Input', kind: 'string' },
  { classId: 919, name: 'Naming Override', kind: 'string' },
  { classId: 920, name: 'Signal Name', kind: 'string' },
];

test('class map: every observed class id maps to its expected kind, never raw', () => {
  for (const row of OBSERVED) {
    const cls = classify(row.classId, row.name, { min: 0, max: 1, hasValueStrings: row.classId === 113 });
    assert.equal(cls.kind, row.kind, `class ${row.classId} (${row.name})`);
    assert.notEqual(cls.kind, 'raw', `class ${row.classId} must not fall through to raw`);
  }
});

test('class map: fixture parameter classes all map; only the unlisted class 120 stays raw', () => {
  const design = importDesignXml(FIXTURE);
  const seen = new Map<number, string>();
  for (const obj of design.objects) {
    for (const p of obj.params) {
      const kind = classIdToKind(p.classId, p.name, {
        min: p.min,
        max: p.max,
        hasValueStrings: p.valueStrings !== undefined,
      });
      seen.set(p.classId, kind);
    }
  }
  assert.deepEqual([...seen.keys()].sort((a, b) => a - b), [106, 111, 112, 113, 120, 121, 131, 918]);
  assert.equal(seen.get(106), 'gain');
  assert.equal(seen.get(111), 'mute');
  assert.equal(seen.get(112), 'bool');
  assert.equal(seen.get(113), 'enum');
  assert.equal(seen.get(121), 'frequency');
  assert.equal(seen.get(918), 'string');
  // 120 is not in the observed list and has no name rule: it is kept raw, never editable.
  assert.equal(seen.get(120), 'raw');
});

test('class map: unknown class is raw, never editable, subscribable, no encoder', () => {
  const cls = classify(999, 'Whatever');
  assert.equal(cls.kind, 'raw');
  assert.equal(cls.verified, false);
  assert.equal(cls.editable, false);
  assert.equal(cls.subscribable, true);
  const codec = codecFor(cls);
  assert.deepEqual(codec.decode(42), { value: 42, unit: null });
  assert.equal(codec.encode(42), null);
});

test('class map: string classes are not subscribable and not editable', () => {
  for (const classId of [918, 919, 920]) {
    const cls = classify(classId, 'Name');
    assert.equal(cls.subscribable, false, `class ${classId}`);
    assert.equal(cls.editable, false, `class ${classId}`);
    assert.equal(cls.verified, false, `class ${classId}`);
    const codec = codecFor(cls);
    assert.deepEqual(codec.decode(0), { value: null, unit: null });
    assert.equal(codec.encode('anything'), null);
  }
});

test('class map: verified flags follow values.ts; everything else is unverified', () => {
  assert.equal(classify(106, 'Gain').verified, true);
  assert.equal(classify(111, 'Mute').verified, true);
  assert.equal(classify(121, 'Frequency').verified, true);
  for (const classId of [107, 112, 113, 117, 118, 119, 123, 124, 125, 126, 131, 138, 905]) {
    assert.equal(classify(classId, 'X', { hasValueStrings: classId === 113 }).verified, false, `class ${classId}`);
  }
});

test('class map: 107 is a meter only when named Meter or Level', () => {
  assert.equal(classify(107, 'Meter').kind, 'meter');
  assert.equal(classify(107, 'Level').kind, 'meter');
  assert.equal(classify(107, 'Reference').kind, 'gain');
  assert.equal(classify(107, 'Off Gain').kind, 'gain');
  assert.equal(classify(107, 'Meter').verified, false);
});

test('class map: 113 is enum with value strings, bool-like without', () => {
  assert.equal(classIdToKind(113, 'Source', { min: 0, max: 1, hasValueStrings: true }), 'enum');
  assert.equal(classIdToKind(113, 'Switch', { min: 0, max: 1 }), 'bool');
  assert.equal(classIdToKind(113, 'Switch', {}), 'bool');
  assert.equal(classIdToKind(113, 'Pick', { min: 0, max: 3 }), 'enum');
});

test('codec: gain decodes raw to dB and round trips', () => {
  const codec = classCodec(106, 'Gain', { min: -280617, max: 100000 });
  assert.deepEqual(codec.decode(0), { value: 0, unit: 'dB' });
  assert.deepEqual(codec.decode(100000), { value: 10, unit: 'dB' });
  assert.deepEqual(codec.decode(-100000), { value: -10, unit: 'dB' });
  for (const raw of [0, 100000, -100000, 50000, -20000]) {
    const { value } = codec.decode(raw);
    assert.equal(codec.encode(value), raw, `gain raw ${raw}`);
  }
  // Log region: rounding may move the value by one raw step, never more.
  for (const raw of [-150000, -280617]) {
    const { value } = codec.decode(raw);
    const back = codec.encode(value);
    assert.ok(back !== null && Math.abs(back - raw) <= 1, `gain raw ${raw} -> ${String(back)}`);
  }
});

test('codec: gain encode refuses out of range values', () => {
  const codec = classCodec(106, 'Gain', { min: -280617, max: 100000 });
  assert.equal(codec.encode(10.5), null);
  assert.equal(codec.encode(-80.5), null);
  assert.equal(codec.encode(Number.NaN), null);
  assert.equal(codec.encode('0'), null);
});

test('codec: frequency decodes log10 raw to Hz and round trips', () => {
  const codec = classCodec(121, 'Frequency', { min: 1301029, max: 4301029 });
  assert.deepEqual(codec.decode(3000000), { value: 1000, unit: 'Hz' });
  for (const raw of [3000000, 2000000, 1301029, 4301029]) {
    const { value } = codec.decode(raw);
    const back = codec.encode(value);
    assert.ok(back !== null && Math.abs(back - raw) <= 1, `freq raw ${raw} -> ${String(back)}`);
  }
  assert.equal(codec.encode(0), null);
  assert.equal(codec.encode(-5), null);
  assert.equal(codec.encode(50000), null, 'above the design maximum');
});

test('codec: mute decodes to boolean and round trips', () => {
  const codec = classCodec(111, 'Mute', { min: 0, max: 1 });
  assert.deepEqual(codec.decode(0), { value: false, unit: null });
  assert.deepEqual(codec.decode(1), { value: true, unit: null });
  assert.equal(codec.encode(true), 1);
  assert.equal(codec.encode(false), 0);
  assert.equal(codec.encode(1), null, 'only booleans are accepted');
});

test('codec: enum shows value strings when present, raw otherwise', () => {
  const codec = classCodec(113, 'Source', { min: 0, max: 1, hasValueStrings: true, valueStrings: ['Off', 'On'] });
  assert.deepEqual(codec.decode(0), { value: 'Off', unit: null });
  assert.deepEqual(codec.decode(1), { value: 'On', unit: null });
  assert.deepEqual(codec.decode(5), { value: 5, unit: null });
  const bare = classCodec(138, 'Gain', { min: 0, max: 8 });
  assert.deepEqual(bare.decode(3), { value: 3, unit: null });
});

test('codec: unverified kinds decode for display and never encode', () => {
  const meter = classCodec(107, 'Meter', { min: null, max: null });
  assert.deepEqual(meter.decode(-800000), { value: -80, unit: 'dB' });
  assert.equal(meter.encode(-80), null);

  const gainRef = classCodec(107, 'Reference', { min: -500000, max: 200000 });
  assert.equal(gainRef.cls.kind, 'gain');
  assert.equal(gainRef.cls.editable, false);
  assert.equal(gainRef.encode(0), null);

  const boost = classCodec(126, 'Boost/Cut', { min: -150001, max: 150000 });
  assert.deepEqual(boost.decode(20000), { value: 2, unit: 'dB' });
  assert.equal(boost.encode(2), null);

  const bool = classCodec(112, 'Polarity', { min: 0, max: 1 });
  assert.deepEqual(bool.decode(1), { value: true, unit: null });
  assert.equal(bool.encode(true), null);

  const width = classCodec(125, 'Width', { min: 100, max: 40000 });
  assert.deepEqual(width.decode(500), { value: 500, unit: null });
  assert.equal(width.encode(500), null);
});
