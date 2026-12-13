import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { importDesignXml, decodeXmlEntities } from '../src/dsp/discovery/design-import.js';

const FIXTURE = readFileSync(fileURLToPath(new URL('./fixtures/design-sample.device', import.meta.url)), 'utf8');

test('design import: node name and audio objects', () => {
  const d = importDesignXml(FIXTURE);
  assert.equal(d.nodeName, 'SAMPLE-DSP-1');
  assert.deepEqual(
    d.objects.map((o) => [o.address, o.name, o.classId]),
    [
      [1, 'Input Card A', 16],
      [4, 'Output Card D', 17],
      [260, 'Mic Mixer', 320],
      [334, 'Router', 323],
      [338, 'Sakasti EQ', 271],
      [5, 'Meter Card C', 321],
      [300, 'Source Select', 5500],
    ],
  );
  // Logic virtual device contents are counted, not imported.
  assert.equal(d.skipped.logicObjects, 1);
});

test('design import: parameters carry name, id, class, group, range and design value', () => {
  const d = importDesignXml(FIXTURE);
  const mixer = d.objects.find((o) => o.address === 260)!;
  const ch4gain = mixer.params.find((p) => p.id === 300)!;
  assert.deepEqual(ch4gain, {
    id: 300,
    name: 'Gain',
    classId: 106,
    group: 'Channel 4',
    min: -400000,
    max: 100000,
    designValue: 0,
  });
  const ch4mute = mixer.params.find((p) => p.id === 301)!;
  assert.equal(ch4mute.classId, 111);
  assert.equal(ch4mute.designValue, 0);
  assert.equal(mixer.params.length, 6);
});

test('design import: dock names become inputs and outputs', () => {
  const d = importDesignXml(FIXTURE);
  const mixer = d.objects.find((o) => o.address === 260)!;
  assert.deepEqual(mixer.inputs, ['Lectern', 'Pulpit & Floor', 'Choir', 'Organ']);
  const router = d.objects.find((o) => o.address === 334)!;
  assert.deepEqual(router.inputs, ['Mic Mixer', 'Kanttori']);
  assert.deepEqual(router.outputs, ['Main L', 'Main R']);
});

test('design import: enum value strings are kept for switch parameters', () => {
  const d = importDesignXml(FIXTURE);
  const src = d.objects.find((o) => o.address === 300)!;
  const sel = src.params.find((p) => p.name === 'Source')!;
  assert.deepEqual(sel.valueStrings, ['Off', 'On']);
  const name = src.params.find((p) => p.name === 'Name')!;
  assert.equal(name.classId, 918);
  assert.equal(name.valueStrings, undefined);
});

test('design import: XML entities are decoded', () => {
  assert.equal(decodeXmlEntities('Pulpit &amp; Floor &lt;1&gt; &quot;x&quot; &#65;&#x42;'), 'Pulpit & Floor <1> "x" AB');
  const d = importDesignXml(FIXTURE);
  assert.ok(d.objects.find((o) => o.address === 260)!.inputs.includes('Pulpit & Floor'));
});

test('design import: fails on a document without a Node element', () => {
  assert.throws(() => importDesignXml('<Foo/>'), /no Node element/);
});
