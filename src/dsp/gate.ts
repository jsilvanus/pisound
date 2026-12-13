/**
 * Confirmation gate for every DSP write that this service makes on behalf of an HTTP caller.
 *
 * Flow: propose(items) → confirm(changeId, step 1) → [confirm(changeId, step 2) for PA zones]
 * → packets are built and sent, in order, only after the final confirmation.
 *
 * Two layers, both must be 'confirm' for the gate to be open (effective = the stricter of the two):
 * - hard: PISOUND_DSP_WRITE (env, or the `mode` option). Anything other than exactly 'confirm' is 'off'.
 * - soft: runtime switch, starts 'off' at every construction. Can never be 'confirm' while hard is 'off'.
 * 'off' refuses every proposal, so nothing reaches the DSP. Pure logic: no I/O except the injected `send`.
 *
 * Point ids are resolved through the effective catalog (raw key, slug or alias). Built-in catalog: the
 * hand rules apply unchanged (writable flag, legacy kinds, zone). Generated catalog (B11): a point is
 * writable only when the label layer says editable AND the watch config says editable AND the kind is a
 * verified editable kind (classes.ts). Unlabelled points are zone pa. Checked again at the final confirm.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  DEFAULT_NODE_ID,
  buildRecallPresetPacket,
  buildSetRawPacket,
} from '../protocol/london-di.js';
import { builtinBasePoints, objectIdBytes, type DspZone } from './points.js';
import { buildEffectiveCatalog, type EffectiveCatalog, type EffectivePoint } from './discovery/labels.js';
import { encodeEditable, isEditableKind } from './discovery/classes.js';
import { emptyWatchConfig, explicitEditable, type WatchConfig } from './discovery/watch.js';
import { GAIN_MAX_DB, GAIN_MIN_DB, dbToGainRaw, hzToFreqRaw } from './values.js';

export type DspWriteMode = 'off' | 'confirm';
export type DspPointValue = number | boolean;

/** Both layers of the general write gate and the effective mode (stricter of the two). */
export interface DspWriteGateState {
  hard: DspWriteMode;
  soft: DspWriteMode;
  effective: DspWriteMode;
}

/** Boost/cut limit in dB for EQ band points (chosen here; not stated in the design notes). */
export const BOOSTCUT_LIMIT_DB = 15;
export const FREQ_MIN_HZ = 20;
export const FREQ_MAX_HZ = 20000;
export const DEFAULT_TTL_MS = 300_000;
const MAX_AUDIT_ENTRIES = 200;
const MAX_PROPOSALS = 200;
const PA_PREFIX = 'SALI/PA CHANGE — ';

export type DspGateErrorCode =
  | 'dsp_write_disabled'
  | 'unknown_point'
  | 'not_writable'
  | 'not_editable'
  | 'unsupported_kind'
  | 'bad_value'
  | 'out_of_range'
  | 'no_items'
  | 'unknown_change'
  | 'expired'
  | 'wrong_step'
  | 'hash_mismatch'
  | 'already_applied'
  | 'hard_gate_off'
  | 'send_failed';

export class DspGateError extends Error {
  public readonly code: DspGateErrorCode;

  constructor(code: DspGateErrorCode, message: string) {
    super(message);
    this.name = 'DspGateError';
    this.code = code;
  }
}

export type ChangeItem =
  | { kind: 'point'; pointId: string; value: DspPointValue }
  | { kind: 'preset'; presetId: number; label: string; apply?: () => void }
  | { kind: 'reset'; label: string; apply: () => void }
  /** Generic write of an older mic/mix endpoint. `restatement` is the human line, e.g. "Mic Kapula 1: on → off". */
  | { kind: 'action'; label: string; zone: DspZone; restatement: string; apply: () => void };

export type ProposalStatus = 'pending' | 'applied' | 'expired' | 'failed';

