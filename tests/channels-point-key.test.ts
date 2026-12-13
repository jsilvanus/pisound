import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CHANNELS, resolveChannelPoint } from '../src/channels.js';
import { buildEffectiveCatalog } from '../src/dsp/discovery/labels.js';
import { builtinBasePoints, findPoint } from '../src/dsp/points.js';
import type { MicChannelConfig } from '../src/types.js';

const CATALOG = buildEffectiveCatalog('builtin', builtinBasePoints(), null);

const LEGACY: MicChannelConfig = {
  id: 'test-mic',
  name: 'Test mic',
  role: 'Test',
  group: 'handheld',
  channelIndex: 3,
  isWireless: true,
  defaultVolume: 70,
  nodeId: 1,
  objectId: [0x00, 0x01, 0x4d],
  gainParamId: 300,
  muteParamId: 301,
};

test('channels: no default channel carries a pointKey, so the defaults keep the legacy params', () => {
  for (const ch of DEFAULT_CHANNELS) {
    assert.equal(ch.pointKey, undefined, ch.id);
    assert.equal(resolveChannelPoint(ch, CATALOG), undefined, ch.id);
  }
});

test('channels: absent pointKey resolves to nothing, with or without a catalog', () => {
  const before = JSON.stringify(LEGACY);
  assert.equal(resolveChannelPoint(LEGACY, CATALOG), undefined);
  assert.equal(resolveChannelPoint(LEGACY, null), undefined);
  assert.equal(resolveChannelPoint(LEGACY, undefined), undefined);
  // Resolving never mutates the channel config.
  assert.equal(JSON.stringify(LEGACY), before);
});

test('channels: a pointKey naming a catalog point resolves to that point', () => {
  const point = findPoint('mixer.mic.main.gain')!;
  const key = `o${point.objectAddress}.p${point.paramId}`;
  const resolved = resolveChannelPoint({ ...LEGACY, pointKey: key }, CATALOG);
  assert.ok(resolved);
  assert.equal(resolved.key, key);
  assert.equal(resolved.objectAddress, point.objectAddress);
  assert.equal(resolved.paramId, point.paramId);
  assert.equal(resolved.zone, point.zone);
});

test('channels: a pointKey that is unknown, or only an alias, resolves to nothing', () => {
  assert.equal(resolveChannelPoint({ ...LEGACY, pointKey: 'o1.p1' }, CATALOG), undefined);
  // Aliases are a lookup feature of the catalog; a channel pointKey must be a raw key.
  assert.equal(resolveChannelPoint({ ...LEGACY, pointKey: 'sakasti.gain' }, CATALOG), undefined);
});
