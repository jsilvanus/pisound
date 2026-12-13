import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';
import { SoundManager } from '../src/manager.js';
import { SoundwebSimulator } from '../src/soundweb/simulator.js';
import { buildEffectiveCatalog, type BasePoint, type EffectiveCatalog, type LabelLayer } from '../src/dsp/discovery/labels.js';
import { decodePacket } from '../src/protocol/london-di.js';
import { dbToGainRaw } from '../src/dsp/values.js';
import { watchTestCatalog } from './watch-catalog.js';

/**
 * B11: generic point writes. Synthetic catalog only (invented names). Every test here proposes through
 * the HTTP routes; packets are counted with a spy on the simulator send.
 */

/** Label layer for the synthetic catalog. Points not listed here are unlabelled. */
const LABELS: LabelLayer = {
  points: {
    'o260.p300': { label: 'Channel 3 gain', zone: 'pa', aliases: ['mixer.ch3.gain'], editable: true },
    // Labelled editable, no zone: the zone defaults to pa, so it needs two confirmations.
    'o260.p301': { editable: true },
    // Labelled editable, but the kinds below are never writable.
    'o260.p311': { label: 'Channel 4 label', zone: 'pa', editable: true },
    'o300.p1': { label: 'Card level', zone: 'meter', editable: true },
    'o400.p2': { label: 'Delay time', zone: 'pa', editable: true },
  },
  objects: {},
};

function harness(catalog: EffectiveCatalog, mode: 'off' | 'confirm' = 'confirm') {
  const manager = new SoundManager({
    mode: 'simulation',
    enableAutoPiLoop: false,
    dspWriteMode: mode,
    dspSoftMode: mode,
    effectiveCatalog: catalog,
  });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  return { manager, app, stop };
}

/** Sets `editable` per point in the watch config, as admin. Editable is the only field, so nothing subscribes. */
async function setEditable(manager: SoundManager, entries: Array<{ point: string; editable: boolean }>): Promise<void> {
  await manager.setWatch(
    { entries: entries.map((e) => ({ target: { point: e.point }, editable: e.editable })) },
    { role: 'admin' },
  );
}

function fields(packet: Buffer) {
  const body = decodePacket(packet);
  assert.ok(body, 'packet must decode with a valid checksum');
  return {
    objectId: body.readUIntBE(4, 3),
    paramId: body.readUInt16BE(7),
    raw: body.readInt32BE(9),
  };
}

test('unlabelled-zone point is zone pa: two confirmations, nothing sent before the final step', async (t) => {
  const { manager, app, stop } = harness(watchTestCatalog(LABELS));
  try {
    await setEditable(manager, [{ point: 'o260.p301', editable: true }]);
    const spy = t.mock.method(SoundwebSimulator.prototype, 'send');

    const res = await app.inject({ method: 'POST', url: '/api/v1/dsp/points/mic-mixer.ch3.mute', payload: { value: true } });
    assert.equal(res.statusCode, 202);
    const p = res.json().proposal;
    assert.deepEqual(p.zones, ['pa']);
    assert.equal(p.requiresDoubleConfirmation, true);
    assert.equal(p.requiredConfirmations, 2);
    assert.match(p.restatement, /^SALI\/PA CHANGE — /);
    assert.equal(spy.mock.callCount(), 0, 'proposing must not send');

    const step1 = await app.inject({
      method: 'POST',
      url: `/api/v1/dsp/changes/${p.changeId}/confirm`,
      payload: { step: 1 },
    });
    assert.equal(step1.statusCode, 200);
    assert.equal(spy.mock.callCount(), 0, 'the first confirmation must not send');

    const step2 = await app.inject({
      method: 'POST',
      url: `/api/v1/dsp/changes/${p.changeId}/confirm`,
      payload: { step: 2, restatementHash: p.restatementHash },
    });
    assert.equal(step2.statusCode, 200);
    assert.equal(spy.mock.callCount(), 1);
    assert.deepEqual(fields(spy.mock.calls[0]!.arguments[0] as Buffer), { objectId: 260, paramId: 301, raw: 1 });
  } finally {
    await stop();
  }
});

