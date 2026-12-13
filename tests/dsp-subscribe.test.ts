import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { SoundManager } from '../src/manager.js';
import { DSP_POINTS, findPoint, objectIdBytes, type DspPoint } from '../src/dsp/points.js';
import { DspValueCache } from '../src/dsp/values.js';
import { SoundwebSimulator } from '../src/soundweb/simulator.js';
import {
  buildSetGainPercentPacket,
  buildSetMutePacket,
  buildSubscribePercentPacket,
  buildSubscribeStatePacket,
  decodePacket,
  ETX,
  STX,
} from '../src/protocol/london-di.js';

const FORBIDDEN_FOR_DSP_POINTS = [0x88, 0x8b, 0x8c, 0x8d, 0x91];
const ROUTER_OBJECT = 334; // P71 router crosspoints
/**
 * The Striimi master fader (obj 334, param 17920) is also subscribed by the legacy subscribeLiveDspState()
 * with SUBSCRIBE PERCENT to track its level. That is not a DSP catalog subscription, so it is exempt here.
 */
const STRIIMI_MASTER_PERCENT_KEY = '334:17920';

/** Minimal loopback soundweb: accepts connections on 127.0.0.1 and records every byte received. */
interface FakeSoundweb {
  port: number;
  received: Buffer[];
  close: () => Promise<void>;
}

