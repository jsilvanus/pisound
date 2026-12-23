/**
 * Access levels (shared contract: piecosystem docs/access-levels.md).
 *
 * Five levels, each including the ones below it:
 *   admin > setup > operate > content-creation > view
 *
 * Machine callers hold one static key per level, set in this service's env as
 * PISOUND_KEY_<LEVEL> (for example PISOUND_KEY_OPERATE). A key never has more than one level.
 * A token of a higher level passes every lower level's routes.
 *
 * The enforcement flag PISOUND_ACCESS_ENFORCE is `off` by default:
 *   off  - no check; every request is served as before.
 *   log  - the check runs and logs each request it would refuse, but still serves it.
 *   on   - refuse with 401 (no or unknown token) or 403 (token level too low).
 *
 * Sound is not a level: the DSP write gate, the PA gate and the sound confirmations apply at every level.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

export const LEVELS = ['view', 'content-creation', 'operate', 'setup', 'admin'] as const;
export type AccessLevel = (typeof LEVELS)[number];

export type EnforceMode = 'off' | 'log' | 'on';

const RANK: Record<AccessLevel, number> = {
  view: 0,
  'content-creation': 1,
  operate: 2,
  setup: 3,
  admin: 4,
};

export function levelRank(level: AccessLevel): number {
  return RANK[level];
}

/** True when a token of `have` may use a route that needs `need`. */
export function levelAtLeast(have: AccessLevel, need: AccessLevel): boolean {
  return RANK[have] >= RANK[need];
}

export function readEnforceMode(env: NodeJS.ProcessEnv = process.env): EnforceMode {
  const raw = (env.PISOUND_ACCESS_ENFORCE ?? '').trim().toLowerCase();
  if (raw === 'log' || raw === 'on') return raw;
  if (raw !== '' && raw !== 'off') {
    console.warn(`[PISOUND] PISOUND_ACCESS_ENFORCE='${raw}' is not off, log or on; using off`);
  }
  return 'off';
}

/** Reads PISOUND_KEY_<LEVEL> for every level. Empty values are ignored. */
export function readAccessKeys(env: NodeJS.ProcessEnv = process.env): AccessKey[] {
  const keys: AccessKey[] = [];
  for (const level of LEVELS) {
    const envName = `PISOUND_KEY_${level.replace(/-/g, '_').toUpperCase()}`;
    const value = env[envName];
    if (value !== undefined && value.trim() !== '') keys.push({ level, digest: digest(value.trim()) });
  }
  return keys;
}

export interface AccessKey {
  level: AccessLevel;
  digest: Buffer;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Maps a Bearer token to its level. Compares SHA-256 digests in constant time.
 * Returns undefined for a missing, malformed or unknown token.
 */
export function levelFromAuthorization(header: string | undefined, keys: readonly AccessKey[]): AccessLevel | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return undefined;
  const presented = digest(match[1]!.trim());
  let found: AccessLevel | undefined;
  for (const key of keys) {
    if (timingSafeEqual(presented, key.digest) && (found === undefined || RANK[key.level] > RANK[found])) {
      found = key.level;
    }
  }
  return found;
}

/**
 * Route classes, keyed by "METHOD /fastify/route/pattern". Every route the server registers has
 * an entry here (access.test.ts checks this). GET routes not listed default to view. Any other
 * method not listed defaults to admin (fail closed).
 */
