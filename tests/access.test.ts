import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';
import { SoundManager } from '../src/manager.js';
import {
  ROUTE_LEVELS,
  decide,
  levelFromAuthorization,
  readAccessKeys,
  readEnforceMode,
  routeLevel,
} from '../src/access.js';

const KEYS = readAccessKeys({
  PISOUND_KEY_VIEW: 'view-key-value',
  PISOUND_KEY_CONTENT_CREATION: 'content-key-value',
  PISOUND_KEY_OPERATE: 'operate-key-value',
  PISOUND_KEY_SETUP: 'setup-key-value',
  PISOUND_KEY_ADMIN: 'admin-key-value',
  PISOUND_KEY_EMPTY: '',
});

const bearer = (token: string) => `Bearer ${token}`;

function build(mode: 'off' | 'log' | 'on') {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  return createServer({ manager, enableTelemetry: false, access: { mode, keys: KEYS } });
}

test('access: keys are read per level; empty values are ignored', () => {
  assert.deepEqual(
    KEYS.map((k) => k.level),
    ['view', 'content-creation', 'operate', 'setup', 'admin'],
  );
});

test('access: a Bearer token maps to its level, anything else to none', () => {
  assert.equal(levelFromAuthorization(bearer('operate-key-value'), KEYS), 'operate');
  assert.equal(levelFromAuthorization('bearer admin-key-value', KEYS), 'admin');
  assert.equal(levelFromAuthorization(bearer('wrong'), KEYS), undefined);
  assert.equal(levelFromAuthorization('Basic b3BlcmF0ZQ==', KEYS), undefined);
  assert.equal(levelFromAuthorization(undefined, KEYS), undefined);
});

test('access: a higher token passes lower routes, a lower token does not pass higher ones', () => {
  assert.equal(decide('POST', '/api/v1/mics/:id/state', bearer('setup-key-value'), KEYS).allowed, true);
  assert.equal(decide('POST', '/api/v1/mics/:id/state', bearer('view-key-value'), KEYS).status, 403);
  assert.equal(decide('PUT', '/api/v1/dsp/gate', bearer('operate-key-value'), KEYS).status, 403);
  assert.equal(decide('PUT', '/api/v1/dsp/gate', undefined, KEYS).status, 401);
});

test('access: GET defaults to view; other methods without a declared level default to admin', () => {
  assert.equal(routeLevel('GET', '/api/v1/not-declared'), 'view');
  assert.equal(routeLevel('POST', '/api/v1/not-declared'), 'admin');
  assert.equal(routeLevel('DELETE', '/api/v1/not-declared'), 'admin');
});

test('access: enforcement mode defaults to off and rejects unknown values', () => {
  assert.equal(readEnforceMode({}), 'off');
  assert.equal(readEnforceMode({ PISOUND_ACCESS_ENFORCE: 'log' }), 'log');
  assert.equal(readEnforceMode({ PISOUND_ACCESS_ENFORCE: 'ON' }), 'on');
  assert.equal(readEnforceMode({ PISOUND_ACCESS_ENFORCE: 'yes please' }), 'off');
});

test('access: every non-GET route has a declared level and no declared level is stale', () => {
  const { routes, stop } = build('off');
  try {
    const registered = new Set(routes.map((r) => `${r.method} ${r.path}`));
    for (const r of routes) {
      if (r.method !== 'GET') {
        assert.ok(ROUTE_LEVELS[`${r.method} ${r.path}`], `no access level for ${r.method} ${r.path}`);
      }
    }
    for (const key of Object.keys(ROUTE_LEVELS)) {
      assert.ok(registered.has(key), `access table names a route that does not exist: ${key}`);
    }
  } finally {
    void stop();
  }
});

test('access off: requests are served without a token, as before', async () => {
  const { app, stop } = build('off');
  try {
    const res = await app.inject({ method: 'PUT', url: '/api/v1/dsp/gate', payload: { mode: 'off' } });
    assert.equal(res.statusCode, 200, res.body);
  } finally {
    void stop();
  }
});

test('access on: 401 without a token, 403 for a lower level, served for the right level', async () => {
  const { app, stop } = build('on');
  try {
    const none = await app.inject({ method: 'GET', url: '/api/v1/status' });
    assert.equal(none.statusCode, 401);

    const view = await app.inject({ method: 'GET', url: '/api/v1/status', headers: { authorization: bearer('view-key-value') } });
    assert.equal(view.statusCode, 200);

    const operate = await app.inject({
      method: 'PUT',
      url: '/api/v1/dsp/gate',
      headers: { authorization: bearer('operate-key-value') },
      payload: { mode: 'off' },
    });
    assert.equal(operate.statusCode, 403);
    assert.equal(operate.json().required, 'setup');

    const setup = await app.inject({
      method: 'PUT',
      url: '/api/v1/dsp/gate',
      headers: { authorization: bearer('setup-key-value') },
      payload: { mode: 'off' },
    });
    assert.equal(setup.statusCode, 200, setup.body);
  } finally {
    void stop();
  }
});

test('access on: health stays open for the gateway probe', async () => {
  const { app, stop } = build('on');
  try {
    const res = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(res.statusCode, 200);
  } finally {
    void stop();
  }
});

test('access on: the role header is ignored, only an admin token sets the watch role', async () => {
  const { app, stop } = build('on');
  try {
    const spoofed = await app.inject({
      method: 'PATCH',
      url: '/api/v1/dsp/watch/nope',
      headers: { authorization: bearer('setup-key-value'), 'x-pisound-role': 'admin' },
      payload: { editable: true },
    });
    // The setup token is allowed through, but without an admin role the editable change is refused.
    assert.notEqual(spoofed.statusCode, 401);
    assert.notEqual(spoofed.statusCode, 403);
    assert.notEqual(spoofed.json().error, undefined);
    assert.doesNotMatch(JSON.stringify(spoofed.json()), /"editable":true/);
  } finally {
    void stop();
  }
});

test('access log: refused requests are still served', async () => {
  const { app, stop } = build('log');
  const warn = console.warn;
  const lines: string[] = [];
  console.warn = (msg?: unknown) => {
    lines.push(String(msg));
  };
  try {
    const res = await app.inject({ method: 'PUT', url: '/api/v1/dsp/gate', payload: { mode: 'off' } });
    assert.notEqual(res.statusCode, 401);
    assert.notEqual(res.statusCode, 403);
    assert.ok(lines.some((l) => l.includes('access_would_refuse') && l.includes('"required":"setup"')));
  } finally {
    console.warn = warn;
    void stop();
  }
});