test('aliases and raw keys resolve to the same point; the proposal names the canonical id', async (t) => {
  const { manager, app, stop } = harness(watchTestCatalog(LABELS));
  try {
    await setEditable(manager, [{ point: 'o260.p300', editable: true }]);
    t.mock.method(SoundwebSimulator.prototype, 'send');
    for (const id of ['mixer.ch3.gain', 'o260.p300', 'mic-mixer.ch3.gain']) {
      const res = await app.inject({ method: 'POST', url: `/api/v1/dsp/points/${id}`, payload: { value: -6 } });
      assert.equal(res.statusCode, 202, id);
      assert.equal(res.json().proposal.items[0].pointId, 'mic-mixer.ch3.gain', id);
      assert.equal(res.json().proposal.items[0].zone, 'pa', id);
    }
  } finally {
    await stop();
  }
});

test('not_editable (403): unlabelled points, watch-default-deny, and kinds that are never writable', async (t) => {
  const { manager, app, stop } = harness(watchTestCatalog(LABELS));
  try {
    // Watch says editable for everything below, so only the label layer or the kind can refuse.
    await setEditable(manager, [
      { point: 'o260.p300', editable: true },
      { point: 'o260.p311', editable: true },
      { point: 'o300.p1', editable: true },
      { point: 'o400.p2', editable: true },
    ]);
    t.mock.method(SoundwebSimulator.prototype, 'send');
    const refused: Array<[string, number | boolean]> = [
      ['mic-mixer.ch4.gain', -6], // no label entry: unlabelled, not editable
      ['mic-mixer.ch4.label', true], // string kind (and labelled editable)
      ['card.level', -6], // meter kind
      ['delay.time', 1], // raw kind
    ];
    for (const [id, value] of refused) {
      const res = await app.inject({ method: 'POST', url: `/api/v1/dsp/points/${id}`, payload: { value } });
      assert.equal(res.statusCode, 403, id);
      assert.equal(res.json().error, 'not_editable', id);
    }

    // No watch entry at all: default deny for a labelled, editable point.
    await setEditable(manager, [{ point: 'o260.p300', editable: false }]);
    const denied = await app.inject({ method: 'POST', url: '/api/v1/dsp/points/mixer.ch3.gain', payload: { value: -6 } });
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().error, 'not_editable');
  } finally {
    await stop();
  }
});

test('watch editable=false refuses a point even when the label layer says editable', async (t) => {
  const { manager, app, stop } = harness(watchTestCatalog(LABELS));
  try {
    await setEditable(manager, [
      { point: 'o260.p300', editable: false },
      { point: 'o260.p301', editable: true },
    ]);
    t.mock.method(SoundwebSimulator.prototype, 'send');
    const refused = await app.inject({ method: 'POST', url: '/api/v1/dsp/points/mic-mixer.ch3.gain', payload: { value: -6 } });
    assert.equal(refused.statusCode, 403);
    assert.equal(refused.json().error, 'not_editable');
    // Control: the same label layer with watch editable=true is accepted.
    const accepted = await app.inject({ method: 'POST', url: '/api/v1/dsp/points/mic-mixer.ch3.mute', payload: { value: true } });
    assert.equal(accepted.statusCode, 202);
  } finally {
    await stop();
  }
});

