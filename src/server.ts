import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import {
  PUBLIC_ROUTES,
  decide,
  levelAtLeast,
  readAccessKeys,
  readEnforceMode,
  type AccessKey,
  type AccessLevel,
  type EnforceMode,
} from './access.js';
import { ManagerInputError, SoundManager } from './manager.js';
import { DspGateError, type ChangeItem, type DspGateErrorCode, type DspProposal } from './dsp/gate.js';
import { AgcGateError } from './dsp/agc-gate.js';
import { ARMING_RESTATEMENT, FeedbackGuardError, type FeedbackGuardMode } from './dsp/feedback-guard.js';
import { WatchError, type WatchErrorCode } from './dsp/discovery/watch.js';
import { MeterLeaseError } from './dsp/discovery/meter-leases.js';
import { SweepError } from './dsp/discovery/sweep.js';
import type { DspZone } from './dsp/points.js';
import {
  DspSetError,
  pointChangesFromBody,
  pointValueChangesFromBody,
  routerChangesFromBody,
  sakastiChangesFromBody,
  videoChangesFromBody,
} from './dsp/set-api.js';
import {
  DSP_ZONES,
  buildOutputsView,
  buildPointsView,
  buildRouterView,
  buildSakastiView,
  buildValuesView,
  buildVideoInputsView,
} from './dsp/views.js';
import { TelemetrySender } from './telemetry/sender.js';
import {
  INPUT_PROFILES,
  type AgcConfig,
  type ChannelEqState,
  type InputProfileId,
  type MicGroup,
  type RoutingPresetKey,
} from './types.js';

/** One registered HTTP route, as the server exposes it (HEAD twins are left out). */
export interface RegisteredRoute {
  method: string;
  /** Fastify route pattern, e.g. /api/v1/mics/:id/state. */
  path: string;
}

/**
 * Served as-is at GET /api/v1/openapi.json. Resolved from this file's location, so it works from
 * src/ (tsx) and dist/ (after build): both sit one level below the package root.
 */
const OPENAPI_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'openapi.json');

function loadOpenApiText(): string | undefined {
  try {
    return readFileSync(OPENAPI_PATH, 'utf8');
  } catch (err: unknown) {
    console.warn(`[PISOUND] docs/openapi.json not readable at ${OPENAPI_PATH}: ${String(err)}`);
    return undefined;
  }
}

export interface ServerOptions {
  port?: number | undefined;
  host?: string | undefined;
  manager?: SoundManager | undefined;
  enableTelemetry?: boolean | undefined;
  telemetryHost?: string | undefined;
  telemetryPort?: number | undefined;
  /** Access enforcement and level keys. Default: read from PISOUND_ACCESS_ENFORCE and PISOUND_KEY_<LEVEL>. */
  access?: { mode: EnforceMode; keys: AccessKey[] } | undefined;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Level of the verified token on this request, if any (set by the access hook). */
    accessLevel?: AccessLevel | undefined;
  }
}

/** HTTP status for each DSP change gate error code. */
const GATE_HTTP_STATUS: Record<DspGateErrorCode, number> = {
  dsp_write_disabled: 403,
  unknown_point: 404,
  unknown_change: 404,
  not_writable: 403,
  not_editable: 403,
  unsupported_kind: 400,
  bad_value: 400,
  out_of_range: 400,
  no_items: 400,
  expired: 410,
  wrong_step: 409,
  hash_mismatch: 409,
  already_applied: 409,
  hard_gate_off: 409,
  send_failed: 500,
};

/** HTTP status for each watch config error code. */
const WATCH_HTTP_STATUS: Record<WatchErrorCode, number> = {
  bad_watch: 400,
  bad_patch: 400,
  unknown_target: 400,
  duplicate_target: 400,
  unknown_point: 404,
  admin_required: 403,
  subscription_budget_exceeded: 409,
};

function replyWatchError(reply: FastifyReply, err: unknown) {
  if (err instanceof WatchError) {
    return reply
      .status(WATCH_HTTP_STATUS[err.code])
      .send({ error: err.code, message: err.message, ...(err.details ?? {}) });
  }
  const message = err instanceof Error ? err.message : String(err);
  return reply.status(500).send({ error: 'watch_failed', message });
}

function replySweepError(reply: FastifyReply, err: unknown) {
  if (err instanceof SweepError) {
    return reply.status(err.status).send({ error: err.code, message: err.message, ...(err.details ?? {}) });
  }
  const message = err instanceof Error ? err.message : String(err);
  return reply.status(500).send({ error: 'sweep_failed', message });
}

