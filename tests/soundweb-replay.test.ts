/**
 * Replay tests for the receive path (no hardware). A fake DSP sends frames over a real TCP socket,
 * split into arbitrary chunks, with values that contain every special byte, and the tests check
 * that each reply reaches the message listener and the value cache. Frames built with the
 * encoder are the same bytes the BLU-100 sends (STX, escaped body, XOR checksum, ETX).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { SoundwebClient } from '../src/soundweb/client.js';
import { SoundManager } from '../src/manager.js';
import {
  encodePacket,
  decodePacket,
  MSG_SET,
  MSG_SUBSCRIBE,
  MSG_UNSUBSCRIBE,
  STX,
  ETX,
  ACK,
  NAK,
} from '../src/protocol/london-di.js';
import { watchTestCatalog } from './watch-catalog.js';

const SPECIAL = [0x02, 0x03, 0x06, 0x15, 0x1b];

/** A SET (0x88) reply body for one parameter, as the DSP sends it after a SUBSCRIBE. */
function setBody(objectAddress: number, paramId: number, value: number, node = 1): Buffer {
  const body = Buffer.alloc(13);
  body[0] = MSG_SET;
  body.writeUInt16BE(node, 1);
  body[3] = 0x03;
  body[4] = (objectAddress >>> 16) & 0xff;
  body[5] = (objectAddress >>> 8) & 0xff;
  body[6] = objectAddress & 0xff;
  body.writeUInt16BE(paramId, 7);
  body.writeInt32BE(value, 9);
  return body;
}

/** A value whose four bytes all include special characters, to exercise escaping. */
const SPECIAL_VALUE = 0x02030615;

/** Starts a TCP server; `onConnect` gets the socket. Resolves with the port and a close function. */
function listen(onConnect: (sock: net.Socket) => void): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = net.createServer(onConnect);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

/** Writes bytes in chunks of the given sizes, cycling through `sizes`, with a tick between writes. */
async function writeChunked(sock: net.Socket, bytes: Buffer, sizes: number[]): Promise<void> {
  let i = 0;
  let k = 0;
  while (i < bytes.length) {
    const n = sizes[k % sizes.length]!;
    k += 1;
    sock.write(bytes.subarray(i, i + n));
    i += n;
    await new Promise((r) => setImmediate(r));
  }
}

function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = (): void => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('timed out'));
      setTimeout(tick, 5);
    };
    tick();
  });
}

/** A client connected to a server that sends `frames` (as raw bytes) once it is connected. */
async function clientWithReplay(
  chunkSizes: number[],
  frames: Buffer,
): Promise<{ client: SoundwebClient; bodies: Buffer[]; close: () => Promise<void> }> {
  const srv = await listen((sock) => {
    sock.on('error', () => undefined);
    void writeChunked(sock, frames, chunkSizes);
  });
  const client = new SoundwebClient({ host: '127.0.0.1', port: srv.port, reconnectIntervalMs: 60_000 });
  const bodies: Buffer[] = [];
  client.on('message', (b: Buffer) => bodies.push(b));
  return {
    client,
    bodies,
    close: async () => {
      client.destroy();
      await srv.close();
    },
  };
}

test('replay: frames split at every chunk size decode to the same values, special bytes included', async () => {
  const values = [SPECIAL_VALUE, -50000, 0, 1, 3000000, -600000];
  const frames = Buffer.concat(values.map((v, i) => encodePacket(setBody(260, 300 + i, v))));
  for (const sizes of [[1], [2], [3, 1], [7], [4096]]) {
    const { client, bodies, close } = await clientWithReplay(sizes, frames);
    try {
      await waitFor(() => bodies.length === values.length);
      const got = bodies.map((b) => b.readInt32BE(9));
      assert.deepEqual(got, values, `chunks ${sizes.join(',')}`);
      assert.equal(client.corruptCount, 0);
    } finally {
      await close();
    }
  }
});

test('replay: ACK and NAK bytes between frames do not cost a reply', async () => {
  const a = encodePacket(setBody(334, 1536, SPECIAL_VALUE));
  const b = encodePacket(setBody(334, 1537, 42));
  const frames = Buffer.concat([Buffer.from([ACK, NAK]), a, Buffer.from([ACK]), b]);
  const { client, bodies, close } = await clientWithReplay([5], frames);
  try {
    await waitFor(() => bodies.length === 2);
    assert.equal(bodies[0]!.readUInt16BE(7), 1536);
    assert.equal(bodies[1]!.readInt32BE(9), 42);
    assert.equal(client.restartCount, 0);
  } finally {
    await close();
  }
});

test('replay: a cut-off frame (stray STX) does not swallow the complete reply after it', async () => {
  // The device starts a frame, is interrupted, and sends a whole frame. Before the fix, the decoder
  // took the stray STX as the start of one frame, so the whole reply was lost.
  const cut = encodePacket(setBody(260, 300, 7)).subarray(0, 6);
  const whole = encodePacket(setBody(260, 301, 1));
  const { client, bodies, close } = await clientWithReplay([3], Buffer.concat([cut, whole]));
  try {
    await waitFor(() => bodies.length === 1);
    assert.equal(bodies[0]!.readUInt16BE(7), 301);
    assert.equal(bodies[0]!.readInt32BE(9), 1);
    assert.equal(client.restartCount, 1);
  } finally {
    await close();
  }
});

