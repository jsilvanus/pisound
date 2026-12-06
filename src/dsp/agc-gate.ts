/**
 * Gate for the agc-pi fader rider loop (AgcGate). Separate from the general DSP write gate (gate.ts).
 *
 * The rider runs every 100 ms, so it never goes through the proposal flow. When the gate is 'bypass'
 * and a channel's AGC mode is 'agc-pi', its fader packets are sent directly. The general write gate is
 * not consulted for these sends. Nothing else may use this gate.
 *
 * Two layers, both must be 'bypass' for the effective mode to be 'bypass' (the stricter of the two):
 * - hard: PISOUND_AGC_WRITE (env, or the `mode` option). Exactly 'bypass' is 'bypass'; anything else is 'off'.
 * - soft: runtime switch, starts 'off' at every construction. Can never be 'bypass' while hard is 'off'.
 */

export type AgcGateMode = 'off' | 'bypass';

export interface AgcGateState {
  hard: AgcGateMode;
  soft: AgcGateMode;
  effective: AgcGateMode;
}

export class AgcGateError extends Error {
  public readonly code: 'hard_gate_off';

  constructor(code: 'hard_gate_off', message: string) {
    super(message);
    this.name = 'AgcGateError';
    this.code = code;
  }
}

export interface AgcGateOptions {
  /** Overrides PISOUND_AGC_WRITE. Exactly 'bypass' is 'bypass'; anything else is 'off'. */
  mode?: AgcGateMode | string | undefined;
  /** Soft layer at construction (tests). Ignored unless hard is 'bypass'. Default 'off'. */
  softMode?: AgcGateMode | undefined;
  /** Called after the soft layer changes (not at construction). */
  onChange?: ((state: AgcGateState) => void) | undefined;
}

export class AgcGate {
  private readonly hard: AgcGateMode;
  private soft: AgcGateMode;
  private readonly onChange: ((state: AgcGateState) => void) | undefined;

  constructor(options: AgcGateOptions = {}) {
    const requested = options.mode ?? process.env.PISOUND_AGC_WRITE;
    this.hard = requested === 'bypass' ? 'bypass' : 'off';
    this.soft = options.softMode === 'bypass' && this.hard === 'bypass' ? 'bypass' : 'off';
    this.onChange = options.onChange;
  }

  public getState(): AgcGateState {
    const effective: AgcGateMode = this.hard === 'bypass' && this.soft === 'bypass' ? 'bypass' : 'off';
    return { hard: this.hard, soft: this.soft, effective };
  }

  /**
   * Soft layer switch (runtime). Turning it off is immediate. Turning it on is refused while hard is 'off'.
   * Throws AgcGateError hard_gate_off in that case.
   */
  public setSoft(mode: AgcGateMode): AgcGateState {
    const requested: AgcGateMode = mode === 'bypass' ? 'bypass' : 'off';
    if (requested === 'bypass' && this.hard !== 'bypass') {
      throw new AgcGateError('hard_gate_off', 'AGC soft gate cannot be bypass while PISOUND_AGC_WRITE is off');
    }
    if (requested === this.soft) {
      return this.getState();
    }
    this.soft = requested;
    const state = this.getState();
    this.onChange?.(state);
    return state;
  }
}
