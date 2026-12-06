import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';
import { SoundManager } from '../src/manager.js';
import { SoundwebSimulator } from '../src/soundweb/simulator.js';
import { DSP_OBJECTS, findPoint, routerOnOffParam } from '../src/dsp/points.js';
import { dbToGainRaw } from '../src/dsp/values.js';

const DSP_GET_ROUTES = [
  '/api/v1/dsp/points',
  '/api/v1/dsp/points?zone=pa',
  '/api/v1/dsp/points?writable=true',
  '/api/v1/dsp/values',
  '/api/v1/dsp/router',
  '/api/v1/dsp/outputs',
  '/api/v1/dsp/sakasti',
  '/api/v1/dsp/inputs/video',
  '/api/v1/dsp/changes',
];

function seedCache(manager: SoundManager): void {
  const cache = manager.getDspCache();
  const at = '2026-12-06T10:00:00.000Z';
  const set = (id: string, raw: number) => {
    const p = findPoint(id);
    if (!p) throw new Error(`no point ${id}`);
    cache.setRaw(p.objectAddress, p.paramId, raw, at);
  };
  for (let i = 1; i <= 14; i++) {
    cache.setRaw(DSP_OBJECTS.routerP71, routerOnOffParam(i, 1), i === 1 ? 1 : 0, at);
  }
  set('main.l.gain', dbToGainRaw(-2));
  set('main.l.mute', 0);
  set('sakasti.gain', dbToGainRaw(-6));
  set('sakasti.mute', 0);
  set('card.c.ch3.gain', dbToGainRaw(0));
  set('card.c.ch3.mute', 0);
}

test('dsp api: every GET route returns 200 with the expected shape', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  seedCache(manager);
  const { app, stop } = createServer({ manager, enableTelemetry: false });

  const points = await app.inject({ method: 'GET', url: '/api/v1/dsp/points' });
  assert.equal(points.statusCode, 200);
  assert.ok(points.json().points.length > 200);

  const pa = await app.inject({ method: 'GET', url: '/api/v1/dsp/points?zone=pa' });
  assert.equal(pa.statusCode, 200);
  assert.ok(pa.json().points.every((p: { zone: string }) => p.zone === 'pa'));

  const writable = await app.inject({ method: 'GET', url: '/api/v1/dsp/points?writable=true' });
  assert.equal(writable.statusCode, 200);
  assert.ok(writable.json().points.every((p: { writable: boolean }) => p.writable === true));

  const values = await app.inject({ method: 'GET', url: '/api/v1/dsp/values' });
  assert.equal(values.statusCode, 200);
  const valuesBody = values.json();
  assert.equal(typeof valuesBody.at, 'string');
  assert.ok(valuesBody.values.some((v: { pointId: string }) => v.pointId === 'main.l.gain'));

  const router = await app.inject({ method: 'GET', url: '/api/v1/dsp/router' });
  assert.equal(router.statusCode, 200);
  const routerBody = router.json();
  assert.equal(routerBody.inputs.length, 14);
  assert.equal(routerBody.outputs.length, 14);
  assert.equal(routerBody.crosspoints.length, 196);
  const cp11 = routerBody.crosspoints.find((c: { in: number; out: number }) => c.in === 1 && c.out === 1);
  assert.equal(cp11.on, true);
  assert.equal(cp11.gainDb, null);

  const outputs = await app.inject({ method: 'GET', url: '/api/v1/dsp/outputs' });
  assert.equal(outputs.statusCode, 200);
  const outputsBody = outputs.json();
  const mainL = outputsBody.outputs.find((o: { id: string }) => o.id === 'main.l');
  assert.equal(mainL.gainDb, -2);
  assert.equal(mainL.muted, false);
  assert.deepEqual(mainL.sources, ['Mic Mixer']);
  assert.equal(outputsBody.mixerMains.length, 2);

  const sakasti = await app.inject({ method: 'GET', url: '/api/v1/dsp/sakasti' });
  assert.equal(sakasti.statusCode, 200);
  const sakastiBody = sakasti.json();
  assert.equal(sakastiBody.gainDb, -6);
  assert.equal(sakastiBody.muted, false);
  assert.ok('bypass' in sakastiBody.hpf);
  assert.ok('frequencyHz' in sakastiBody.hpf);
  assert.ok(Array.isArray(sakastiBody.eq));
  assert.equal(sakastiBody.note, 'DSP out 4 is shared by sakasti and toimituskappeli');

  const video = await app.inject({ method: 'GET', url: '/api/v1/dsp/inputs/video' });
  assert.equal(video.statusCode, 200);
  assert.equal(video.json().left.gainDb, 0);
  assert.equal(video.json().right.gainDb, null);

  await stop();
});

test('dsp api: points rejects an unknown zone and a bad writable flag', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  const { app, stop } = createServer({ manager, enableTelemetry: false });

  const badZone = await app.inject({ method: 'GET', url: '/api/v1/dsp/points?zone=nope' });
  assert.equal(badZone.statusCode, 400);
  assert.equal(badZone.json().error, 'bad_zone');

  const badWritable = await app.inject({ method: 'GET', url: '/api/v1/dsp/points?writable=yes' });
  assert.equal(badWritable.statusCode, 400);
  assert.equal(badWritable.json().error, 'bad_writable');

  await stop();
});

test('dsp api: GET routes send zero packets to the DSP', async (t) => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  seedCache(manager);
  const { app, stop } = createServer({ manager, enableTelemetry: false });

  const sendSpy = t.mock.method(SoundwebSimulator.prototype, 'send');
  try {
    for (const url of DSP_GET_ROUTES) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 200, `${url} should return 200`);
    }
    assert.equal(sendSpy.mock.callCount(), 0, 'GET routes must not send packets');
  } finally {
    sendSpy.mock.restore();
    await stop();
  }
});
