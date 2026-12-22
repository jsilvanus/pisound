/**
 * PA feedback guard. A reported feedback (from pivoice) can mute the PA, and nothing else.
 *
 * Modes, ordered off < alert < mute. Effective = the lower of the two layers:
 * - hard: PISOUND_FEEDBACK_GUARD (env, or the `mode` option). 'alert' and 'mute' are honoured, anything else is 'off'.
 * - soft: runtime switch. Starts at PISOUND_FEEDBACK_GUARD_START (default off), never above alert at start-up,
 *   so mute is never on after a restart. Cannot be above hard. A restart always returns to the env start value.
 *
 * 'alert' only records the report. 'mute' sends mute = 1 to the two Main (PA) outputs, and nothing else:
 * there is no unmute and no level change in this module. Unmuting is done by a person through the
 * normal gate. Turning the soft layer to 'mute' is the PA arming step: it needs the exact restatement
 * (ARMING_RESTATEMENT) so the action is written out in full. Its two confirmations are given in the
 * project thread, not through this API. The write bypasses the general DSP write gate on purpose,
 * like the AGC gate, and is limited to the fixed points below.
 */

import { DEFAULT_NODE_ID, buildSetMutePacket } from '../protocol/london-di.js';
import { objectIdBytes } from './points.js';

export type FeedbackGuardMode = 'off' | 'alert' | 'mute';

/** PA outputs (Main L / Main R mute). Object 361 (00 01 69), params 32 and 33 (points doc). */
export const FEEDBACK_MUTE_TARGETS = Object.freeze([
  { key: 'main.l.mute', object: 361, param: 32 },
  { key: 'main.r.mute', object: 361, param: 33 },
] as const);

export const ARMING_RESTATEMENT =
  'Mute Main L and Main R (object 361, params 32 and 33) on a confirmed feedback report; never unmute';

const RANK: Record<FeedbackGuardMode, number> = { off: 0, alert: 1, mute: 2 };
const MAX_EVENTS = 50;

export class FeedbackGuardError extends Error {
  public readonly code: 'hard_gate_off' | 'restatement_required';
  constructor(code: 'hard_gate_off' | 'restatement_required', message: string) {
    super(message);
    this.name = 'FeedbackGuardError';
    this.code = code;
  }
}

export interface FeedbackReport {
  freqHz: number;
  levelDbfs: number;
  prominenceDb: number;
  growthDb: number;
  windows: number;
  at: number;
  source?: string | undefined;
}

export interface FeedbackGuardEvent {
  at: number;
  report: FeedbackReport;
  effective: FeedbackGuardMode;
  action: 'none' | 'alert' | 'mute';
  sent: number;
  error?: string;
}

export interface FeedbackGuardState {
  hard: FeedbackGuardMode;
  soft: FeedbackGuardMode;
  effective: FeedbackGuardMode;
  mutedByGuard: boolean;
  mutedAt: number | null;
  events: FeedbackGuardEvent[];
}

export interface FeedbackGuardOptions {
  mode?: string | undefined;
  softMode?: FeedbackGuardMode | undefined;
  /** Sends one packet to the DSP. Only the fixed Main mute packets pass through here. */
  send: (packet: Buffer) => void;
  now?: () => number;
  onChange?: ((state: FeedbackGuardState) => void) | undefined;
}

function parseMode(value: unknown): FeedbackGuardMode {
  return value === 'alert' || value === 'mute' ? value : 'off';
}

function lowerMode(a: FeedbackGuardMode, b: FeedbackGuardMode): FeedbackGuardMode {
  return RANK[a] <= RANK[b] ? a : b;
}

export class FeedbackGuard {
  private readonly hard: FeedbackGuardMode;
  private soft: FeedbackGuardMode;
  private mutedByGuard = false;
  private mutedAt: number | null = null;
  private readonly events: FeedbackGuardEvent[] = [];
  private readonly send: (packet: Buffer) => void;
  private readonly now: () => number;
  private readonly onChange: ((state: FeedbackGuardState) => void) | undefined;

  constructor(options: FeedbackGuardOptions) {
    this.hard = parseMode(options.mode ?? process.env.PISOUND_FEEDBACK_GUARD);
    // Start-up value of the soft layer: from PISOUND_FEEDBACK_GUARD_START (or the option), never above alert,
    // so mute is never on at start-up, and never above hard.
    const requested = parseMode(options.softMode ?? process.env.PISOUND_FEEDBACK_GUARD_START);
    this.soft = lowerMode(lowerMode(requested, 'alert'), this.hard);
    this.send = options.send;
    this.now = options.now ?? Date.now;
    this.onChange = options.onChange;
  }

  public getState(): FeedbackGuardState {
    const effective = RANK[this.hard] <= RANK[this.soft] ? this.hard : this.soft;
    return {
      hard: this.hard,
      soft: this.soft,
      effective,
      mutedByGuard: this.mutedByGuard,
      mutedAt: this.mutedAt,
      events: this.events.map((e) => ({ ...e, report: { ...e.report } })),
    };
  }

  /** Soft layer switch. Moving to 'mute' needs the exact restatement; that is the arming step. */
  public setSoft(mode: FeedbackGuardMode, restatement?: string): FeedbackGuardState {
    if (RANK[mode] > RANK[this.hard]) {
      throw new FeedbackGuardError('hard_gate_off', `feedback guard soft layer cannot be ${mode} while PISOUND_FEEDBACK_GUARD is ${this.hard}`);
    }
    if (mode === 'mute' && this.soft !== 'mute' && restatement !== ARMING_RESTATEMENT) {
      throw new FeedbackGuardError('restatement_required', `arming mute needs the exact restatement: "${ARMING_RESTATEMENT}"`);
    }
    if (mode !== this.soft) {
      this.soft = mode;
      this.onChange?.(this.getState());
    }
    return this.getState();
  }

  /** Clears the banner only. Does not touch the DSP. */
  public clearBanner(): FeedbackGuardState {
    this.mutedByGuard = false;
    this.mutedAt = null;
    return this.getState();
  }

  /** Handles one confirmed report from pivoice. Never unmutes. */
  public onReport(report: FeedbackReport): FeedbackGuardEvent {
    const at = this.now();
    const effective = RANK[this.hard] <= RANK[this.soft] ? this.hard : this.soft;
    const event: FeedbackGuardEvent = { at, report: { ...report }, effective, action: 'none', sent: 0 };
    if (effective === 'alert') {
      event.action = 'alert';
    } else if (effective === 'mute') {
      try {
        for (const target of FEEDBACK_MUTE_TARGETS) {
          this.send(buildSetMutePacket(target.param, true, DEFAULT_NODE_ID, Buffer.from(objectIdBytes(target.object))));
          event.sent++;
        }
        event.action = 'mute';
        this.mutedByGuard = true;
        this.mutedAt = at;
      } catch (err: unknown) {
        event.action = 'mute';
        event.error = err instanceof Error ? err.message : String(err);
      }
    }
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.onChange?.(this.getState());
    return event;
  }
}