test('replay: a cut-off frame containing an ETX-like byte still lets the next reply through', async () => {
  const cut = Buffer.from([STX, 0x88, 0x00, 0x01, 0x03, 0x00, 0x01, 0x04, 0x00, 0x00, 0x00, ETX]);
  const whole = encodePacket(setBody(260, 200, -20000));
  const { bodies, close } = await clientWithReplay([64], Buffer.concat([cut, whole]));
  try {
    await waitFor(() => bodies.length === 1);
    assert.equal(bodies[0]!.readUInt16BE(7), 200);
    assert.equal(bodies[0]!.readInt32BE(9), -20000);
  } finally {
    await close();
  }
});

test('replay: a frame with a bad checksum is counted and does not stop the stream', async () => {
  const good1 = encodePacket(setBody(260, 0, 5));
  const bad = Buffer.from(good1);
  bad[bad.length - 2] = bad[bad.length - 2]! ^ 0x01; // flip the checksum byte
  const good2 = encodePacket(setBody(260, 100, 6));
  const { client, bodies, close } = await clientWithReplay([9], Buffer.concat([good1, bad, good2]));
  try {
    await waitFor(() => bodies.length === 2);
    assert.equal(bodies[0]!.readUInt16BE(7), 0);
    assert.equal(bodies[1]!.readUInt16BE(7), 100);
    assert.equal(client.corruptCount, 1);
    assert.match(client.lastCorruptHex ?? '', /^02/);
  } finally {
    await close();
  }
});

test('replay: every decoded frame round-trips through the encoder for all special-byte values', () => {
  for (const b of SPECIAL) {
    const body = setBody(260, 300, b * 0x01010101);
    assert.deepEqual(decodePacket(encodePacket(body)), body);
  }
});

test('replay: sweep of object 260 confirms every point when the DSP answers asynchronously', async () => {
  // The fake DSP answers each SUBSCRIBE after a random delay, in split chunks, through a real
  // socket, and the manager's receive path stores the values. Sweep must confirm them all.
  const catalog = watchTestCatalog();
  const points = catalog.points.filter((p) => p.objectAddress === 260 && p.subscribable);
  assert.ok(points.length >= 3, 'fixture has object 260 points');

  const unsubscribed = new Set<string>();
  const srv = await listen((sock) => {
    sock.on('error', () => undefined);
    let buf = Buffer.alloc(0);
    let queue: Promise<void> = Promise.resolve();
    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      let s: number;
      while ((s = buf.indexOf(STX)) !== -1) {
        const e = buf.indexOf(ETX, s + 1);
        if (e === -1) break;
        const body = decodePacket(buf.subarray(s, e + 1));
        buf = buf.subarray(e + 1);
        if (!body) continue;
        const key = `${body.readUIntBE(4, 3)}:${body.readUInt16BE(7)}`;
        if (body[0] === MSG_UNSUBSCRIBE) {
          unsubscribed.add(key);
          continue;
        }
        if (body[0] !== MSG_SUBSCRIBE) continue;
        const reply = encodePacket(setBody(260, body.readUInt16BE(7), SPECIAL_VALUE));
        // Replies go out in order on one socket: each one is written in full before the next starts.
        setTimeout(() => {
          queue = queue.then(() => writeChunked(sock, reply, [1, 4, 2]));
        }, Math.floor(Math.random() * 15));
      }
    });
  });

  const manager = new SoundManager({
    mode: 'production',
    host: '127.0.0.1',
    port: srv.port,
    enableAutoPiLoop: false,
    effectiveCatalog: catalog,
    dspWriteMode: 'off',
    dspSoftMode: 'off',
  });
  try {
    await waitFor(() => manager.getSoundwebStatus() === 'connected');
    const { id } = await manager.startDspSweep({ object: 260 });
    await waitFor(() => manager.getDspSweep(id)?.state !== 'running', 5000);
    const job = manager.getDspSweep(id)!;
    assert.equal(job.state, 'done', job.error);
    assert.equal(job.unconfirmed.length, 0, `unconfirmed: ${job.unconfirmed.join(', ')}`);
    assert.equal(job.confirmed, points.length, 'every subscribable point of object 260 is confirmed');
    // Points the subscription manager already holds are read from the cache and not unsubscribed,
    // so only some of the sweep's points show an UNSUBSCRIBE here.
    // The UNSUBSCRIBE bytes may still be in flight when the job is done, so wait for them.
    await waitFor(() => unsubscribed.size >= 1, 2000).catch(() => undefined);
    assert.ok(unsubscribed.size >= 1, 'sweep unsubscribed the points it subscribed');
  } finally {
    manager.close();
    await srv.close();
  }
});
