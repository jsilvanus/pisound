import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/server.js';
import { SoundManager } from '../src/manager.js';

const OPENAPI_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'openapi.json');
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OPENAPI_YAML_FILE = resolve(REPO_ROOT, 'openapi.yaml');
/** DSP read, watch, sweep, drift, catalog and meter lease routes: the ones openapi.yaml must document (B10, B16). */
const YAML_DSP_PREFIXES = ['/api/v1/dsp/watch', '/api/v1/dsp/sweep', '/api/v1/dsp/drift', '/api/v1/dsp/catalog', '/api/v1/dsp/values', '/api/v1/dsp/meters'];
const HTTP_METHODS = ['get', 'post', 'put', 'delete', 'patch'];
const KNOWN_TAGS = new Set(['core', 'mics', 'mixes', 'presets', 'dsp-read', 'dsp-write', 'dsp-watch', 'dsp-sweep', 'dsp-meters', 'feedback-guard']);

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

/**
 * Operations in openapi.yaml, as "METHOD /path" -> operationId. Reads the file's fixed layout (paths
 * at two spaces, methods at four, operationId at six) instead of a YAML parser: no new dependency.
 */
function yamlOperations(text: string): Map<string, string> {
  const ops = new Map<string, string>();
  let path: string | undefined;
  let method: string | undefined;
  for (const line of text.split('\n')) {
    const pathMatch = /^ {2}(\/\S*):\s*$/.exec(line);
    if (pathMatch) {
      path = pathMatch[1];
      method = undefined;
      continue;
    }
    const methodMatch = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
    if (methodMatch && path) {
      method = `${methodMatch[1]!.toUpperCase()} ${path}`;
      continue;
    }
    const idMatch = /^ {6}operationId:\s*(\S+)\s*$/.exec(line);
    if (idMatch && method) {
      ops.set(method, idMatch[1]!);
      method = undefined;
    }
  }
  return ops;
}

test('openapi.yaml: watch, sweep, drift, catalog, values and meter lease routes are documented with the same operationIds as the JSON', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  const { app, routes, stop } = createServer({ manager, enableTelemetry: false });
  try {
    const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Doc & {
      paths: Record<string, Record<string, { operationId: string }>>;
    };
    const yaml = yamlOperations(readFileSync(OPENAPI_YAML_FILE, 'utf8'));
    const scoped = routes
      .map((r) => `${r.method} ${toOpenApiPath(r.path)}`)
      .filter((op) => YAML_DSP_PREFIXES.some((prefix) => op.split(' ')[1]!.startsWith(prefix)));
    assert.equal(scoped.length, 12, 'watch (3), sweep (2), drift (1), catalog (2), values (1) and meter lease (3) routes');

    const missing = scoped.filter((op) => !yaml.has(op));
    assert.deepEqual(missing, [], 'routes missing from openapi.yaml');

    const mismatched = scoped.filter((op) => {
      const [method, path] = [op.split(' ')[0]!.toLowerCase(), op.split(' ')[1]!];
      return doc.paths[path]?.[method]?.operationId !== yaml.get(op);
    });
    assert.deepEqual(mismatched, [], 'operationIds differ between openapi.yaml and docs/openapi.json');
  } finally {
    await stop();
  }
});

/** The three proposal routes that set DSP values through the write gate (POST, 202). */
const SET_ROUTES: Array<[string, string]> = [
  ['POST /api/v1/dsp/sakasti', 'proposeSakasti'],
  ['POST /api/v1/dsp/router/{in}/{out}', 'proposeRouterCrosspoint'],
  ['POST /api/v1/dsp/inputs/video', 'proposeVideoInputs'],
];

test('openapi.yaml: the POST set routes (sakasti, router crosspoint, video inputs) are documented with the JSON operationIds', async () => {
  const manager = new SoundManager({ mode: 'simulation', enableAutoPiLoop: false });
  const { app, routes, stop } = createServer({ manager, enableTelemetry: false });
  try {
    const doc = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json() as Doc & {
      paths: Record<string, Record<string, { operationId: string }>>;
    };
    const yaml = yamlOperations(readFileSync(OPENAPI_YAML_FILE, 'utf8'));
    const registered = new Set(routes.map((r) => `${r.method} ${toOpenApiPath(r.path)}`));
    for (const [op, operationId] of SET_ROUTES) {
      assert.ok(registered.has(op), `${op} is not a registered route`);
      assert.equal(yaml.get(op), operationId, `${op} missing or wrong operationId in openapi.yaml`);
      const [method, path] = [op.split(' ')[0]!.toLowerCase(), op.split(' ')[1]!];
      assert.equal(doc.paths[path]?.[method]?.operationId, operationId, `${op} operationId differs in docs/openapi.json`);
    }
  } finally {
    await stop();
  }
});

test('openapi: the root openapi.yaml is the only copy (no openapi/ directory, not in the package files list)', () => {
  assert.equal(existsSync(resolve(REPO_ROOT, 'openapi', 'openapi.yaml')), false, 'stale openapi/openapi.yaml is back');
  const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as { files: string[] };
  assert.ok(pkg.files.includes('openapi.yaml'), 'package.json files must ship openapi.yaml');
  assert.ok(!pkg.files.includes('openapi'), 'package.json files must not list the removed openapi/ directory');
});