async function startFakeSoundweb(): Promise<FakeSoundweb> {
  const received: Buffer[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('data', (chunk) => received.push(chunk));
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

/** Splits a byte stream into STX..ETX frames and returns the decoded bodies (checksum verified). */
function decodeFrames(stream: Buffer): Buffer[] {
  const bodies: Buffer[] = [];
  let pos = 0;
  while (true) {
    const start = stream.indexOf(STX, pos);
    if (start === -1) break;
    const end = stream.indexOf(ETX, start + 1);
    if (end === -1) break;
    const body = decodePacket(stream.subarray(start, end + 1));
    assert.ok(body, 'every packet must have a valid checksum');
    bodies.push(body);
    pos = end + 1;
  }
  return bodies;
}

function objectOf(body: Buffer): number {
  return body.readUIntBE(4, 3);
}

function keyOf(objectAddress: number, paramId: number): string {
  return `${objectAddress}:${paramId}`;
}

async function waitForSettled(fake: FakeSoundweb, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastLen = -1;
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    const len = fake.received.reduce((n, c) => n + c.length, 0);
    if (len !== lastLen) {
      lastLen = len;
      stableSince = Date.now();
    } else if (len > 0 && Date.now() - stableSince >= 200) {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting for DSP subscriptions to arrive');
}

/** Sets env vars, connects a production manager to a loopback fake, and returns every decoded packet it sent. */
async function connectAndCollect(env: Record<string, string | undefined>): Promise<Buffer[]> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(env)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const fake = await startFakeSoundweb();
  const manager = new SoundManager({ mode: 'production', host: '127.0.0.1', port: fake.port, enableAutoPiLoop: false });
  try {
    await waitForSettled(fake);
    return decodeFrames(Buffer.concat(fake.received));
  } finally {
    manager.close();
    await fake.close();
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const METERS_OFF = { PISOUND_DSP_METERS: undefined, PISOUND_DSP_METER_MS: undefined };

test('dsp subscribe: connecting sends only SUBSCRIBE / SUBSCRIBE PERCENT to DSP catalog points', async () => {
  const packets = await connectAndCollect(METERS_OFF);
  const dspObjects = new Set(DSP_POINTS.map((p) => p.objectAddress));
  const dspPackets = packets.filter((b) => dspObjects.has(objectOf(b)));

  assert.ok(dspPackets.length > 0, 'expected packets addressed to DSP catalog objects');
  const types = new Set(dspPackets.map((b) => b[0]));
  for (const t of FORBIDDEN_FOR_DSP_POINTS) {
    assert.ok(!types.has(t), `unexpected message type 0x${t.toString(16)} sent to a DSP object`);
  }
  for (const t of types) {
    assert.ok(t === 0x89 || t === 0x8e, `unexpected message type 0x${t.toString(16)}`);
  }

  // Every non-meter catalog point gets a raw SUBSCRIBE; all except the P71 router (obj 334) also get SUBSCRIBE PERCENT.
  const raw = new Set(dspPackets.filter((b) => b[0] === 0x89).map((b) => keyOf(objectOf(b), b.readUInt16BE(7))));
  const pct = new Set(dspPackets.filter((b) => b[0] === 0x8e).map((b) => keyOf(objectOf(b), b.readUInt16BE(7))));
  for (const p of DSP_POINTS.filter((p) => p.kind !== 'meter')) {
    const k = keyOf(p.objectAddress, p.paramId);
    assert.ok(raw.has(k), `missing SUBSCRIBE for ${p.id}`);
    if (p.objectAddress === ROUTER_OBJECT) {
      if (k !== STRIIMI_MASTER_PERCENT_KEY) assert.ok(!pct.has(k), `router crosspoint ${p.id} must be raw-only`);
    } else {
      assert.ok(pct.has(k), `missing SUBSCRIBE PERCENT for ${p.id}`);
    }
  }
});

test('dsp subscribe: router crosspoints (obj 334) get raw SUBSCRIBE only, no SUBSCRIBE PERCENT', async () => {
  const packets = await connectAndCollect(METERS_OFF);
  const routerPackets = packets.filter(
    (b) => objectOf(b) === ROUTER_OBJECT && keyOf(objectOf(b), b.readUInt16BE(7)) !== STRIIMI_MASTER_PERCENT_KEY,
  );
  assert.ok(routerPackets.length > 0, 'expected router crosspoint subscriptions');
  assert.ok(routerPackets.every((b) => b[0] === 0x89), 'router crosspoints must all be raw SUBSCRIBE (0x89)');
});

test('dsp subscribe: PISOUND_DSP_READ=0 sends no DSP point subscriptions', async () => {
  const saved = process.env.PISOUND_DSP_READ;
  process.env.PISOUND_DSP_READ = '0';
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  const sent: Buffer[] = [];
  (manager as unknown as { soundweb: { send: (p: Buffer) => void } }).soundweb.send = (p: Buffer) => sent.push(p);
  try {
    await manager.refreshDspSubscriptions();
    assert.equal(sent.length, 0, 'PISOUND_DSP_READ=0 must send nothing from the subscription plan');
  } finally {
    manager.close();
    if (saved === undefined) delete process.env.PISOUND_DSP_READ;
    else process.env.PISOUND_DSP_READ = saved;
  }
});

test('dsp subscribe: meters are not subscribed by default', async () => {
  const packets = await connectAndCollect(METERS_OFF);
  const meterKeys = new Set(DSP_POINTS.filter((p) => p.kind === 'meter').map((p) => keyOf(p.objectAddress, p.paramId)));
  assert.ok(meterKeys.size > 0);
  const hit = packets.filter((b) => meterKeys.has(keyOf(objectOf(b), b.readUInt16BE(7))));
  assert.equal(hit.length, 0, 'no packet may target a meter point when PISOUND_DSP_METERS is unset');
});

test('dsp subscribe: PISOUND_DSP_METERS=1 subscribes meters raw-only at PISOUND_DSP_METER_MS', async () => {
  const packets = await connectAndCollect({ PISOUND_DSP_METERS: '1', PISOUND_DSP_METER_MS: '250' });
  const meters = DSP_POINTS.filter((p) => p.kind === 'meter');
  assert.ok(meters.length > 0);
  for (const m of meters) {
    const hits = packets.filter((b) => objectOf(b) === m.objectAddress && b.readUInt16BE(7) === m.paramId);
    assert.equal(hits.length, 1, `expected one meter subscription for ${m.id}`);
    assert.equal(hits[0]![0], 0x89, `meter ${m.id} must use raw SUBSCRIBE only`);
    assert.equal(hits[0]!.readUInt32BE(9), 250, `meter ${m.id} must use the PISOUND_DSP_METER_MS rate`);
  }
  const meterKeys = new Set(meters.map((p) => keyOf(p.objectAddress, p.paramId)));
  const percentToMeters = packets.filter((b) => b[0] === 0x8e && meterKeys.has(keyOf(objectOf(b), b.readUInt16BE(7))));
  assert.equal(percentToMeters.length, 0, 'meters must not get SUBSCRIBE PERCENT');
});

test('dsp subscribe: simulator answers subscriptions and the reply lands in the cache', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  try {
    const emitted: string[] = [];
    manager.on('dsp_value', (item: { pointId: string }) => emitted.push(item.pointId));

    await manager.refreshDspSubscriptions();

    const cache = manager.getDspCache();
    const mute = findPoint('sakasti.mute') as DspPoint;
    const entry = cache.get(mute);
    assert.equal(entry?.raw, 0, 'simulator default for an unwritten mute is 0');
    assert.equal(cache.item(mute)?.value, false);
    assert.ok(emitted.includes('sakasti.mute'), 'dsp_value must be emitted for the reply');
  } finally {
    manager.close();
  }
});

test('dsp subscribe: simulator keeps SET / SET PERCENT values and replies with them', () => {
  const sim = new SoundwebSimulator();
  const cache = new DspValueCache();
  sim.on('message', (body: Buffer) => cache.applyLondonDiMessage(body));

  const mute = findPoint('sakasti.mute') as DspPoint;
  const muteObj = Buffer.from(objectIdBytes(mute.objectAddress));
  sim.send(buildSetMutePacket(mute.paramId, true, 1, muteObj));
  sim.send(buildSubscribeStatePacket(mute.paramId, 100, 1, muteObj));
  assert.equal(cache.get(mute)?.raw, 1);
  assert.equal(cache.item(mute)?.value, true);

  const gain = findPoint('sakasti.gain') as DspPoint;
  const gainObj = Buffer.from(objectIdBytes(gain.objectAddress));
  sim.send(buildSetGainPercentPacket(gain.paramId, 50, 1, gainObj));
  sim.send(buildSubscribePercentPacket(gain.paramId, 100, 1, gainObj));
  assert.equal(cache.get(gain)?.percent, 50);
});
