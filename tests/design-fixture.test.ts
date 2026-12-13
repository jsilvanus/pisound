import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Synthetic Audio Architect-style design fixture (see tests/fixtures/README.md).
// B2 (design importer) relies on the addresses, parameter ids and counts asserted here.
const FIXTURE = fileURLToPath(new URL('./fixtures/design-sample.device', import.meta.url));
const RAW = readFileSync(FIXTURE, 'utf8');

interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const NAMED: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };

// Single pass, so "&amp;lt;" decodes to "&lt;" and not to "<".
const decode = (s: string) =>
  s.replace(/&(#x[0-9A-Fa-f]+|#[0-9]+|lt|gt|quot|apos|amp);/g, (_m, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return NAMED[e]!;
  });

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

const child = (n: XmlNode, name: string) => n.children.find((c) => c.name === name);
const children = (n: XmlNode, name: string) => n.children.filter((c) => c.name === name);

const doc = parseTree(RAW);
const processor = (): XmlNode => child(child(child(doc, 'VenueData')!, 'Processors')!, 'Node')!;
const virtualDevices = () => children(processor(), 'VIRTUAL_DEVICE');
const vdRoot = (vd: XmlNode) => child(vd, 'Object')!;
const wrappers = () => virtualDevices().flatMap((vd) => children(vd, 'OBJECT'));
const innerObject = (w: XmlNode) => child(w, 'Object')!;
const allObjects = () => wrappers().map(innerObject);
const audioObjects = () => allObjects().filter((o) => o.attrs.SurfaceType === 'Audio');
const objectNamed = (objs: XmlNode[], name: string) => objs.find((o) => o.attrs.Name === name)!;
// Each parameter is a STATE_VARIABLE wrapper around a StateVariable element.
const params = (o: XmlNode): XmlNode[] =>
  children(o, 'STATE_VARIABLE').map((sv) => child(sv, 'StateVariable')!);
const paramIds = (o: XmlNode) => params(o).map((p) => Number(p.attrs.ID));
const textOf = (n: XmlNode, name: string) => child(n, name)?.text;
const docks = (o: XmlNode, tag: 'Inputs' | 'Outputs') => children(child(o, tag)!, 'WireDock');
// Dock names look like " [31] WL1"; the trimmed text is "[31] WL1". Unlabelled docks are "[34]".
const dockLabel = (d: XmlNode) => {
  const m = /^\[(\d+)\]\s*(.*)$/.exec(textOf(d, 'Name')!);
  assert.ok(m, `dock name without slot prefix: ${textOf(d, 'Name')}`);
  return m[2]!;
};
// Label, falling back to the BluConnector OriginalName when the dock has no label.
const dockName = (d: XmlNode) => dockLabel(d) || child(d, 'BluConnector')!.attrs.OriginalName!;
const DATA_KEYS = ['Data2', 'Data3', 'DataF', 'DataF2'];

test('design fixture: tags balance and the root is the SyntheticDesign node', () => {
  assert.equal(doc.name, 'Node');
  assert.equal(doc.attrs.Name, 'SyntheticDesign');
  assert.equal(processor().attrs.Name, 'Synthetic Processor');
  assert.equal(processor().attrs.Address, '1');
});

test('design fixture: AC2Factory hook is big and decodes to 98304 bytes', () => {
  const b64 = textOf(child(processor(), 'PREDESERIALIZATION_HOOK')!, 'AC2Factory')!.replace(/\s+/g, '');
  assert.match(b64, /^[A-Za-z0-9+/]+={0,2}$/);
  assert.equal(b64.length, 131072);
  assert.equal(Buffer.from(b64, 'base64').length, 98304);
});

test('design fixture: four VIRTUAL_DEVICE elements, each closed by a VirtualDevice trailer', () => {
  const vds = virtualDevices();
  assert.equal(vds.length, 4);
  vds.forEach((vd, i) => {
    assert.equal(vd.attrs.VD_INDEX, String(i));
    const trailer = vd.children[vd.children.length - 1]!;
    assert.equal(trailer.name, 'VirtualDevice');
    assert.equal(trailer.attrs.Index, String(i));
    assert.equal(trailer.attrs.Version, '1');
  });
});