export const ROUTE_LEVELS: Readonly<Record<string, AccessLevel>> = {
  // Read views
  'GET /api/v1/openapi.json': 'view',
  'GET /api/v1/probe': 'view',
  'POST /api/v1/probe': 'view',
  'GET /api/v1/status': 'view',
  'GET /api/v1/profiles': 'view',
  'GET /api/v1/mics': 'view',
  'GET /api/v1/mics/:id': 'view',
  'GET /api/v1/mics/:id/agc': 'view',
  'GET /api/v1/mics/:id/eq': 'view',
  'GET /api/v1/dsp/changes': 'view',
  'GET /api/v1/dsp/gate': 'view',
  'GET /api/v1/agc/gate': 'view',
  'GET /api/v1/feedback-guard': 'view',
  'GET /api/v1/dsp/points': 'view',
  'GET /api/v1/dsp/catalog': 'view',
  'GET /api/v1/dsp/catalog/:id': 'view',
  'GET /api/v1/dsp/values': 'view',
  'GET /api/v1/dsp/router': 'view',
  'GET /api/v1/dsp/outputs': 'view',
  'GET /api/v1/dsp/sakasti': 'view',
  'GET /api/v1/dsp/inputs/video': 'view',
  'GET /api/v1/dsp/watch': 'view',
  'GET /api/v1/dsp/sweep/:id': 'view',
  'GET /api/v1/dsp/drift': 'view',
  'GET /api/v1/dsp/meters/lease': 'view',
  'GET /api/v1/mixes': 'view',
  'GET /api/v1/mixes/:mixId': 'view',
  'GET /api/v1/events': 'view',

  // Meter leases only subscribe to read points; viewers need them for meters on screen.
  'POST /api/v1/dsp/meters/lease': 'view',
  'DELETE /api/v1/dsp/meters/lease/:leaseId': 'view',

  // Live, reversible actions (mics, mixes, presets, proposals, feedback-guard alerts)
  'POST /api/v1/mics/:id/state': 'operate',
  'POST /api/v1/mics/:id/toggle': 'operate',
  'POST /api/v1/mics/:id/solo': 'operate',
  'POST /api/v1/mics/:id/volume': 'operate',
  'POST /api/v1/mics/:id/profile': 'operate',
  'POST /api/v1/mics/:id/agc': 'operate',
  'POST /api/v1/mics/:id/eq': 'operate',
  'POST /api/v1/mics/:id/meter': 'operate',
  'POST /api/v1/groups/:group/mute-all': 'operate',
  'POST /api/v1/groups/:group/unmute-all': 'operate',
  'POST /api/v1/presets/:preset': 'operate',
  'POST /api/v1/dsp/changes': 'operate',
  'POST /api/v1/dsp/sakasti': 'operate',
  'POST /api/v1/dsp/router/:in/:out': 'operate',
  'POST /api/v1/dsp/inputs/video': 'operate',
  'POST /api/v1/dsp/points/:id': 'operate',
  'POST /api/v1/dsp/changes/:id/confirm': 'operate',
  'POST /api/v1/feedback-guard/clear-banner': 'operate',
  'POST /api/v1/feedback-guard/report': 'operate',
  'POST /api/v1/mixes/:mixId/master/volume': 'operate',
  'POST /api/v1/mixes/:mixId/master/mute': 'operate',
  'POST /api/v1/mixes/:mixId/channels/:channelId': 'operate',
  'POST /api/v1/mixes/:mixId/channels/:channelId/toggle': 'operate',

  // Lasting configuration, gates and deletes
  'POST /api/v1/reset': 'setup',
  'PUT /api/v1/dsp/gate': 'setup',
  'PUT /api/v1/agc/gate': 'setup',
  'PUT /api/v1/feedback-guard': 'setup',
  'PUT /api/v1/dsp/watch': 'setup',
  'PATCH /api/v1/dsp/watch/:target': 'setup',
  'POST /api/v1/dsp/sweep': 'setup',
};

/** Routes that answer without a token (the gateway's health check). */
export const PUBLIC_ROUTES: ReadonlySet<string> = new Set(['GET /health']);

export function routeLevel(method: string, routePattern: string): AccessLevel {
  const key = `${method.toUpperCase()} ${routePattern}`;
  const declared = ROUTE_LEVELS[key];
  if (declared !== undefined) return declared;
  if (method === 'GET' || method === 'HEAD') return 'view';
  return 'admin';
}

export interface AccessDecision {
  allowed: boolean;
  /** Status the server would answer with in `on` mode. */
  status: 401 | 403 | 200;
  required: AccessLevel;
  presented: AccessLevel | undefined;
}

/** Decides one request. The caller applies the enforcement mode to the decision. */
export function decide(
  method: string,
  routePattern: string,
  authorization: string | undefined,
  keys: readonly AccessKey[],
): AccessDecision {
  const required = routeLevel(method, routePattern);
  const presented = levelFromAuthorization(authorization, keys);
  if (presented === undefined) return { allowed: false, status: 401, required, presented };
  if (!levelAtLeast(presented, required)) return { allowed: false, status: 403, required, presented };
  return { allowed: true, status: 200, required, presented };
}
