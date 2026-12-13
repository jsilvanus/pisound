import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/server.js';
import { SoundManager } from '../src/manager.js';
import { buildDriftReport, type DriftReport } from '../src/dsp/discovery/drift.js';
import { buildEffectiveCatalog, type BasePoint, type EffectiveCatalog } from '../src/dsp/discovery/labels.js';
import type { CompletedSweep } from '../src/dsp/discovery/sweep.js';
import { DspValueCache } from '../src/dsp/values.js';
import { dbToGainRaw, gainRawToDb } from '../src/dsp/values.js';
import { decodePacket } from '../src/protocol/london-di.js';

const JSON_HEADERS = { 'content-type': 'application/json' };

function base(partial: Partial<BasePoint> & Pick<BasePoint, 'key' | 'objectAddress' | 'paramId' | 'kind'>): BasePoint {
  return {
    slug: `${partial.key}`,
    objectName: partial.objectAddress === 260 ? 'Mic Mixer' : 'Card',
    group: 'Channel 3',
    name: 'Value',
    defaultLabel: `Label ${partial.key}`,
    unit: null,
    min: null,
    max: null,
    designValue: null,
    subscribable: true,
    verified: true,
    ...partial,
  };
}

const GAIN_DESIGN = dbToGainRaw(0);
const GAIN_LIVE = dbToGainRaw(-6);

/** Synthetic catalog with design values. Same addresses as the watch test catalog, invented names. */
function driftCatalog(extra: { catalogSha256?: string } = {}): EffectiveCatalog {
  const points: BasePoint[] = [
    base({ key: 'o260.p300', objectAddress: 260, paramId: 300, name: 'Gain', kind: 'gain', unit: 'dB', designValue: GAIN_DESIGN }),
    base({ key: 'o260.p301', objectAddress: 260, paramId: 301, name: 'Mute', kind: 'mute', designValue: 0 }),
    base({ key: 'o260.p310', objectAddress: 260, paramId: 310, group: 'Channel 4', name: 'Gain', kind: 'gain', unit: 'dB', designValue: GAIN_DESIGN }),
    base({ key: 'o260.p311', objectAddress: 260, paramId: 311, group: 'Channel 4', name: 'Label', kind: 'string', subscribable: false, designValue: 5 }),
    base({ key: 'o300.p1', objectAddress: 300, paramId: 1, group: '', name: 'Level', kind: 'meter', designValue: 100 }),
    base({ key: 'o400.p2', objectAddress: 400, paramId: 2, group: '', name: 'Time', kind: 'raw', designValue: 7 }),
  ];
  const cat = buildEffectiveCatalog('generated', points, null);
  return { ...cat, ...(extra.catalogSha256 !== undefined ? { catalogSha256: extra.catalogSha256 } : {}) };
}

const SWEEP: CompletedSweep = {
  id: 'job-1',
  finishedAt: '2026-12-13T10:00:00.000Z',
  selection: { all: true },
  confirmed: ['o260.p300', 'o260.p301', 'o260.p310', 'o260.p311', 'o300.p1'],
  unconfirmed: ['o400.p2', 'o999.p1'],
};

/** Cache with live values: gain differs, mute left on, the mic 4 gain matches, meter differs (must be skipped). */
function seededCache(): DspValueCache {
  const cache = new DspValueCache();
  cache.setRaw(260, 300, GAIN_LIVE, '2026-12-13T10:00:00.000Z', 'sweep');
  cache.setRaw(260, 301, 1);
  cache.setRaw(260, 310, GAIN_DESIGN);
  cache.setRaw(260, 311, 6);
  cache.setRaw(300, 1, 200);
  return cache;
}

test('drift: no sweep yet gives state no_sweep with a hint and empty lists', () => {
  const report = buildDriftReport(driftCatalog(), undefined, new DspValueCache());
  assert.equal(report.state, 'no_sweep');
  assert.match(report.hint ?? '', /POST \/api\/v1\/dsp\/sweep/);
  assert.equal(report.sweepAt, null);
  assert.equal(report.sweepId, null);
  assert.deepEqual(report.unconfirmed, []);
  assert.deepEqual(report.differing, []);
});

test('drift: unconfirmed points are listed with their names', () => {
  const report = buildDriftReport(driftCatalog(), SWEEP, seededCache());
  assert.equal(report.state, 'ok');
  assert.equal(report.sweepAt, '2026-12-13T10:00:00.000Z');
  assert.deepEqual(report.unconfirmed, [{ key: 'o400.p2', label: 'Label o400.p2', objectAddress: 400 }]);
  assert.ok(report.warnings.some((w) => /no longer in the catalog/.test(w)), 'a swept key missing from the catalog is a warning');
});