test('design fixture: VD root objects are at address 0; only VD 0 holds root parameters', () => {
  for (const vd of virtualDevices()) assert.equal(vdRoot(vd).attrs.Address, '0');
  assert.deepEqual(
    params(vdRoot(virtualDevices()[0]!)).map((p) => [p.attrs.Name, p.attrs.ID]),
    [
      ['Locate', '0'],
      ['Device Time', '1'],
      ['Sample Rate', '2'],
    ],
  );
  for (const vd of virtualDevices().slice(1)) assert.equal(params(vdRoot(vd)).length, 0);
});

test('design fixture: seven OBJECT wrappers, six on the Audio surface and one on Logic', () => {
  const w = wrappers();
  assert.equal(w.length, 7);
  assert.deepEqual(
    w.map((x) => x.attrs.OBJ_ADDR),
    ['1', '2', '3', '4', '5', '6', '7'],
  );
  assert.ok(w.every((x) => x.attrs.OBJ_CLASSID === '16'));
  assert.equal(w.filter((x) => x.attrs.SurfaceType === 'Audio').length, 6);
  assert.equal(w.filter((x) => x.attrs.SurfaceType === 'Logic').length, 1);
});

test('design fixture: audio object names, decimal wire addresses and class ids', () => {
  assert.deepEqual(
    audioObjects().map((o) => [o.attrs.Name, o.attrs.Address, o.attrs.ClassID]),
    [
      ['Input Card 1', '100', '1001'],
      ['Speech Mixer', '260', '2001'],
      ['Router 4x4', '300', '3001'],
      ['Level Trim', '340', '4001'],
      ['Speech EQ', '360', '5001'],
      ['Speech Meter', '400', '6001'],
    ],
  );
  for (const o of audioObjects()) assert.match(o.attrs.Address!, /^\d+$/);
});

test('design fixture: parameter counts per object (55 audio, 1 logic, 3 VD 0 root)', () => {
  const counts = Object.fromEntries(audioObjects().map((o) => [o.attrs.Name, params(o).length]));
  assert.deepEqual(counts, {
    'Input Card 1': 2,
    'Speech Mixer': 13,
    'Router 4x4': 32,
    'Level Trim': 1,
    'Speech EQ': 6,
    'Speech Meter': 1,
  });
  assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), 55);
  assert.equal(params(objectNamed(allObjects(), 'Logic AND 1')).length, 1);
  assert.equal(params(vdRoot(virtualDevices()[0]!)).length, 3);
});

test('design fixture: parameter ids (ID attribute) per object', () => {
  const objs = audioObjects();
  assert.deepEqual(paramIds(objectNamed(objs, 'Input Card 1')), [10, 11]);
  assert.deepEqual(paramIds(objectNamed(objs, 'Speech Mixer')), [100, 101, 200, 102, 103, 201, 104, 105, 202, 106, 107, 203, 120]);
  assert.deepEqual(
    paramIds(objectNamed(objs, 'Router 4x4')),
    [...Array.from({ length: 16 }, (_, i) => i + 1), ...Array.from({ length: 16 }, (_, i) => i + 33)],
  );
  assert.deepEqual(paramIds(objectNamed(objs, 'Level Trim')), [1]);
  assert.deepEqual(paramIds(objectNamed(objs, 'Speech EQ')), [10, 11, 12, 13, 14, 15]);
  assert.deepEqual(paramIds(objectNamed(objs, 'Speech Meter')), [1]);
});

test('design fixture: STATE_VARIABLE wrappers carry SV_ID equal to the parameter ID', () => {
  for (const o of [...allObjects(), vdRoot(virtualDevices()[0]!)]) {
    for (const sv of children(o, 'STATE_VARIABLE')) {
      assert.equal(sv.attrs.SV_CLASSID, '131');
      assert.equal(sv.attrs.SV_ID, child(sv, 'StateVariable')!.attrs.ID);
    }
  }
});