export interface ProposalItemView {
  kind: 'point' | 'preset' | 'reset' | 'action';
  label: string;
  zone: DspZone;
  pointId?: string | undefined;
  presetId?: number | undefined;
  value?: DspPointValue | undefined;
}

export interface DspProposal {
  changeId: string;
  createdAt: string;
  expiresAt: string;
  status: ProposalStatus;
  items: ProposalItemView[];
  zones: DspZone[];
  requiresDoubleConfirmation: boolean;
  requiredConfirmations: 1 | 2;
  confirmationsDone: number;
  restatement: string;
  restatementHash: string;
  nextStep?: string | undefined;
  appliedAt?: string | undefined;
}

export interface DspAuditEntry {
  at: string;
  changeId?: string | undefined;
  action: 'propose' | 'confirm' | 'apply' | 'reject' | 'gate';
  detail: string;
}

export interface DspChangeGateOptions {
  /** Overrides PISOUND_DSP_WRITE. Anything other than 'confirm' is treated as 'off'. */
  mode?: DspWriteMode | undefined;
  send: (packet: Buffer) => void;
  now?: (() => number) | undefined;
  ttlMs?: number | undefined;
  /** Soft layer, runtime. Starts 'off' unless given here (tests). Never 'confirm' while hard is 'off'. */
  softMode?: DspWriteMode | undefined;
  /** Called after the soft layer changes (not at construction). */
  onChange?: ((state: DspWriteGateState) => void) | undefined;
  /** Current decoded value of a point, used only for the restatement. */
  getCurrent?: ((pointId: string) => DspPointValue | undefined) | undefined;
  /**
   * The catalog and watch config point ids are resolved against, read at each call so that a watch
   * change applies to the next proposal and the next final confirm. Default: the built-in hand catalog.
   */
  pointSource?: (() => DspPointSource) | undefined;
}

/** What point ids are resolved against: the effective catalog and the watch config (B11). */
export interface DspPointSource {
  catalog: EffectiveCatalog;
  watch: WatchConfig;
}

let builtinSource: DspPointSource | undefined;

/** The built-in hand catalog with an empty watch config. Used when no point source is given. */
export function builtinPointSource(): DspPointSource {
  builtinSource ??= { catalog: buildEffectiveCatalog('builtin', builtinBasePoints(), null), watch: emptyWatchConfig() };
  return builtinSource;
}

export interface ConfirmInput {
  step: number;
  restatementHash?: string | undefined;
}

interface ChangeRecord {
  proposal: DspProposal;
  items: ChangeItem[];
  expiresAtMs: number;
}

function formatNumber(value: number): string {
  return String(Number(value.toFixed(2)));
}

function formatValue(kind: string, value: DspPointValue): string {
  if (typeof value === 'number') {
    if (kind === 'frequency') return `${formatNumber(value)} Hz`;
    return `${formatNumber(value)} dB`;
  }
  if (kind === 'mute') return value ? 'muted' : 'unmuted';
  return value ? 'on' : 'off';
}

function requireNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new DspGateError('bad_value', `expected a finite number, got ${JSON.stringify(value)}`);
  }
  return value;
}

function requireBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new DspGateError('bad_value', `expected a boolean, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** Built-in hand catalog: the kinds the gate has always accepted for point writes. */
const LEGACY_WRITE_KINDS: ReadonlySet<string> = new Set(['gain', 'boostcut', 'frequency', 'mute', 'onoff', 'bypass', 'polarity']);

interface ResolvedPoint {
  point: EffectivePoint;
  /** True for the built-in hand catalog, whose existing rules apply unchanged. */
  legacy: boolean;
}

/** Resolves a point id (raw key, slug or alias) through the effective catalog and applies the write rules. */
function resolvePoint(pointId: string, source: DspPointSource): ResolvedPoint {
  const point = source.catalog.find(pointId);
  if (!point) {
    throw new DspGateError('unknown_point', `unknown DSP point: ${pointId}`);
  }
  const watchSetting = explicitEditable(source.catalog, source.watch, point);
  if (source.catalog.source === 'builtin') {
    if (!point.editable) {
      throw new DspGateError('not_writable', `DSP point is read only: ${pointId}`);
    }
    if (!LEGACY_WRITE_KINDS.has(point.kind)) {
      throw new DspGateError('unsupported_kind', `no write support for ${point.kind} points: ${pointId}`);
    }
    if (watchSetting === false) {
      throw new DspGateError('not_editable', `DSP point is set not editable in the watch config: ${pointId}`);
    }
    return { point, legacy: true };
  }
  // Generated catalog: default deny. Label layer, watch config and a verified editable kind must all allow it.
  if (!point.editable || watchSetting !== true || !isEditableKind(point.kind, point.verified)) {
    throw new DspGateError('not_editable', `DSP point is not editable: ${pointId}`);
  }
  return { point, legacy: false };
}

/** Checks a built-in point write value against the hand catalog's rules. Unchanged from before B11. */
function validateLegacyValue(pointId: string, kind: string, value: unknown): DspPointValue {
  switch (kind) {
    case 'gain': {
      const v = requireNumber(value);
      if (v < GAIN_MIN_DB || v > GAIN_MAX_DB) {
        throw new DspGateError('out_of_range', `${pointId}: gain must be between ${GAIN_MIN_DB} and ${GAIN_MAX_DB} dB`);
      }
      return v;
    }
    case 'boostcut': {
      const v = requireNumber(value);
      if (Math.abs(v) > BOOSTCUT_LIMIT_DB) {
        throw new DspGateError('out_of_range', `${pointId}: boost/cut must be within ±${BOOSTCUT_LIMIT_DB} dB`);
      }
      return v;
    }
    case 'frequency': {
      const v = requireNumber(value);
      if (v < FREQ_MIN_HZ || v > FREQ_MAX_HZ) {
        throw new DspGateError('out_of_range', `${pointId}: frequency must be between ${FREQ_MIN_HZ} and ${FREQ_MAX_HZ} Hz`);
      }
      return v;
    }
    case 'mute':
    case 'onoff':
    case 'bypass':
    case 'polarity':
      return requireBoolean(value);
    default:
      throw new DspGateError('unsupported_kind', `no write support for ${kind} points: ${pointId}`);
  }
}

/**
 * Checks a generated-catalog point write: type and fixed range, then the design min/max and the codec's
 * range from classes.ts. Only gain, frequency and mute reach here (resolvePoint).
 */
function validateEditableValue(pointId: string, point: EffectivePoint, value: unknown): DspPointValue {
  let checked: DspPointValue;
  if (point.kind === 'mute') {
    checked = requireBoolean(value);
  } else {
    const v = requireNumber(value);
    if (point.kind === 'gain' && (v < GAIN_MIN_DB || v > GAIN_MAX_DB)) {
      throw new DspGateError('out_of_range', `${pointId}: gain must be between ${GAIN_MIN_DB} and ${GAIN_MAX_DB} dB`);
    }
    if (point.kind === 'frequency' && (v < FREQ_MIN_HZ || v > FREQ_MAX_HZ)) {
      throw new DspGateError('out_of_range', `${pointId}: frequency must be between ${FREQ_MIN_HZ} and ${FREQ_MAX_HZ} Hz`);
    }
    checked = v;
  }
  if (encodeEditable(point.kind, point.verified, checked, { min: point.min, max: point.max }) === null) {
    throw new DspGateError('out_of_range', `${pointId}: value is outside the design range`);
  }
  return checked;
}

/** Validates a point write request against the source. Returns the resolved point and the validated value. */
function validatePointItem(
  pointId: string,
  value: unknown,
  source: DspPointSource,
): { point: EffectivePoint; value: DspPointValue; legacy: boolean } {
  const { point, legacy } = resolvePoint(pointId, source);
  const checked = legacy ? validateLegacyValue(pointId, point.kind, value) : validateEditableValue(pointId, point, value);
  return { point, value: checked, legacy };
}

/** Builds the SET (0x88) packet for a validated point write. */
function buildPointPacket(point: { objectAddress: number; paramId: number; kind: string }, value: DspPointValue): Buffer {
  const objectId = Buffer.from(objectIdBytes(point.objectAddress));
  let raw: number;
  switch (point.kind) {
    case 'gain':
      raw = dbToGainRaw(value as number);
      break;
    case 'frequency':
      raw = hzToFreqRaw(value as number);
      break;
    case 'boostcut':
      // UNVERIFIED: dB * 10000 is assumed for boost/cut. Confirm against a live read before enabling writes.
      raw = Math.round((value as number) * 10000);
      break;
    default:
      // mute / bypass / polarity / onoff: true = 1.
      raw = value ? 1 : 0;
      break;
  }
  return buildSetRawPacket(point.paramId, raw, DEFAULT_NODE_ID, objectId);
}

export class DspChangeGate {
  private readonly hard: DspWriteMode;
  private soft: DspWriteMode;
  private readonly onChange: ((state: DspWriteGateState) => void) | undefined;
  private readonly send: (packet: Buffer) => void;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly getCurrent: ((pointId: string) => DspPointValue | undefined) | undefined;
  private readonly pointSource: (() => DspPointSource) | undefined;
  private readonly records = new Map<string, ChangeRecord>();
  private readonly auditLog: DspAuditEntry[] = [];

  constructor(options: DspChangeGateOptions) {
    const envMode = process.env.PISOUND_DSP_WRITE;
    const requested = options.mode ?? envMode;
    this.hard = requested === 'confirm' ? 'confirm' : 'off';
    this.soft = options.softMode === 'confirm' && this.hard === 'confirm' ? 'confirm' : 'off';
    this.onChange = options.onChange;
    this.send = options.send;
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.getCurrent = options.getCurrent;
    this.pointSource = options.pointSource;
  }

  private currentSource(): DspPointSource {
    return this.pointSource ? this.pointSource() : builtinPointSource();
  }

  /** Effective mode: 'confirm' only when both layers are 'confirm'. */
  public getMode(): DspWriteMode {
    return this.getState().effective;
  }

  public getState(): DspWriteGateState {
    const effective: DspWriteMode = this.hard === 'confirm' && this.soft === 'confirm' ? 'confirm' : 'off';
    return { hard: this.hard, soft: this.soft, effective };
  }

  /**
   * Soft layer switch (runtime, HTTP PUT /api/v1/dsp/gate). Turning it on only allows proposals;
   * every write still needs its confirmations. Refused when the hard layer is 'off'.
   */
  public setSoft(mode: DspWriteMode): DspWriteGateState {
    const requested: DspWriteMode = mode === 'confirm' ? 'confirm' : 'off';
    if (requested === 'confirm' && this.hard !== 'confirm') {
      throw this.refuse('hard_gate_off', undefined, 'soft gate cannot be confirm while PISOUND_DSP_WRITE is off');
    }
    if (requested === this.soft) {
      return this.getState();
    }
    this.soft = requested;
    this.auditAdd({ action: 'gate', detail: `soft gate set to ${requested}` });
    const state = this.getState();
    this.onChange?.(state);
    return state;
  }

  /** Validates the changes and records a pending proposal. Nothing is sent. */
  public propose(items: ChangeItem[]): DspProposal {
    if (this.getMode() !== 'confirm') {
      throw this.refuse('dsp_write_disabled', undefined, 'proposal refused: write gate is off (hard or soft layer)');
    }
    if (items.length === 0) {
      throw this.refuse('no_items', undefined, 'proposal refused: no changes given');
    }

    const described: Array<{ view: ProposalItemView; line: string }> = [];
    try {
      for (const item of items) {
        described.push(this.describe(item));
      }
    } catch (err: unknown) {
      if (err instanceof DspGateError) {
        this.auditAdd({ action: 'reject', detail: `${err.code}: ${err.message}` });
      }
      throw err;
    }

    const zones = [...new Set(described.map((d) => d.view.zone))];
    const requiresDoubleConfirmation = zones.includes('pa');
    const requiredConfirmations: 1 | 2 = requiresDoubleConfirmation ? 2 : 1;
    const restatement = described.map((d) => d.line).join('\n');
    const restatementHash = createHash('sha256').update(restatement, 'utf8').digest('hex').slice(0, 16);

    const createdMs = this.now();
    const changeId = randomUUID();
    const proposal: DspProposal = {
      changeId,
      createdAt: new Date(createdMs).toISOString(),
      expiresAt: new Date(createdMs + this.ttlMs).toISOString(),
      status: 'pending',
      items: described.map((d) => d.view),
      zones,
      requiresDoubleConfirmation,
      requiredConfirmations,
      confirmationsDone: 0,
      restatement,
      restatementHash,
    };

    this.records.set(changeId, { proposal, items: [...items], expiresAtMs: createdMs + this.ttlMs });
    this.trimProposals();
    this.auditAdd({ changeId, action: 'propose', detail: `${items.length} item(s), zones ${zones.join(',')}, ${requiredConfirmations} confirmation(s)` });
    return this.view(changeId);
  }

  /**
   * Records one confirmation. Packets are sent only when the final step succeeds.
   * Non-final steps record progress and return the proposal with `nextStep`.
   */
  public confirm(changeId: string, input: ConfirmInput): DspProposal {
    const record = this.records.get(changeId);
    if (!record) {
      throw this.refuse('unknown_change', changeId, 'no such change');
    }
    const proposal = record.proposal;

    if (proposal.status === 'applied') {
      throw this.refuse('already_applied', changeId, 'change already applied');
    }
    if (proposal.status === 'failed') {
      throw this.refuse('send_failed', changeId, 'change failed during send; propose again');
    }
    if (proposal.status === 'expired' || this.now() >= record.expiresAtMs) {
      proposal.status = 'expired';
      throw this.refuse('expired', changeId, 'change expired');
    }
    if (this.getMode() !== 'confirm') {
      throw this.refuse('dsp_write_disabled', changeId, 'confirmation refused: write gate is off (hard or soft layer)');
    }

    const step = input.step;
    if (!Number.isInteger(step) || step !== proposal.confirmationsDone + 1 || step > proposal.requiredConfirmations) {
      throw this.refuse('wrong_step', changeId, `expected step ${proposal.confirmationsDone + 1}, got ${String(step)}`);
    }

    const isFinal = step === proposal.requiredConfirmations;
    if (isFinal && input.restatementHash !== proposal.restatementHash) {
      throw this.refuse('hash_mismatch', changeId, 'final step must carry the restatement hash');
    }
    if (input.restatementHash !== undefined && input.restatementHash !== proposal.restatementHash) {
      throw this.refuse('hash_mismatch', changeId, 'restatement hash does not match');
    }

    if (!isFinal) {
      proposal.confirmationsDone = step;
      proposal.nextStep = `Restate and confirm: ${proposal.restatement}`;
      this.auditAdd({ changeId, action: 'confirm', detail: `step ${step} recorded, awaiting final confirmation` });
      return this.view(changeId);
    }

    // Final step: build every packet first, then send in order.
    const actions = this.buildActions(record.items);
    proposal.confirmationsDone = step;
    this.auditAdd({ changeId, action: 'confirm', detail: `final step ${step} recorded` });
    try {
      for (const act of actions) {
        act();
      }
    } catch (err: unknown) {
      proposal.status = 'failed';
      const message = err instanceof Error ? err.message : String(err);
      this.auditAdd({ changeId, action: 'apply', detail: `send failed: ${message}` });
      throw new DspGateError('send_failed', `send failed: ${message}`);
    }
    proposal.status = 'applied';
    proposal.appliedAt = new Date(this.now()).toISOString();
    proposal.nextStep = undefined;
    this.auditAdd({ changeId, action: 'apply', detail: `${actions.length} action(s) sent` });
    return this.view(changeId);
  }

  /** Proposals, newest first. */
  public list(): DspProposal[] {
    return [...this.records.keys()].reverse().map((id) => this.view(id));
  }

  /** Audit ring buffer, oldest first, at most 200 entries. */
  public audit(): DspAuditEntry[] {
    return this.auditLog.map((e) => ({ ...e }));
  }

  private describe(item: ChangeItem): { view: ProposalItemView; line: string } {
    if (item.kind === 'point') {
      const { point, value } = validatePointItem(item.pointId, item.value, this.currentSource());
      const current = this.getCurrent?.(point.id);
      const currentText = current === undefined ? 'unknown' : formatValue(point.kind, current);
      const prefix = point.zone === 'pa' ? PA_PREFIX : '';
      return {
        view: { kind: 'point', label: point.label, zone: point.zone, pointId: point.id, value },
        line: `${prefix}${point.label}: ${currentText} → ${formatValue(point.kind, value)}`,
      };
    }
    if (item.kind === 'preset') {
      return {
        view: { kind: 'preset', label: item.label, zone: 'pa', presetId: item.presetId },
        line: `${PA_PREFIX}${item.label}: unknown → preset #${item.presetId}`,
      };
    }
    if (item.kind === 'reset') {
      return {
        view: { kind: 'reset', label: item.label, zone: 'pa' },
        line: `${PA_PREFIX}${item.label}: unknown → church defaults`,
      };
    }
    if (item.kind === 'action') {
      const prefix = item.zone === 'pa' ? PA_PREFIX : '';
      return {
        view: { kind: 'action', label: item.label, zone: item.zone },
        line: `${prefix}${item.restatement}`,
      };
    }
    throw new DspGateError('unsupported_kind', 'unknown change item kind');
  }

  private buildActions(items: ChangeItem[]): Array<() => void> {
    const actions: Array<() => void> = [];
    const source = this.currentSource();
    for (const item of items) {
      if (item.kind === 'point') {
        const { point, value } = validatePointItem(item.pointId, item.value, source);
        const packet = buildPointPacket(point, value);
        actions.push(() => this.send(packet));
      } else if (item.kind === 'preset') {
        if (item.apply) {
          const apply = item.apply;
          actions.push(() => apply());
        } else {
          const packet = buildRecallPresetPacket(item.presetId);
          actions.push(() => this.send(packet));
        }
      } else {
        // reset and action items: the caller's apply runs the older manager method with absolute values.
        const apply = item.apply;
        actions.push(() => apply());
      }
    }
    return actions;
  }

  private view(changeId: string): DspProposal {
    const rec = this.records.get(changeId);
    if (!rec) throw new DspGateError('unknown_change', 'no such change');
    const p = rec.proposal;
    return {
      ...p,
      items: p.items.map((i) => ({ ...i })),
      zones: [...p.zones],
    };
  }

  private trimProposals(): void {
    while (this.records.size > MAX_PROPOSALS) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }

  private auditAdd(entry: { changeId?: string; action: DspAuditEntry['action']; detail: string }): void {
    this.auditLog.push({
      at: new Date(this.now()).toISOString(),
      action: entry.action,
      detail: entry.detail,
      ...(entry.changeId !== undefined ? { changeId: entry.changeId } : {}),
    });
    while (this.auditLog.length > MAX_AUDIT_ENTRIES) {
      this.auditLog.shift();
    }
  }

  /** Records a refusal in the audit log and returns the error to throw. */
  private refuse(code: DspGateErrorCode, changeId: string | undefined, message: string): DspGateError {
    this.auditAdd({ ...(changeId !== undefined ? { changeId } : {}), action: 'reject', detail: `${code}: ${message}` });
    return new DspGateError(code, message);
  }
}