test('drift: differing points carry raw and decoded values; notable ones come first', () => {
  const report = buildDriftReport(driftCatalog(), SWEEP, seededCache());
  assert.deepEqual(
    report.differing.map((d) => [d.key, d.notable]),
    [
      ['o260.p300', true],
      ['o260.p301', true],
    ],
  );
  const mute = report.differing[1]!;
  assert.equal(mute.designValue, 0);
  assert.equal(mute.liveValue, 1);
  assert.deepEqual(mute.decoded, { design: false, live: true, unit: null });
  const gain = report.differing[0]!;
  assert.equal(gain.designValue, GAIN_DESIGN);
  assert.equal(gain.liveValue, GAIN_LIVE);
  assert.equal(gain.decoded.design, gainRawToDb(GAIN_DESIGN));
  assert.equal(gain.decoded.live, gainRawToDb(GAIN_LIVE));
  assert.equal(gain.decoded.unit, 'dB');
});

test('drift: meters, string parameters and points without a cached value are skipped, not differing', () => {
  const cache = seededCache();
  const report = buildDriftReport(driftCatalog(), SWEEP, cache);
  const keys = report.differing.map((d) => d.key);
  assert.equal(keys.includes('o300.p1'), false, 'meter is volatile and skipped even though it differs');
  assert.equal(keys.includes('o260.p311'), false, 'string parameter is skipped');
  assert.equal(keys.includes('o260.p310'), false, 'equal values are not differing');

  const empty = buildDriftReport(driftCatalog(), SWEEP, new DspValueCache());
  assert.deepEqual(empty.differing, [], 'a confirmed point with no cached value is not compared');
});

test('drift: counts match the lists; confirmed counts every confirmed point in scope', () => {
  const report = buildDriftReport(driftCatalog(), SWEEP, seededCache());
  assert.deepEqual(report.counts, { unconfirmed: 1, confirmed: 5, differing: 2, notable: 2 });
});

test('drift: objectAddress limits every list to that object', () => {
  const report = buildDriftReport(driftCatalog(), SWEEP, seededCache(), { objectAddress: 260 });
  assert.equal(report.objectAddress, 260);
  assert.deepEqual(report.unconfirmed, []);
  assert.deepEqual(report.counts, { unconfirmed: 0, confirmed: 4, differing: 2, notable: 2 });
  const other = buildDriftReport(driftCatalog(), SWEEP, seededCache(), { objectAddress: 400 });
  assert.equal(other.unconfirmed.length, 1);
  assert.deepEqual(other.differing, []);
});

test('drift: a non-notable kind that differs is listed but not flagged', () => {
  const cache = new DspValueCache();
  cache.setRaw(400, 2, 9);
  const report = buildDriftReport(driftCatalog(), { ...SWEEP, confirmed: ['o400.p2'], unconfirmed: [] }, cache);
  assert.equal(report.differing.length, 1);
  assert.equal(report.differing[0]!.notable, false);
});

test('drift: catalogStale compares the design file hash with the catalog source hash; false when no design hash', () => {
  const stale = buildDriftReport(driftCatalog({ catalogSha256: 'bbb' }), SWEEP, seededCache(), { designFileSha256: 'aaa' });
  assert.equal(stale.catalogStale, true);
  assert.equal(stale.designFileSha256, 'aaa');
  assert.equal(stale.catalogSha256, 'bbb');

  const fresh = buildDriftReport(driftCatalog({ catalogSha256: 'aaa' }), SWEEP, seededCache(), { designFileSha256: 'aaa' });
  assert.equal(fresh.catalogStale, false);

  const unset = buildDriftReport(driftCatalog({ catalogSha256: 'bbb' }), SWEEP, seededCache());
  assert.equal(unset.catalogStale, false, 'no design path: not stale');
  assert.equal(unset.designFileSha256, null);
});

// ---- HTTP and manager (simulator) ----

interface Sent {
  type: number;
}

/** Records every packet the simulator is asked to write, then passes it on. */
function recordSimulator(manager: SoundManager): Sent[] {
  const sw = (manager as unknown as { soundweb: { send: (p: Buffer) => boolean } }).soundweb;
  const original = sw.send.bind(sw);
  const sent: Sent[] = [];
  sw.send = (packet: Buffer) => {
    const body = decodePacket(packet);
    assert.ok(body, 'every packet must have a valid checksum');
    sent.push({ type: body[0]! });
    return original(packet);
  };
  return sent;
}

async function pollJob(app: ReturnType<typeof createServer>['app'], id: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const res = await app.inject({ method: 'GET', url: `/api/v1/dsp/sweep/${id}` });
    if ((res.json() as { state: string }).state !== 'running') return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('sweep did not finish');
}