test('design fixture: non-meter parameters carry Min, Max and Value; the meter carries none', () => {
  for (const o of allObjects()) {
    for (const p of params(o)) {
      const where = `${o.attrs.Name}/${p.attrs.Name}`;
      if (p.attrs.ClassID === '130') {
        assert.equal(textOf(p, 'Min'), undefined, `${where} has Min`);
        assert.equal(textOf(p, 'Max'), undefined, `${where} has Max`);
        assert.equal(textOf(p, 'Value'), undefined, `${where} has Value`);
        for (const k of DATA_KEYS) assert.ok(textOf(p, k), `${where} lacks ${k}`);
      } else {
        for (const k of ['Min', 'Max', 'Value']) assert.notEqual(textOf(p, k), undefined, `${where} lacks ${k}`);
        assert.equal(textOf(p, 'Data4'), 'AA==', `${where} lacks Data4`);
      }
    }
  }
});

test('design fixture: gain parameters use class 107 with raw integer ranges', () => {
  const gains = audioObjects().flatMap(params).filter((p) => p.attrs.ClassID === '107');
  // input card gain 1, mixer channel gains 4 plus master gain 1, router crosspoint gains 16, level trim gain 1
  assert.equal(gains.length, 1 + 5 + 16 + 1);
  for (const g of gains) {
    assert.equal(textOf(g, 'Min'), '-500000', g.attrs.Name);
    assert.equal(textOf(g, 'Max'), '200000', g.attrs.Name);
    assert.match(textOf(g, 'Value')!, /^-?\d+$/);
  }
  const meter = params(objectNamed(audioObjects(), 'Speech Meter'))[0]!;
  assert.equal(meter.attrs.DefaultValue, '-800000');
  assert.equal(textOf(meter, 'DataF'), 'wnAAAA==');
});

test('design fixture: input card output docks are named from WireDock labels', () => {
  const card = objectNamed(audioObjects(), 'Input Card 1');
  assert.equal(child(card, 'Inputs')!.attrs.Count, '0');
  const outs = docks(card, 'Outputs');
  assert.deepEqual(outs.map(dockName), ['Lectern Mic', 'Pulpit Mic', 'Wireless & Hand']);
  assert.deepEqual(
    outs.map((d) => textOf(d, 'Name')),
    ['[41] Lectern Mic', '[42] Pulpit Mic', '[43] Wireless & Hand'],
  );
  assert.ok(outs.every((d) => child(d, 'BluConnector')!.attrs.Type === 'Starting'));
});

test('design fixture: mixer input docks are WL1..WL4 with BluConnector channel names', () => {
  const mixer = objectNamed(audioObjects(), 'Speech Mixer');
  assert.equal(child(mixer, 'Inputs')!.attrs.Count, '4');
  const ins = docks(mixer, 'Inputs');
  assert.deepEqual(ins.map(dockLabel), ['WL1', 'WL2', 'WL3', 'WL4']);
  assert.deepEqual(ins.map((d) => child(d, 'BluConnector')!.attrs.OriginalName), ['Channel 1', 'Channel 2', 'Channel 3', 'Channel 4']);
  assert.deepEqual(ins.map((d) => child(d, 'BluConnector')!.attrs.Name), [' [31] WL1', ' [32] WL2', ' [33] WL3', ' [34] WL4']);
  assert.deepEqual(docks(mixer, 'Outputs').map(dockName), ['Speech Out L', 'Speech Out R']);
});

test('design fixture: an unlabelled router dock falls back to its BluConnector OriginalName', () => {
  const router = objectNamed(audioObjects(), 'Router 4x4');
  const ins = docks(router, 'Inputs');
  assert.deepEqual(ins.map(dockLabel), ['In 1', 'In 2', 'In 3', '']);
  assert.deepEqual(ins.map(dockName), ['In 1', 'In 2', 'In 3', 'Channel 4']);
  assert.equal(textOf(ins[3]!, 'Name'), '[34]');
  assert.equal(docks(router, 'Outputs').length, 4);
});

test('design fixture: every Inputs and Outputs Count matches its WireDock children', () => {
  for (const o of allObjects()) {
    for (const tag of ['Inputs', 'Outputs'] as const) {
      const el = child(o, tag)!;
      assert.equal(Number(el.attrs.Count), children(el, 'WireDock').length, `${o.attrs.Name}/${tag}`);
    }
  }
});