test('values are range checked: fixed range, then the design min/max from the catalog', async (t) => {
  const base: BasePoint = {
    key: 'o500.p1',
    slug: 'test.gain',
    objectAddress: 500,
    objectName: 'Test',
    paramId: 1,
    group: '',
    name: 'Gain',
    defaultLabel: 'Test Gain',
    kind: 'gain',
    unit: 'dB',
    min: dbToGainRaw(-40),
    max: dbToGainRaw(0),
    designValue: null,
    subscribable: true,
    verified: true,
  };
  const catalog = buildEffectiveCatalog('generated', [base], { points: { 'o500.p1': { zone: 'sakasti', editable: true } }, objects: {} });
  const { manager, app, stop } = harness(catalog);
  try {
    await setEditable(manager, [{ point: 'test.gain', editable: true }]);
    t.mock.method(SoundwebSimulator.prototype, 'send');
    const post = (value: unknown) => app.inject({ method: 'POST', url: '/api/v1/dsp/points/test.gain', payload: { value } });

    assert.equal((await post(-10)).statusCode, 202);
    for (const value of [3, -60, 50]) {
      const res = await post(value);
      assert.equal(res.statusCode, 400, String(value));
      assert.equal(res.json().error, 'out_of_range', String(value));
    }
    const notNumber = await post(true);
    assert.equal(notNumber.statusCode, 400);
    assert.equal(notNumber.json().error, 'bad_value');
  } finally {
    await stop();
  }
});

test('hard gate off: every generic propose is refused with 403 dsp_write_disabled and nothing is sent', async (t) => {
  const { manager, app, stop } = harness(watchTestCatalog(LABELS), 'off');
  try {
    await setEditable(manager, [{ point: 'o260.p300', editable: true }]);
    const spy = t.mock.method(SoundwebSimulator.prototype, 'send');
    const res = await app.inject({ method: 'POST', url: '/api/v1/dsp/points/mixer.ch3.gain', payload: { value: -6 } });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, 'dsp_write_disabled');
    assert.equal(spy.mock.callCount(), 0);
  } finally {
    await stop();
  }
});

test('unknown point id is 404 unknown_point; a body without a value is 400', async (t) => {
  const { app, stop } = harness(watchTestCatalog(LABELS));
  try {
    t.mock.method(SoundwebSimulator.prototype, 'send');
    const unknown = await app.inject({ method: 'POST', url: '/api/v1/dsp/points/no.such.point', payload: { value: -6 } });
    assert.equal(unknown.statusCode, 404);
    assert.equal(unknown.json().error, 'unknown_point');
    const noValue = await app.inject({ method: 'POST', url: '/api/v1/dsp/points/mixer.ch3.gain', payload: {} });
    assert.equal(noValue.statusCode, 400);
  } finally {
    await stop();
  }
});

test('CLI `pisound dsp set <id> <value>` proposes only: one POST to the points route, prints the confirm steps, never confirms', async () => {
  const { createServer: createHttp } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { dirname, resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

  const calls: Array<{ method: string; url: string; body: string }> = [];
  const server = createHttp((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      calls.push({ method: req.method ?? '', url: req.url ?? '', body });
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          status: 'pending',
          proposal: {
            changeId: 'chg-123',
            zones: ['pa'],
            requiresDoubleConfirmation: true,
            requiredConfirmations: 2,
            confirmationsDone: 0,
            expiresAt: '2026-12-13T10:05:00.000Z',
            restatement: 'SALI/PA CHANGE — Channel 3 gain: unknown → -6 dB',
            restatementHash: 'abcdef0123456789',
          },
        }),
      );
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const child = spawn(process.execPath, ['--import', 'tsx', resolve(root, 'src', 'cli.ts'), 'dsp', 'set', 'mic-mixer.ch3.gain', '-6'], {
      cwd: root,
      env: { ...process.env, PISOUND_API_URL: url, NO_COLOR: '1' },
    });
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (out += c.toString('utf8')));
    const code = await new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
    assert.equal(code, 0, out);
    assert.equal(calls.length, 1, 'exactly one request');
    assert.equal(calls[0]?.method, 'POST');
    assert.equal(calls[0]?.url, '/api/v1/dsp/points/mic-mixer.ch3.gain');
    assert.deepEqual(JSON.parse(calls[0]?.body ?? '{}'), { value: -6 });
    assert.match(out, /NOT applied yet/);
    assert.match(out, /pisound dsp confirm chg-123 --step 1/);
    assert.match(out, /pisound dsp confirm chg-123 --step 2 --hash abcdef0123456789/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