test('drift HTTP: no sweep yet answers state no_sweep and sends nothing', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, effectiveCatalog: driftCatalog() });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  try {
    const sent = recordSimulator(manager);
    const res = await app.inject({ method: 'GET', url: '/api/v1/dsp/drift' });
    assert.equal(res.statusCode, 200);
    const report = res.json() as DriftReport;
    assert.equal(report.state, 'no_sweep');
    assert.equal(sent.length, 0, 'drift is read only: no packet is written');
  } finally {
    await stop();
  }
});

test('drift HTTP: after a sweep, live values that differ from the design are reported; no packet is written', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, effectiveCatalog: driftCatalog() });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  try {
    const post = await app.inject({ method: 'POST', url: '/api/v1/dsp/sweep', headers: JSON_HEADERS, payload: JSON.stringify({ object: 260 }) });
    const { id } = post.json() as { id: string };
    await pollJob(app, id);

    // Seed the live values the sweep would have read: mic 3 muted, mic 3 gain at -6 dB, mic 4 gain at design.
    const cache = manager.getDspCache();
    cache.setRaw(260, 301, 1, undefined, 'sweep');
    cache.setRaw(260, 300, GAIN_LIVE, undefined, 'sweep');
    cache.setRaw(260, 310, GAIN_DESIGN, undefined, 'sweep');

    const sent = recordSimulator(manager);
    const res = await app.inject({ method: 'GET', url: '/api/v1/dsp/drift' });
    assert.equal(res.statusCode, 200);
    const report = res.json() as DriftReport;
    assert.equal(report.state, 'ok');
    assert.equal(report.sweepId, id, 'the report is about the last completed sweep');
    assert.ok(report.sweepAt);
    const muted = report.differing.find((d) => d.key === 'o260.p301');
    assert.ok(muted, 'the muted mic is reported');
    assert.equal(muted.notable, true);
    assert.equal(report.differing.some((d) => d.key === 'o260.p310'), false);
    assert.equal(sent.length, 0, 'GET /dsp/drift never writes to the simulator');

    const scoped = (await app.inject({ method: 'GET', url: '/api/v1/dsp/drift?objectAddress=400' })).json() as DriftReport;
    assert.deepEqual(scoped.differing, []);
    assert.equal(scoped.objectAddress, 400);
  } finally {
    await stop();
  }
});

test('drift HTTP: objectAddress must be an integer address', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, effectiveCatalog: driftCatalog() });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  try {
    for (const bad of ['abc', '-1', '16777216', '1.5']) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/dsp/drift?objectAddress=${bad}` });
      assert.equal(res.statusCode, 400, bad);
      assert.equal((res.json() as { error: string }).error, 'bad_object_address');
    }
  } finally {
    await stop();
  }
});

test('drift HTTP: catalogStale follows PISOUND_DSP_DESIGN_PATH; a missing design file is a warning, not an error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pisound-drift-'));
  const designPath = join(dir, 'design.device');
  const previous = process.env.PISOUND_DSP_DESIGN_PATH;
  try {
    const bytes = Buffer.from('<Design>synthetic</Design>');
    await writeFile(designPath, bytes);
    const sha = createHash('sha256').update(bytes).digest('hex');

    process.env.PISOUND_DSP_DESIGN_PATH = designPath;
    const stale = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, effectiveCatalog: driftCatalog({ catalogSha256: 'old' }) });
    const s1 = createServer({ manager: stale, enableTelemetry: false });
    try {
      const report = (await s1.app.inject({ method: 'GET', url: '/api/v1/dsp/drift' })).json() as DriftReport;
      assert.equal(report.catalogStale, true);
      assert.equal(report.designFileSha256, sha);
    } finally {
      await s1.stop();
    }

    const fresh = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, effectiveCatalog: driftCatalog({ catalogSha256: sha }) });
    const s2 = createServer({ manager: fresh, enableTelemetry: false });
    try {
      const report = (await s2.app.inject({ method: 'GET', url: '/api/v1/dsp/drift' })).json() as DriftReport;
      assert.equal(report.catalogStale, false);
    } finally {
      await s2.stop();
    }

    process.env.PISOUND_DSP_DESIGN_PATH = join(dir, 'missing.device');
    const missing = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false, effectiveCatalog: driftCatalog({ catalogSha256: sha }) });
    const s3 = createServer({ manager: missing, enableTelemetry: false });
    try {
      const res = await s3.app.inject({ method: 'GET', url: '/api/v1/dsp/drift' });
      assert.equal(res.statusCode, 200);
      const report = res.json() as DriftReport;
      assert.equal(report.catalogStale, false);
      assert.equal(report.designFileSha256, null);
      assert.ok(report.warnings.some((w) => /design file not found/.test(w)));
    } finally {
      await s3.stop();
    }
  } finally {
    if (previous === undefined) delete process.env.PISOUND_DSP_DESIGN_PATH;
    else process.env.PISOUND_DSP_DESIGN_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