test('design fixture: enum parameter has value strings; on/off parameters use Off/On', () => {
  const card = objectNamed(audioObjects(), 'Input Card 1');
  const mode = params(card).find((p) => p.attrs.Name === 'Input Mode')!;
  assert.equal(mode.attrs.ClassID, '113');
  const sv = children(card, 'STATE_VARIABLE').find((s) => child(s, 'StateVariable') === mode)!;
  assert.deepEqual(
    child(sv, 'SoundwebStateVariableValues')!.children.filter((c) => c.name === 'ValueString').map((c) => c.text),
    ['Line', 'Mic', 'Phantom'],
  );
  const mute = params(objectNamed(audioObjects(), 'Speech Mixer')).find((p) => p.attrs.Name === 'Mute')!;
  const muteSv = children(objectNamed(audioObjects(), 'Speech Mixer'), 'STATE_VARIABLE').find(
    (s) => child(s, 'StateVariable') === mute,
  )!;
  assert.deepEqual(
    child(muteSv, 'SoundwebStateVariableValues')!.children.filter((c) => c.name === 'ValueString').map((c) => c.text),
    ['Off', 'On'],
  );
});

test('design fixture: class 918 name parameters carry the mixer channel labels', () => {
  const labels = params(objectNamed(audioObjects(), 'Speech Mixer')).filter((p) => p.attrs.ClassID === '918');
  assert.deepEqual(labels.map((p) => textOf(p, 'Value')), ['Mic A', 'Mic B', 'Mic C', 'Mic D']);
  assert.deepEqual(labels.map((p) => p.attrs.Group), ['Channel 1', 'Channel 2', 'Channel 3', 'Channel 4']);
});

test('design fixture: mixer has four channels with gain, mute and label', () => {
  const mixer = objectNamed(audioObjects(), 'Speech Mixer');
  for (let n = 1; n <= 4; n++) {
    const group = params(mixer).filter((p) => p.attrs.Group === `Channel ${n}`);
    assert.deepEqual(group.map((p) => p.attrs.ClassID), ['107', '111', '918']);
    assert.deepEqual(group.map((p) => p.attrs.Name), ['Gain', 'Mute', 'Label']);
  }
  assert.equal(textOf(params(mixer)[2]!, 'Value'), 'Mic A');
  assert.equal(params(mixer).at(-1)!.attrs.Group, 'Main');
});

test('design fixture: logic object is on the Logic surface and kept out of audio objects', () => {
  const logic = allObjects().filter((o) => o.attrs.SurfaceType === 'Logic');
  assert.deepEqual(logic.map((o) => [o.attrs.Name, o.attrs.Address, o.attrs.ClassID]), [['Logic AND 1', '900', '7001']]);
  assert.ok(!audioObjects().some((o) => o.attrs.Name === 'Logic AND 1'));
  assert.equal(wrappers()[6]!.attrs.SurfaceType, 'Logic');
});

test('design fixture: wiring transmitters sit at processor level and have no parameters', () => {
  const wires = children(processor(), 'Object');
  assert.deepEqual(
    wires.map((o) => [o.attrs.Name, o.attrs.Address, o.attrs.ClassID]),
    [
      ['WT1', '65536', '5500'],
      ['WR1', '65537', '5501'],
    ],
  );
  for (const w of wires) assert.equal(w.children.length, 0);
});

test('design fixture: entities decode in names, attributes and the escaped AssociatedSurface', () => {
  const card = objectNamed(audioObjects(), 'Input Card 1');
  assert.equal(dockName(docks(card, 'Outputs')[2]!), 'Wireless & Hand');

  const mixer = objectNamed(audioObjects(), 'Speech Mixer');
  assert.equal(mixer.attrs.Notes, 'Stage "desk"\r\nmix');

  // The parser decodes the attribute once; the value is XML text that holds an escaped name.
  const surface = wrappers()[1]!.attrs.AssociatedSurface!;
  assert.ok(surface.startsWith('<WireSurfaceScreenKey>'), surface);
  const name = /<Name>(.*?)<\/Name>/.exec(surface)![1]!;
  assert.equal(decode(name), 'Audio Wiring & Mixing');
  assert.equal(innerObject(wrappers()[1]!).attrs.AssociatedSurface, surface);
});

test('design fixture: no IPv4 addresses (public repo rule)', () => {
  assert.doesNotMatch(RAW, /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
});
