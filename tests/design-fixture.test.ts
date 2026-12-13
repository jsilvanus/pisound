import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Synthetic Audio Architect-style design fixture (see tests/fixtures/README.md).
// B2 (design importer) relies on the counts and shape asserted here.
const FIXTURE = fileURLToPath(new URL('./fixtures/design-sample.device', import.meta.url));

interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const decode = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

// Minimal tag-balance parser for the fixture. Throws on any mismatch.
function parseTree(xml: string): XmlNode {
  const src = xml.replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const tagRe = /<(\/?)([A-Za-z][\w.-]*)((?:\s+[A-Za-z_][\w.-]*="[^"]*")*)\s*(\/?)>/g;
  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(src)) !== null) {
    const gap = src.slice(pos, m.index);
    if (gap.trim() && stack.length > 1) stack[stack.length - 1]!.text += decode(gap.trim());
    else if (gap.trim()) throw new Error(`text outside root element: ${gap.trim()}`);
    pos = tagRe.lastIndex;
    const [, closing, name, rawAttrs, selfClosing] = m as unknown as [string, string, string, string, string];
    const top = stack[stack.length - 1]!;
    if (closing) {
      if (top.name !== name) throw new Error(`mismatched </${name}>, expected </${top.name}>`);
      stack.pop();
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of rawAttrs.matchAll(/([A-Za-z_][\w.-]*)="([^"]*)"/g)) attrs[a[1]!] = decode(a[2]!);
    const node: XmlNode = { name, attrs, children: [], text: '' };
    top.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  const tail = src.slice(pos);
  if (tail.trim()) throw new Error(`trailing text: ${tail.trim()}`);
  if (stack.length !== 1) throw new Error(`unclosed element <${stack[stack.length - 1]!.name}>`);
  if (root.children.length !== 1) throw new Error('expected exactly one root element');
  return root.children[0]!;
}

const doc = parseTree(readFileSync(FIXTURE, 'utf8'));
const virtualDevices = (d: XmlNode) => d.children.find((c) => c.name === 'VirtualDevices')!.children;
const audio = () => virtualDevices(doc).find((v) => v.attrs.Name === 'Audio')!;
const logic = () => virtualDevices(doc).find((v) => v.attrs.Name === 'Logic')!;
const objects = (vd: XmlNode) => vd.children.filter((c) => c.name === 'Object');
const stateVars = (o: XmlNode) =>
  o.children.filter((c) => c.name === 'StateVariables').flatMap((s) => s.children.filter((c) => c.name === 'StateVariable'));

test('design fixture: tags balance and the document has one root', () => {
  assert.equal(doc.name, 'Device');
  assert.equal(doc.attrs.Name, 'SyntheticDesign');
});

test('design fixture: Audio and Logic virtual devices are present', () => {
  assert.ok(audio());
  assert.ok(logic());
  assert.equal(virtualDevices(doc).length, 2);
});

test('design fixture: Audio subtree has the planned objects and addresses', () => {
  const objs = objects(audio());
  assert.deepEqual(
    objs.map((o) => [o.attrs.Name, o.attrs.Address, o.attrs.ClassID]),
    [
      ['Input Card 1', '100', '1001'],
      ['Speech Mixer', '260', '2001'],
      ['Router 4x4', '300', '3001'],
      ['Level Trim', '340', '4001'],
      ['Speech EQ', '360', '5001'],
      ['Speech Meter', '400', '6001'],
    ],
  );
  for (const o of objs) assert.match(o.attrs.Address!, /^\d+$/);
});

test('design fixture: parameter counts per object', () => {
  const counts = Object.fromEntries(objects(audio()).map((o) => [o.attrs.Name, stateVars(o).length]));
  assert.deepEqual(counts, {
    'Input Card 1': 2,
    'Speech Mixer': 13,
    'Router 4x4': 32,
    'Level Trim': 1,
    'Speech EQ': 6,
    'Speech Meter': 1,
  });
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  assert.equal(total, 55);
});

test('design fixture: parameters carry the attributes B2 needs', () => {
  for (const o of objects(audio())) {
    for (const p of stateVars(o)) {
      for (const key of ['Name', 'ID', 'ClassID', 'Min', 'Max', 'Value']) {
        assert.ok(key in p.attrs, `${o.attrs.Name}/${p.attrs.Name} lacks ${key}`);
      }
    }
  }
});

test('design fixture: dock names come from the input and output docks', () => {
  const card = objects(audio()).find((o) => o.attrs.Name === 'Input Card 1')!;
  assert.deepEqual(
    card.children.filter((c) => c.name === 'OutputDock').map((c) => c.attrs.Name),
    ['Lectern Mic', 'Pulpit Mic', 'Wireless & Hand'],
  );
  const mixer = objects(audio()).find((o) => o.attrs.Name === 'Speech Mixer')!;
  assert.deepEqual(
    mixer.children.filter((c) => c.name === 'InputDock').map((c) => c.attrs.Name),
    ['Mic A', 'Mic B', 'Mic C', 'Mic D'],
  );
});

test('design fixture: enum parameter has ValueStrings and string class 918 is present', () => {
  const card = objects(audio()).find((o) => o.attrs.Name === 'Input Card 1')!;
  const mode = stateVars(card).find((p) => p.attrs.Name === 'Input Mode')!;
  assert.equal(mode.attrs.ClassID, '113');
  const strings = mode.children[0]!.children.map((c) => c.text);
  assert.deepEqual(strings, ['Line', 'Mic', 'Phantom']);

  const label = stateVars(objects(audio()).find((o) => o.attrs.Name === 'Speech Mixer')!).find(
    (p) => p.attrs.ClassID === '918',
  );
  assert.equal(label?.attrs.Value, 'Mic A');
});

test('design fixture: mixer has four channels with gain, mute and label', () => {
  const mixer = objects(audio()).find((o) => o.attrs.Name === 'Speech Mixer')!;
  for (let n = 1; n <= 4; n++) {
    const group = stateVars(mixer).filter((p) => p.attrs.Group === `Channel ${n}`);
    assert.deepEqual(group.map((p) => p.attrs.ClassID), ['106', '111', '918']);
  }
});

test('design fixture: logic virtual device is separate from Audio', () => {
  const logicObjs = objects(logic());
  assert.deepEqual(logicObjs.map((o) => o.attrs.Name), ['Logic AND 1']);
  assert.ok(!objects(audio()).some((o) => o.attrs.Name === 'Logic AND 1'));
});

test('design fixture: base64 resource is present and decodes to bytes', () => {
  const res = doc.children.find((c) => c.name === 'Resource');
  assert.ok(res, 'Resource element missing');
  assert.equal(res.attrs.Encoding, 'base64');
  const raw = readFileSync(FIXTURE, 'utf8');
  const body = raw.slice(raw.indexOf('<Resource'), raw.indexOf('</Resource>'));
  const b64 = body.replace(/^[^>]*>/, '').replace(/\s+/g, '');
  assert.match(b64, /^[A-Za-z0-9+/]+={0,2}$/);
  assert.equal(Buffer.from(b64, 'base64').length, 96);
});

test('design fixture: contains no IPv4 addresses (public repo rule)', () => {
  const raw = readFileSync(FIXTURE, 'utf8');
  assert.doesNotMatch(raw, /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
});