function replyMeterLeaseError(reply: FastifyReply, err: unknown) {
  if (err instanceof MeterLeaseError) {
    return reply.status(err.status).send({ error: err.code, message: err.message });
  }
  const message = err instanceof Error ? err.message : String(err);
  return reply.status(500).send({ error: 'meter_lease_failed', message });
}

function replyGateError(reply: FastifyReply, err: unknown) {
  if (err instanceof DspGateError) {
    return reply.status(GATE_HTTP_STATUS[err.code]).send({ error: err.code, message: err.message });
  }
  if (err instanceof DspSetError) {
    return reply.status(400).send({ error: err.code, message: err.message });
  }
  if (err instanceof ManagerInputError) {
    if (err.code === 'no_master_mute') {
      return reply.status(409).send({ error: 'no_master_mute' });
    }
    return reply.status(err.code === 'not_found' ? 404 : 400).send({ error: err.code, message: err.message });
  }
  const message = err instanceof Error ? err.message : String(err);
  return reply.status(400).send({ error: message });
}

export function createServer(options: ServerOptions = {}): {
  app: FastifyInstance;
  manager: SoundManager;
  telemetrySender?: TelemetrySender | undefined;
  /** Every route registered on the app, in registration order. Used by the OpenAPI drift test. */
  routes: readonly RegisteredRoute[];
  start: () => Promise<string>;
  stop: () => Promise<void>;
} {
  const app = fastify({ logger: false });
  const routes: RegisteredRoute[] = [];
  app.addHook('onRoute', (opts) => {
    const methods = Array.isArray(opts.method) ? opts.method : [opts.method];
    for (const method of methods) {
      if (method !== 'HEAD') routes.push({ method, path: opts.url });
    }
  });
  const openApiText = loadOpenApiText();
  const manager = options.manager ?? new SoundManager();
  const port = options.port ?? parseInt(process.env.PISOUND_PORT || '3105', 10);
  const host = options.host ?? (process.env.PISOUND_HOST || '0.0.0.0');
  const access = options.access ?? { mode: readEnforceMode(), keys: readAccessKeys() };

  let telemetrySender: TelemetrySender | undefined;
  if (options.enableTelemetry !== false && process.env.PISOUND_TELEMETRY !== '0') {
    telemetrySender = new TelemetrySender(manager, {
      host: options.telemetryHost,
      port: options.telemetryPort,
    });
  }

  // CORS headers
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Pisound-Role');
    if (req.method === 'OPTIONS') {
      return reply.status(204).send();
    }
  });

  // Access levels (docs/access-levels in piecosystem). `off` serves everything as before.
  // `log` serves but logs each refusal. `on` answers 401 (no or unknown token) or 403 (level too low).
  app.decorateRequest('accessLevel', undefined);
  app.addHook('onRequest', async (req, reply) => {
    if (access.mode === 'off') return;
    const pattern = req.routeOptions.url;
    if (pattern === undefined || PUBLIC_ROUTES.has(`${req.method} ${pattern}`)) return;
    const decision = decide(req.method, pattern, req.headers.authorization, access.keys);
    req.accessLevel = decision.presented;
    if (decision.allowed) return;
    if (access.mode === 'log') {
      console.warn(
        JSON.stringify({
          event: 'access_would_refuse',
          method: req.method,
          route: pattern,
          status: decision.status,
          required: decision.required,
          presented: decision.presented ?? null,
        }),
      );
      return;
    }
    return reply.status(decision.status).send({
      error: decision.status === 401 ? 'unauthorized' : 'forbidden',
      required: decision.required,
    });
  });

  // 1. Health check with ecosystem & probe metadata
  app.get('/health', async () => {
    // The service itself is up; the DSP being offline is normal (AV system off).
    const dsp = manager.getDspHealth();
    return {
      status: dsp.status === 'connected' || dsp.status === 'simulated' ? 'ok' : 'degraded',
      service: 'pisound',
      dsp,
      mode: manager.getMode(),
      soundweb: {
        status: manager.getSoundwebStatus(),
        host: manager.getHost(),
        port: manager.getPort(),
      },
      telemetry: {
        running: telemetrySender?.isSenderRunning() ?? false,
        host: telemetrySender?.host ?? '127.0.0.1',
        port: telemetrySender?.port ?? 3102,
      },
      activeMics: {
        wireless: manager.getActiveWirelessCount(),
        wired: manager.getActiveWiredCount(),
        total: manager.getAllChannels().filter((c) => c.isOn).length,
      },
      writeGate: manager.getWriteGateState(),
      agcGate: manager.getAgcGateState(),
      timestamp: new Date().toISOString(),
    };
  });

  // 1a. OpenAPI 3.1 document for every route in this file (docs/openapi.json).
  app.get('/api/v1/openapi.json', async (_req, reply) => {
    if (openApiText === undefined) {
      return reply.status(503).send({ error: 'openapi_unavailable', message: 'docs/openapi.json is missing' });
    }
    return reply.type('application/json; charset=utf-8').send(openApiText);
  });

  // 1b. Active Probe endpoint (POST or GET /api/v1/probe)
  const probeHandler = async (req: { query: { gateway?: string; timeoutMs?: string } }) => {
    const gatewayUrl = req.query?.gateway;
    const timeoutMs = req.query?.timeoutMs ? parseInt(req.query.timeoutMs, 10) : undefined;
    const probe = await manager.probe({ gatewayUrl, timeoutMs });
    if (telemetrySender) {
      probe.telemetry.running = telemetrySender.isSenderRunning();
      probe.telemetry.host = telemetrySender.host;
      probe.telemetry.port = telemetrySender.port;
    }
    return probe;
  };

  app.get<{ Querystring: { gateway?: string; timeoutMs?: string } }>('/api/v1/probe', probeHandler);
  app.post<{ Querystring: { gateway?: string; timeoutMs?: string } }>('/api/v1/probe', probeHandler);

  // 2. Full system status snapshot
  app.get('/api/v1/status', async () => {
    return { ...manager.getSnapshot(), writeGate: manager.getWriteGateState(), agcGate: manager.getAgcGateState() };
  });

  // 3. List available input profiles
  app.get('/api/v1/profiles', async () => {
    return { profiles: Object.values(INPUT_PROFILES) };
  });

  // 4. List microphones (optionally filtered by ?group= or ?wireless=true/false)
  app.get<{ Querystring: { group?: string; wireless?: string } }>('/api/v1/mics', async (req) => {
    let list = manager.getAllChannels();
    if (req.query.group) {
      list = list.filter((c) => c.group === req.query.group);
    }
    if (req.query.wireless !== undefined) {
      const isWireless = req.query.wireless === 'true';
      list = list.filter((c) => c.isWireless === isWireless);
    }
    return { count: list.length, channels: list };
  });

  // 5. Get single microphone state
  app.get<{ Params: { id: string } }>('/api/v1/mics/:id', async (req, reply) => {
    const ch = manager.getChannel(req.params.id);
    if (!ch) {
      return reply.status(404).send({ error: `Microphone '${req.params.id}' not found` });
    }
    return ch;
  });

  // 6. Propose mic state (ON / OFF), zone pa. Applied only after confirmation through the DSP gate.
  app.post<{ Params: { id: string }; Body: { on: boolean } }>('/api/v1/mics/:id/state', async (req, reply) => {
    if (typeof req.body?.on !== 'boolean') {
      return reply.status(400).send({ error: "Missing boolean field 'on'" });
    }
    return sendProposal(reply, () => manager.proposeMicState(req.params.id, req.body.on));
  });

  // 7. Propose toggle of mic state (zone pa)
  app.post<{ Params: { id: string } }>('/api/v1/mics/:id/toggle', async (req, reply) =>
    sendProposal(reply, () => manager.proposeMicToggle(req.params.id))
  );

  // 8. Propose solo mic (zone pa)
  app.post<{ Params: { id: string } }>('/api/v1/mics/:id/solo', async (req, reply) =>
    sendProposal(reply, () => manager.proposeSoloMic(req.params.id))
  );

  // 9. Propose mic volume (fader), zone pa
  app.post<{ Params: { id: string }; Body: { volumePercent: number } }>('/api/v1/mics/:id/volume', async (req, reply) => {
    if (typeof req.body?.volumePercent !== 'number') {
      return reply.status(400).send({ error: "Missing numeric field 'volumePercent'" });
    }
    return sendProposal(reply, () => manager.proposeMicVolume(req.params.id, req.body.volumePercent));
  });

  // 10. Propose input profile for a mic (e.g. speech, vocal, guitar, piano, choir, organ, drums), zone pa
  app.post<{ Params: { id: string }; Body: { profile: InputProfileId } }>('/api/v1/mics/:id/profile', async (req, reply) => {
    if (!req.body?.profile) {
      return reply.status(400).send({ error: "Missing string field 'profile'" });
    }
    return sendProposal(reply, () => manager.proposeMicProfile(req.params.id, req.body.profile));
  });

  // 11. Get & Set AGC settings for a mic
  app.get<{ Params: { id: string } }>('/api/v1/mics/:id/agc', async (req, reply) => {
    const ch = manager.getChannel(req.params.id);
    if (!ch) return reply.status(404).send({ error: `Microphone '${req.params.id}' not found` });
    return { id: ch.id, name: ch.name, agc: ch.agc };
  });

  app.post<{ Params: { id: string }; Body: Partial<AgcConfig> }>('/api/v1/mics/:id/agc', async (req, reply) => {
    try {
      const updated = manager.setChannelAgc(req.params.id, req.body || {});
      return { ok: true, id: updated.id, agc: updated.agc };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(400).send({ error: message });
    }
  });

  // 12. Get & Set EQ settings for a mic
  app.get<{ Params: { id: string } }>('/api/v1/mics/:id/eq', async (req, reply) => {
    const ch = manager.getChannel(req.params.id);
    if (!ch) return reply.status(404).send({ error: `Microphone '${req.params.id}' not found` });
    return { id: ch.id, name: ch.name, eq: ch.eq };
  });

  app.post<{ Params: { id: string }; Body: Partial<ChannelEqState> }>('/api/v1/mics/:id/eq', async (req, reply) => {
    try {
      const updated = manager.setChannelEq(req.params.id, req.body || {});
      return { ok: true, id: updated.id, eq: updated.eq };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(400).send({ error: message });
    }
  });

  // 13. Update live meter (e.g. from telemetry ingestion)
  app.post<{ Params: { id: string }; Body: { peakDbfs: number } }>('/api/v1/mics/:id/meter', async (req, reply) => {
    if (typeof req.body?.peakDbfs !== 'number') {
      return reply.status(400).send({ error: "Missing numeric field 'peakDbfs'" });
    }
    manager.updateChannelMeter(req.params.id, req.body.peakDbfs);
    return { ok: true, id: req.params.id, peakDbfs: req.body.peakDbfs };
  });

  // 14. Propose bulk mute of a group (zone pa)
  app.post<{ Params: { group: string } }>('/api/v1/groups/:group/mute-all', async (req, reply) => {
    const validGroups = ['handheld', 'madonna', 'wired', 'wireless', 'all'];
    if (!validGroups.includes(req.params.group)) {
      return reply.status(400).send({ error: `Invalid group '${req.params.group}'. Valid: ${validGroups.join(', ')}` });
    }
    return sendProposal(reply, () => manager.proposeGroupMute(req.params.group as MicGroup | 'wireless' | 'all', true));
  });

  // 15. Propose bulk unmute of a group (zone pa)
  app.post<{ Params: { group: string } }>('/api/v1/groups/:group/unmute-all', async (req, reply) => {
    const validGroups = ['handheld', 'madonna', 'wired', 'wireless', 'all'];
    if (!validGroups.includes(req.params.group)) {
      return reply.status(400).send({ error: `Invalid group '${req.params.group}'. Valid: ${validGroups.join(', ')}` });
    }
    return sendProposal(reply, () => manager.proposeGroupMute(req.params.group as MicGroup | 'wireless' | 'all', false));
  });

  // 16. Propose a preset recall (zone pa). Applied only after confirmation through the DSP gate.
  app.post<{ Params: { preset: string } }>('/api/v1/presets/:preset', async (req, reply) => {
    const pStr = req.params.preset;
    const asNum = parseInt(pStr, 10);
    try {
      const proposal = isNaN(asNum)
        ? manager.proposePreset(pStr as RoutingPresetKey)
        : manager.proposePreset(asNum);
      return reply.status(202).send({ ok: true, status: 'pending', proposal });
    } catch (err: unknown) {
      return replyGateError(reply, err);
    }
  });

  // 17. Propose a reset of mixer and channels to church defaults (zone pa). Applied only after confirmation.
  app.post('/api/v1/reset', async (_req, reply) => {
    try {
      const proposal = manager.proposeReset();
      return reply.status(202).send({ ok: true, status: 'pending', proposal });
    } catch (err: unknown) {
      return replyGateError(reply, err);
    }
  });

  // 17b. DSP change gate: confirm a pending change (step 1, then step 2 for pa zones).
  app.post<{ Params: { id: string }; Body: { step?: unknown; restatementHash?: unknown } }>(
    '/api/v1/dsp/changes/:id/confirm',
    async (req, reply) => {
      const step = req.body?.step;
      if (step !== 1 && step !== 2) {
        return reply.status(400).send({ error: 'bad_step', message: "Field 'step' must be 1 or 2" });
      }
      const hash = req.body?.restatementHash;
      if (hash !== undefined && typeof hash !== 'string') {
        return reply.status(400).send({ error: 'bad_hash', message: "Field 'restatementHash' must be a string" });
      }
      try {
        const proposal = manager
          .getDspGate()
          .confirm(req.params.id, { step, restatementHash: typeof hash === 'string' ? hash : undefined });
        return { ok: true, proposal };
      } catch (err: unknown) {
        return replyGateError(reply, err);
      }
    }
  );

  // 17b2. DSP set API. Every route below only PROPOSES a change (202). Nothing is sent from here:
  // packets go out only from the gate's final confirmation (POST /api/v1/dsp/changes/:id/confirm).
  /** Replies 202 with the proposal. Nothing is sent from a proposal; gate errors map to their status. */
  const sendProposal = (reply: FastifyReply, build: () => DspProposal) => {
    try {
      const proposal = build();
      return reply.status(202).send({ ok: true, status: 'pending', proposal });
    } catch (err: unknown) {
      return replyGateError(reply, err);
    }
  };

  // Loads the effective catalog and the watch config before a proposal resolves its point ids (B11).
  const proposeDsp = async (reply: FastifyReply, build: () => ChangeItem[]) => {
    try {
      await manager.primeDspPointSource();
      const proposal = manager.getDspGate().propose(build());
      return reply.status(202).send({ ok: true, status: 'pending', proposal });
    } catch (err: unknown) {
      return replyGateError(reply, err);
    }
  };

  app.post('/api/v1/dsp/changes', async (req, reply) =>
    proposeDsp(reply, () => pointChangesFromBody(req.body))
  );

  app.post('/api/v1/dsp/sakasti', async (req, reply) =>
    proposeDsp(reply, () => sakastiChangesFromBody(req.body))
  );

  app.post<{ Params: { in: string; out: string } }>('/api/v1/dsp/router/:in/:out', async (req, reply) =>
    proposeDsp(reply, () => routerChangesFromBody(req.params.in, req.params.out, req.body))
  );

  app.post('/api/v1/dsp/inputs/video', async (req, reply) =>
    proposeDsp(reply, () => videoChangesFromBody(req.body))
  );

  // B11: generic propose for any editable point (raw key, slug or alias). Body {value}. Proposes only.
  app.post<{ Params: { id: string }; Body: unknown }>('/api/v1/dsp/points/:id', async (req, reply) =>
    proposeDsp(reply, () => pointValueChangesFromBody(req.params.id, req.body))
  );

  // 17c. DSP change gate: proposals (newest first) and audit log.
  app.get('/api/v1/dsp/changes', async () => {
    const gate = manager.getDspGate();
    return { mode: gate.getMode(), writeGate: gate.getState(), changes: gate.list(), audit: gate.audit() };
  });

  // 17c2. Soft layer of the general write gate. Hard layer is PISOUND_DSP_WRITE (env, not changeable here).
  app.get('/api/v1/dsp/gate', async () => manager.getWriteGateState());

  app.put<{ Body: { mode?: unknown } }>('/api/v1/dsp/gate', async (req, reply) => {
    const mode = req.body?.mode;
    if (mode !== 'off' && mode !== 'confirm') {
      return reply.status(400).send({ error: 'bad_mode', message: "Field 'mode' must be 'off' or 'confirm'" });
    }
    try {
      return manager.setWriteGateSoft(mode);
    } catch (err: unknown) {
      return replyGateError(reply, err);
    }
  });

  // 17c3. AGC gate: soft layer of the fader rider (agc-pi). Hard layer is PISOUND_AGC_WRITE (env, not changeable here).
  app.get('/api/v1/agc/gate', async () => manager.getAgcGateState());

  app.put<{ Body: { mode?: unknown } }>('/api/v1/agc/gate', async (req, reply) => {
    const mode = req.body?.mode;
    if (mode !== 'off' && mode !== 'bypass') {
      return reply.status(400).send({ error: 'bad_mode', message: "Field 'mode' must be 'off' or 'bypass'" });
    }
    try {
      return manager.setAgcGateSoft(mode);
    } catch (err: unknown) {
      if (err instanceof AgcGateError) {
        return reply.status(409).send({ error: err.code, message: err.message });
      }
      return replyGateError(reply, err);
    }
  });

  // 17c4. PA feedback guard (pivoice reports). Off by default; soft layer only. Mute touches only Main L/R mute.
  app.get('/api/v1/feedback-guard', async () => ({ ...manager.getFeedbackGuardState(), armingRestatement: ARMING_RESTATEMENT }));

  app.put<{ Body: { mode?: unknown; restatement?: unknown } }>('/api/v1/feedback-guard', async (req, reply) => {
    const mode = req.body?.mode;
    if (mode !== 'off' && mode !== 'alert' && mode !== 'mute') {
      return reply.status(400).send({ error: 'bad_mode', message: "Field 'mode' must be 'off', 'alert' or 'mute'" });
    }
    const restatement = typeof req.body?.restatement === 'string' ? req.body.restatement : undefined;
    try {
      return manager.setFeedbackGuardSoft(mode as FeedbackGuardMode, restatement);
    } catch (err: unknown) {
      if (err instanceof FeedbackGuardError) {
        return reply.status(409).send({ error: err.code, message: err.message });
      }
      return replyGateError(reply, err);
    }
  });

  app.post('/api/v1/feedback-guard/clear-banner', async () => manager.clearFeedbackGuardBanner());

  app.post<{ Body: Record<string, unknown> }>('/api/v1/feedback-guard/report', async (req, reply) => {
    const b = req.body ?? {};
    const nums = ['freqHz', 'levelDbfs', 'prominenceDb', 'growthDb', 'windows', 'at'] as const;
    for (const key of nums) {
      if (typeof b[key] !== 'number' || !Number.isFinite(b[key] as number)) {
        return reply.status(400).send({ error: 'bad_report', message: `${key} must be a finite number` });
      }
    }
    const event = manager.reportFeedback({
      freqHz: b.freqHz as number,
      levelDbfs: b.levelDbfs as number,
      prominenceDb: b.prominenceDb as number,
      growthDb: b.growthDb as number,
      windows: b.windows as number,
      at: b.at as number,
      ...(typeof b.source === 'string' ? { source: b.source.slice(0, 32) } : {}),
    });
    return reply.status(202).send(event);
  });

  // 17d. DSP read API. GET only: these read the value cache and the catalog and never send to the DSP.
  app.get<{ Querystring: { zone?: string; writable?: string } }>('/api/v1/dsp/points', async (req, reply) => {
    const { zone, writable } = req.query;
    if (zone !== undefined && !(DSP_ZONES as readonly string[]).includes(zone)) {
      return reply.status(400).send({ error: 'bad_zone', message: `zone must be one of ${DSP_ZONES.join(', ')}` });
    }
    if (writable !== undefined && writable !== 'true' && writable !== 'false') {
      return reply.status(400).send({ error: 'bad_writable', message: "writable must be 'true' or 'false'" });
    }
    const points = buildPointsView({
      zone: zone as DspZone | undefined,
      writable: writable === undefined ? undefined : writable === 'true',
    });
    return { points };
  });

  // 17d2. Catalog (B10): every point of the effective catalog, as a tree of objects, groups and points.
  // Reads only. Lookups accept the raw key, the slug or an alias.
  app.get<{ Querystring: { q?: string; visible?: string; object?: string } }>('/api/v1/dsp/catalog', async (req, reply) => {
    const { q, visible, object } = req.query;
    if (visible !== undefined && visible !== '1' && visible !== '0') {
      return reply.status(400).send({ error: 'bad_visible', message: "visible must be '1' or '0'" });
    }
    let objectAddress: number | undefined;
    if (object !== undefined) {
      if (!/^\d+$/.test(object) || Number(object) > 0xffffff) {
        return reply.status(400).send({ error: 'bad_object_address', message: 'object must be an integer 0..16777215' });
      }
      objectAddress = Number(object);
    }
    return manager.getDspCatalogTree({ q, visibleOnly: visible === '1', objectAddress });
  });

  app.get<{ Params: { id: string } }>('/api/v1/dsp/catalog/:id', async (req, reply) => {
    const point = await manager.getDspCatalogPoint(req.params.id);
    if (!point) {
      return reply.status(404).send({ error: 'unknown_point', message: `unknown DSP point: ${req.params.id}` });
    }
    return point;
  });

  app.get('/api/v1/dsp/values', async () => buildValuesView(manager.getDspCache(), await manager.getEffectiveCatalog()));

  app.get('/api/v1/dsp/router', async () => buildRouterView(manager.getDspCache()));

  app.get('/api/v1/dsp/outputs', async () => buildOutputsView(manager.getDspCache()));

  app.get('/api/v1/dsp/sakasti', async () => buildSakastiView(manager.getDspCache()));

  app.get('/api/v1/dsp/inputs/video', async () => buildVideoInputsView(manager.getDspCache()));

  // 17e. Watch config (B6): which points are visible, subscribed, rated and editable. Stores config only;
  // it does not change what is subscribed (B7). Changing `editable` needs header X-Pisound-Role: admin.
  // In `on` mode the role comes only from a verified token of level admin; the header is ignored.
  // In `off` and `log` modes the header still works as before (it is self-declared, so `on` retires it).
  const roleOf = (req: FastifyRequest): string | undefined => {
    if (access.mode === 'on') {
      return req.accessLevel !== undefined && levelAtLeast(req.accessLevel, 'admin') ? 'admin' : undefined;
    }
    const v = req.headers['x-pisound-role'];
    return typeof v === 'string' ? v : undefined;
  };

  app.get('/api/v1/dsp/watch', async (_req, reply) => {
    try {
      return await manager.getWatch();
    } catch (err: unknown) {
      return replyWatchError(reply, err);
    }
  });

  app.put<{ Body: unknown }>('/api/v1/dsp/watch', async (req, reply) => {
    try {
      return await manager.setWatch(req.body, { role: roleOf(req) });
    } catch (err: unknown) {
      return replyWatchError(reply, err);
    }
  });

  app.patch<{ Params: { target: string }; Body: unknown }>('/api/v1/dsp/watch/:target', async (req, reply) => {
    try {
      return await manager.patchWatch(req.params.target, req.body, { role: roleOf(req) });
    } catch (err: unknown) {
      return replyWatchError(reply, err);
    }
  });

  // 17f. One-shot sweep read (B8). Subscribes a batch, takes the first value of each point, unsubscribes.
  // Sends SUBSCRIBE / UNSUBSCRIBE only. POST answers 202 with the job id; GET polls the job.
  app.post<{ Body: unknown }>('/api/v1/dsp/sweep', async (req, reply) => {
    try {
      const { id } = await manager.startDspSweep(req.body);
      return reply.status(202).send({ id });
    } catch (err: unknown) {
      return replySweepError(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/v1/dsp/sweep/:id', async (req, reply) => {
    const job = manager.getDspSweep(req.params.id);
    if (!job) return reply.status(404).send({ error: 'unknown_sweep', message: `no sweep ${req.params.id}` });
    return job;
  });

  // 17g. Drift report (B9): last sweep against the design values, plus design file staleness. Read only.
  app.get<{ Querystring: { objectAddress?: string } }>('/api/v1/dsp/drift', async (req, reply) => {
    const raw = req.query.objectAddress;
    let objectAddress: number | undefined;
    if (raw !== undefined) {
      if (!/^\d+$/.test(raw) || Number(raw) > 0xffffff) {
        return reply.status(400).send({ error: 'bad_object_address', message: 'objectAddress must be an integer 0..16777215' });
      }
      objectAddress = Number(raw);
    }
    return manager.getDspDrift({ objectAddress });
  });

  // 17h. Meter leases (B16). Meter points are subscribed only while a live lease exists; an SSE stream
  // holds none. POST without leaseId creates a lease (201); POST with leaseId renews it (200). A lease
  // that was not renewed within its ttl expires and releases its meters. Sends SUBSCRIBE / UNSUBSCRIBE only.
  app.post<{ Body: unknown }>('/api/v1/dsp/meters/lease', async (req, reply) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { leaseId?: unknown; ttlMs?: unknown };
    try {
      if (body.leaseId === undefined) {
        return reply.status(201).send(manager.createMeterLease(body.ttlMs));
      }
      if (typeof body.leaseId !== 'string') {
        return reply.status(400).send({ error: 'bad_lease', message: 'leaseId must be a string' });
      }
      return manager.renewMeterLease(body.leaseId, body.ttlMs);
    } catch (err: unknown) {
      return replyMeterLeaseError(reply, err);
    }
  });

  app.get('/api/v1/dsp/meters/lease', async () => manager.getMeterLeaseStatus());

  app.delete<{ Params: { leaseId: string } }>('/api/v1/dsp/meters/lease/:leaseId', async (req, reply) => {
    try {
      manager.releaseMeterLease(req.params.leaseId);
      return { released: req.params.leaseId };
    } catch (err: unknown) {
      return replyMeterLeaseError(reply, err);
    }
  });

  // 18. Multi-mix management: List all configured mixes and master levels
  app.get('/api/v1/mixes', async () => {
    return {
      mixes: manager.getMixes(),
      masterStates: manager.getMixMasterStates(),
    };
  });

  // 18. Get single mix state and all channel routings for that mix
  app.get<{ Params: { mixId: string } }>('/api/v1/mixes/:mixId', async (req, reply) => {
    try {
      return manager.getMix(req.params.mixId);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(404).send({ error: message });
    }
  });

  // 19. Propose mix master volume. Zone: sali pa, striimi stream, webradio radio.
  app.post<{ Params: { mixId: string }; Body: { volumePercent: number } }>(
    '/api/v1/mixes/:mixId/master/volume',
    async (req, reply) => {
      if (typeof req.body?.volumePercent !== 'number') {
        return reply.status(400).send({ error: "Missing numeric field 'volumePercent'" });
      }
      return sendProposal(reply, () => manager.proposeMixMasterVolume(req.params.mixId, req.body.volumePercent));
    }
  );

  // 20. Propose mix master mute. Striimi has no master mute: 409 no_master_mute, nothing proposed.
  app.post<{ Params: { mixId: string }; Body: { muted: boolean } }>(
    '/api/v1/mixes/:mixId/master/mute',
    async (req, reply) => {
      if (typeof req.body?.muted !== 'boolean') {
        return reply.status(400).send({ error: "Missing boolean field 'muted'" });
      }
      return sendProposal(reply, () => manager.proposeMixMasterMute(req.params.mixId, req.body.muted));
    }
  );

  // 21. Propose channel send routing in a mix (enabled on/off, volumePercent)
  app.post<{
    Params: { mixId: string; channelId: string };
    Body: { enabled?: boolean; volumePercent?: number };
  }>('/api/v1/mixes/:mixId/channels/:channelId', async (req, reply) =>
    sendProposal(reply, () => manager.proposeMixChannel(req.params.mixId, req.params.channelId, req.body || {}))
  );

  // 22. Propose toggle of channel routing in a mix
  app.post<{ Params: { mixId: string; channelId: string } }>(
    '/api/v1/mixes/:mixId/channels/:channelId/toggle',
    async (req, reply) =>
      sendProposal(reply, () => manager.proposeMixChannelToggle(req.params.mixId, req.params.channelId))
  );

  // 23. Server-Sent Events (SSE) stream for live updates
  app.get('/api/v1/events', (req, reply) => {
    reply.raw.setHeader('Content-Type', 'text/event-stream');
    reply.raw.setHeader('Cache-Control', 'no-cache');
    reply.raw.setHeader('Connection', 'keep-alive');
    reply.raw.flushHeaders();

    // Send initial snapshot
    const initial = JSON.stringify({ type: 'snapshot', data: manager.getSnapshot() });
    reply.raw.write(`event: snapshot\ndata: ${initial}\n\n`);

    const onMicChange = (channel: unknown) => {
      reply.raw.write(`event: mic_change\ndata: ${JSON.stringify(channel)}\n\n`);
    };

    const onPresetChange = (preset: unknown) => {
      reply.raw.write(`event: preset_change\ndata: ${JSON.stringify(preset)}\n\n`);
    };

    const onBulkChange = (bulk: unknown) => {
      reply.raw.write(`event: bulk_change\ndata: ${JSON.stringify(bulk)}\n\n`);
    };

    const onMixMasterChange = (master: unknown) => {
      reply.raw.write(`event: mix_master_change\ndata: ${JSON.stringify(master)}\n\n`);
    };

    const onMixChannelChange = (change: unknown) => {
      reply.raw.write(`event: mix_channel_change\ndata: ${JSON.stringify(change)}\n\n`);
    };

    const onDspValue = (value: unknown) => {
      reply.raw.write(`event: dsp_value\ndata: ${JSON.stringify(value)}\n\n`);
    };

    const onGateChange = (state: unknown) => {
      reply.raw.write(`event: gate_change\ndata: ${JSON.stringify(state)}\n\n`);
    };

    const onAgcGateChange = (state: unknown) => {
      reply.raw.write(`event: agc_gate_change\ndata: ${JSON.stringify(state)}\n\n`);
    };

    // The stream does not hold meters: a client that wants them takes a lease (POST /api/v1/dsp/meters/lease).
    manager.on('mic_change', onMicChange);
    manager.on('preset_change', onPresetChange);
    manager.on('bulk_change', onBulkChange);
    manager.on('mix_master_change', onMixMasterChange);
    manager.on('mix_channel_change', onMixChannelChange);
    manager.on('dsp_value', onDspValue);
    manager.on('gate_change', onGateChange);
    manager.on('agc_gate_change', onAgcGateChange);

    req.raw.on('close', () => {
      manager.off('mic_change', onMicChange);
      manager.off('preset_change', onPresetChange);
      manager.off('bulk_change', onBulkChange);
      manager.off('mix_master_change', onMixMasterChange);
      manager.off('mix_channel_change', onMixChannelChange);
      manager.off('dsp_value', onDspValue);
      manager.off('gate_change', onGateChange);
      manager.off('agc_gate_change', onAgcGateChange);
    });
  });

  return {
    app,
    manager,
    telemetrySender,
    routes,
    start: async () => {
      telemetrySender?.start();
      await app.listen({ port, host });
      return `http://${host}:${port}`;
    },
    stop: async () => {
      telemetrySender?.stop();
      manager.close();
      await app.close();
    },
  };
}
