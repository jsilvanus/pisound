import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/server.js';
import { SoundManager } from '../src/manager.js';

const OPENAPI_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'openapi.json');
const HTTP_METHODS = ['get', 'post', 'put', 'delete', 'patch'];
const KNOWN_TAGS = new Set(['core', 'mics', 'mixes', 'presets', 'dsp-read', 'dsp-write', 'dsp-watch', 'dsp-sweep']);

/** Fastify ':param' pattern to OpenAPI '{param}'. */
const toOpenApiPath = (path: string): string => path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{$1}');

type Doc = {
  openapi: string;
  paths: Record<string, Record<string, { operationId: string; tags: string[]; responses: Record<string, unknown> }>>;
};

function documentedOperations(doc: Doc): Set<string> {
  const ops = new Set<string>();
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const method of Object.keys(item)) {
      if (HTTP_METHODS.includes(method)) ops.add(`${method.toUpperCase()} ${path}`);
    }
  }
  return ops;
}

test('openapi: GET /api/v1/openapi.json serves the file as OpenAPI 3.1 JSON', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  try {
    const res = await app.inject({ method: 'GET', url: '/api/v1/openapi.json' });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type']), /application\/json/);
    const doc = res.json() as Doc;
    assert.match(doc.openapi, /^3\.1\.\d+$/);
    assert.equal(res.body, readFileSync(OPENAPI_FILE, 'utf8'));
  } finally {
    await stop();
  }
});

test('openapi: every route registered by the server is documented', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  const { app, routes, stop } = createServer({ manager, enableTelemetry: false });
  try {
    const res = await app.inject({ method: 'GET', url: '/api/v1/openapi.json' });
    const doc = res.json() as Doc;
    assert.ok(routes.length > 40, `expected the full route set, got ${routes.length}`);
    const documented = documentedOperations(doc);
    const missing = routes
      .map((r) => `${r.method} ${toOpenApiPath(r.path)}`)
      .filter((op) => !documented.has(op));
    assert.deepEqual(missing, [], 'routes missing from docs/openapi.json');
  } finally {
    await stop();
  }
});

test('openapi: every documented operation is a registered route', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  const { app, routes, stop } = createServer({ manager, enableTelemetry: false });
  try {
    const res = await app.inject({ method: 'GET', url: '/api/v1/openapi.json' });
    const doc = res.json() as Doc;
    const registered = new Set(routes.map((r) => `${r.method} ${toOpenApiPath(r.path)}`));
    const stale = [...documentedOperations(doc)].filter((op) => !registered.has(op));
    assert.deepEqual(stale, [], 'documented operations with no matching route');
  } finally {
    await stop();
  }
});

test('openapi: operations use known tags, unique operationIds and declare responses', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  const { app, stop } = createServer({ manager, enableTelemetry: false });
  try {
    const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Doc;
    const ids = new Set<string>();
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(item)) {
        if (!HTTP_METHODS.includes(method)) continue;
        const where = `${method.toUpperCase()} ${path}`;
        assert.ok(op.operationId, `${where} has no operationId`);
        assert.ok(!ids.has(op.operationId), `duplicate operationId ${op.operationId}`);
        ids.add(op.operationId);
        assert.ok(op.tags.length > 0 && op.tags.every((t) => KNOWN_TAGS.has(t)), `${where} has unknown tags ${op.tags}`);
        assert.ok(Object.keys(op.responses).length > 0, `${where} declares no responses`);
      }
    }
    assert.ok(ids.size >= 41);
  } finally {
    await stop();
  }
});
