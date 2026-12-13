/**
 * Meter leases. The meter points are subscribed while at least one live lease exists. A client that
 * wants meters takes a lease (POST /api/v1/dsp/meters/lease), renews it before it expires (POST with
 * the leaseId) and releases it (DELETE). An SSE stream takes no lease, so a browser tab or picontrol
 * that stays connected no longer keeps the meters on.
 *
 * - Each live lease is one meter watcher: the first create calls `acquire`, a delete or an expiry
 *   calls `release`. The SubscriptionManager diff then sends SUBSCRIBE / UNSUBSCRIBE, nothing else.
 * - ttl is clamped to [5 s, 120 s]; the default is PISOUND_DSP_METER_LEASE_MS (30 s, clamped too).
 * - `sweep()` expires leases whose time is up. The service runs it on a timer, and every call runs it
 *   first, so a lapsed lease never counts. The clock is injected, so tests need no timers.
 * - At most MAX_METER_LEASES live leases; a create beyond that is refused (409 too_many_leases).
 */

import { randomUUID } from 'node:crypto';

export const DEFAULT_METER_LEASE_MS = 30000;
export const MIN_METER_LEASE_MS = 5000;
export const MAX_METER_LEASE_MS = 120000;
export const MAX_METER_LEASES = 8;
/** How often the service sweeps expired leases. A lapsed lease is released at most this late. */
export const METER_LEASE_SWEEP_MS = 1000;

export type MeterLeaseErrorCode = 'too_many_leases' | 'unknown_lease' | 'bad_ttl';

const LEASE_HTTP_STATUS: Record<MeterLeaseErrorCode, number> = {
  too_many_leases: 409,
  unknown_lease: 404,
  bad_ttl: 400,
};

export class MeterLeaseError extends Error {
  readonly status: number;
  constructor(readonly code: MeterLeaseErrorCode, message: string) {
    super(message);
    this.name = 'MeterLeaseError';
    this.status = LEASE_HTTP_STATUS[code];
  }
}

/** Clamps a ttl to [MIN_METER_LEASE_MS, MAX_METER_LEASE_MS], rounding to whole ms. */
export function clampMeterLeaseMs(ms: number): number {
  return Math.min(MAX_METER_LEASE_MS, Math.max(MIN_METER_LEASE_MS, Math.round(ms)));
}

/** The default ttl from PISOUND_DSP_METER_LEASE_MS: unset or not a number means 30 s, otherwise clamped. */
export function readMeterLeaseDefaultMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PISOUND_DSP_METER_LEASE_MS;
  const n = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(n) ? clampMeterLeaseMs(n) : DEFAULT_METER_LEASE_MS;
}

export interface MeterLeaseView {
  leaseId: string;
  expiresAt: string;
  ttlMs: number;
}

export interface MeterLeaseStatus {
  active: number;
  max: number;
  defaultTtlMs: number;
  minTtlMs: number;
  maxTtlMs: number;
  /** Earliest expiry among live leases, or null when there are none. */
  soonestExpiresAt: string | null;
}

export interface MeterLeasesOptions {
  /** One meter watcher attached (a lease was created). */
  acquire: () => void;
  /** One meter watcher detached (a lease was released or expired). */
  release: () => void;
  /** Injected clock, in ms. Default Date.now. */
  now?: (() => number) | undefined;
  /** Default ttl when a create does not give one. Clamped. Default PISOUND_DSP_METER_LEASE_MS. */
  defaultTtlMs?: number | undefined;
  /** Injected id source. Default crypto.randomUUID. */
  newId?: (() => string) | undefined;
}

interface LiveLease {
  ttlMs: number;
  expiresAtMs: number;
}

export class MeterLeases {
  private readonly leases = new Map<string, LiveLease>();
  private readonly acquire: () => void;
  private readonly release: () => void;
  private readonly clock: () => number;
  private readonly newId: () => string;
  private readonly defaultTtlMs: number;

  constructor(options: MeterLeasesOptions) {
    this.acquire = options.acquire;
    this.release = options.release;
    this.clock = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.defaultTtlMs = clampMeterLeaseMs(options.defaultTtlMs ?? readMeterLeaseDefaultMs());
  }

  /** Creates a lease (one meter watcher). Refused with too_many_leases at the cap. */
  create(ttlMs?: unknown): MeterLeaseView {
    this.sweep();
    const ttl = this.resolveTtl(ttlMs);
    if (this.leases.size >= MAX_METER_LEASES) {
      throw new MeterLeaseError('too_many_leases', `at most ${MAX_METER_LEASES} meter leases may be live`);
    }
    const leaseId = this.newId();
    this.leases.set(leaseId, { ttlMs: ttl, expiresAtMs: this.clock() + ttl });
    this.acquire();
    return this.view(leaseId);
  }

  /** Renews a live lease for its ttl (or the given one). Does not count as a new watcher. */
  renew(leaseId: string, ttlMs?: unknown): MeterLeaseView {
    this.sweep();
    const lease = this.leases.get(leaseId);
    if (!lease) throw new MeterLeaseError('unknown_lease', `no live meter lease ${leaseId}`);
    if (ttlMs !== undefined) lease.ttlMs = this.resolveTtl(ttlMs);
    lease.expiresAtMs = this.clock() + lease.ttlMs;
    return this.view(leaseId);
  }

  /** Releases a live lease now (one meter watcher less). */
  delete(leaseId: string): void {
    this.sweep();
    if (!this.leases.delete(leaseId)) throw new MeterLeaseError('unknown_lease', `no live meter lease ${leaseId}`);
    this.release();
  }

  /** Expires every lease whose time is up, releasing its watcher. Returns how many expired. */
  sweep(): number {
    const now = this.clock();
    let expired = 0;
    for (const [id, lease] of this.leases) {
      if (lease.expiresAtMs > now) continue;
      this.leases.delete(id);
      this.release();
      expired += 1;
    }
    return expired;
  }

  /** Read-only: live lease count, the default and the bounds, and the soonest expiry. Ids are not listed. */
  status(): MeterLeaseStatus {
    this.sweep();
    let soonest: number | undefined;
    for (const lease of this.leases.values()) {
      if (soonest === undefined || lease.expiresAtMs < soonest) soonest = lease.expiresAtMs;
    }
    return {
      active: this.leases.size,
      max: MAX_METER_LEASES,
      defaultTtlMs: this.defaultTtlMs,
      minTtlMs: MIN_METER_LEASE_MS,
      maxTtlMs: MAX_METER_LEASE_MS,
      soonestExpiresAt: soonest === undefined ? null : new Date(soonest).toISOString(),
    };
  }

  private resolveTtl(ttlMs: unknown): number {
    if (ttlMs === undefined) return this.defaultTtlMs;
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs)) {
      throw new MeterLeaseError('bad_ttl', 'ttlMs must be a number of milliseconds');
    }
    return clampMeterLeaseMs(ttlMs);
  }

  private view(leaseId: string): MeterLeaseView {
    const lease = this.leases.get(leaseId)!;
    return { leaseId, expiresAt: new Date(lease.expiresAtMs).toISOString(), ttlMs: lease.ttlMs };
  }
}
