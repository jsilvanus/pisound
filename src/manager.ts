import { EventEmitter } from 'node:events';
import { DEFAULT_CHANNELS } from './channels.js';
import {
  DEFAULT_MIXES,
  INPUT_PROFILES,
  KNOWN_PRESETS,
  type AgcConfig,
  type AudioMixConfig,
  type ChannelEqState,
  type ChannelMixSend,
  type InputProfileId,
  type MicChannelConfig,
  type MicChannelState,
  type MicGroup,
  type MixMasterState,
  type RoutingPreset,
  type RoutingPresetKey,
  type SoundwebConnectionStatus,
  type SoundwebProbeResult,
  type EcosystemProbeResult,
  type SystemSoundSnapshot,
} from './types.js';
import {
  DEFAULT_NODE_ID,
  DEFAULT_OBJECT_ID,
  MSG_SET,
  MSG_SET_PERCENT,
  buildRecallPresetPacket,
  buildSetGainPercentPacket,
  buildSetMutePacket,
  buildSubscribePercentPacket,
  buildSubscribeStatePacket,
  paramIdForChannelGain,
  paramIdForChannelMute,
} from './protocol/london-di.js';
import { SoundwebClient } from './soundweb/client.js';
import { SoundwebSimulator } from './soundweb/simulator.js';
import { DSP_OBJECTS, loadEffectiveCatalog, type DspZone } from './dsp/points.js';
import { DspValueCache, parseValueMessage, rawKeyOf } from './dsp/values.js';
import {
  buildCatalogTree,
  buildValueItem,
  findCatalogPoint,
  type CatalogPointView,
  type CatalogQuery,
  type CatalogTreeView,
} from './dsp/discovery/catalog-view.js';
import {
  SubscriptionManager,
  planDspSubscriptions,
  readSubscriptionTiming,
  WATCHDOG_TICK_MS,
} from './dsp/discovery/subscriptions.js';
import {
  METER_LEASE_SWEEP_MS,
  MeterLeases,
  readMeterLeaseDefaultMs,
  type MeterLeaseStatus,
  type MeterLeaseView,
} from './dsp/discovery/meter-leases.js';
import { SweepRunner, SweepWaiter, readSweepMax, type SweepIo, type SweepJob } from './dsp/discovery/sweep.js';
import { buildDriftReport, sha256OfFile, type DriftReport } from './dsp/discovery/drift.js';
import {
  DspChangeGate,
  builtinPointSource,
  type ChangeItem,
  type DspPointSource,
  type DspProposal,
  type DspWriteGateState,
  type DspWriteMode,
  type DspPointValue,
} from './dsp/gate.js';
import { AgcGate, type AgcGateMode, type AgcGateState } from './dsp/agc-gate.js';
import { FeedbackGuard, type FeedbackGuardMode, type FeedbackGuardState, type FeedbackReport } from './dsp/feedback-guard.js';
import type { EffectiveCatalog } from './dsp/discovery/labels.js';
import {
  WatchStore,
  applyPointPatch,
  assertEditableChange,
  buildWatchView,
  canonicalTarget,
  canonicalizeWatch,
  checkBudget,
  parseWatchConfig,
  parseWatchPatch,
  readSubscriptionBudget,
  resolveWatch,
  WatchError,
  type WatchConfig,
  type WatchEntry,
  type WatchPatch,
  type WatchPointSetting,
  type WatchView,
} from './dsp/discovery/watch.js';

/**
 * A problem with the input found before anything is proposed or changed.
 * `code` is mapped to an HTTP status by the server: not_found 404, bad_value 400, no_master_mute 409.
 */
export class ManagerInputError extends Error {
  public readonly code: 'not_found' | 'bad_value' | 'no_master_mute';

  constructor(code: 'not_found' | 'bad_value' | 'no_master_mute', message: string) {
    super(message);
    this.name = 'ManagerInputError';
    this.code = code;
  }
}

const onOff = (on: boolean): string => (on ? 'on' : 'off');
/** One decimal at most, no trailing zeros: 80 -> "80", 62.5 -> "62.5". */
const fmtPercent = (n: number): string => String(Number(n.toFixed(1)));
/** Short names used in restatements. Unknown (custom) mixes fall back to their configured name. */
const MIX_SHORT_NAMES: Record<string, string> = { sali: 'Puhemikit', striimi: 'Striimi', webradio: 'Web Radio' };

/** Zone of a mix: Sali (PA) is pa, Striimi is stream, Web Radio is radio. Custom mixes count as pa. */
function zoneForMix(mixId: string): DspZone {
  if (mixId === 'striimi') return 'stream';
  if (mixId === 'webradio') return 'radio';
  return 'pa';
}

export interface SoundManagerOptions {
  mode?: 'production' | 'simulation';
  host?: string;
  port?: number;
  channels?: MicChannelConfig[];
  mixes?: AudioMixConfig[];
  initialPreset?: RoutingPresetKey;
  enableAutoPiLoop?: boolean;
  /** Hard layer of the DSP write gate. Overrides PISOUND_DSP_WRITE. Default: from the environment (off). */
  dspWriteMode?: DspWriteMode | undefined;
  /** Soft layer of the DSP write gate (runtime). Default 'off' at every start-up. Ignored unless hard is 'confirm'. */
  dspSoftMode?: DspWriteMode | undefined;
  /** Hard layer of the AGC gate. Overrides PISOUND_AGC_WRITE. Default: from the environment (off). */
  agcWriteMode?: AgcGateMode | undefined;
  /** Soft layer of the AGC gate (runtime). Default 'off' at every start-up. Ignored unless hard is 'bypass'. */
  agcSoftMode?: AgcGateMode | undefined;
  /** Hard layer of the feedback guard. Overrides PISOUND_FEEDBACK_GUARD. Default: from the environment (off). */
  feedbackGuardMode?: string | undefined;
  feedbackGuardSoftMode?: FeedbackGuardMode | undefined;
  /** Effective catalog for the watch config. Default: loadEffectiveCatalog() from the environment. */
  effectiveCatalog?: EffectiveCatalog | undefined;
  /** Watch config file. Default: PISOUND_DSP_WATCH_PATH. Unset means the config is kept in memory only. */
  dspWatchPath?: string | undefined;
  /** Subscription budget. Default: PISOUND_DSP_MAX_SUBS, else 800. */
  dspMaxSubs?: number | undefined;
  /** Cap on points per one-shot sweep. Default: PISOUND_DSP_SWEEP_MAX, else 5000. */
  dspSweepMax?: number | undefined;
}

/** Result of changing one point's watch entry. */
export interface WatchPointResult {
  target: { point: string };
  /** The stored entry for the point, or null when nothing is set. */
  entry: WatchEntry | null;
  effective: WatchPointSetting;
  budget: { max: number; used: number };
}

export class SoundManager extends EventEmitter {
  public readonly mode: 'production' | 'simulation';
  private channels = new Map<string, MicChannelState>();
  private channelIndexMap = new Map<number, MicChannelState>();
  private mixConfigs = new Map<string, AudioMixConfig>();
  private mixMasterStates = new Map<string, MixMasterState>();
  private currentPreset: RoutingPreset;
  private soundweb: SoundwebClient | SoundwebSimulator;
  private autoPiTimer: NodeJS.Timeout | null = null;
  private channelHoldTimers = new Map<string, number>();
  private readonly dspCache = new DspValueCache();
  private readonly dspGate: DspChangeGate;
  private readonly agcGate: AgcGate;
  private readonly feedbackGuard: FeedbackGuard;
  private readonly watchStore: WatchStore;
  private readonly watchMaxSubs: number;
  private readonly watchWarnings: string[];
  private readonly subscriptions: SubscriptionManager;
  private readonly subscriptionWatchdog: NodeJS.Timeout;
  private readonly meterLeases: MeterLeases;
  private readonly meterLeaseSweep: NodeJS.Timeout;
  private readonly sweepWaiter = new SweepWaiter();
  private readonly sweeps: SweepRunner;
  private readonly injectedCatalog: EffectiveCatalog | undefined;
  private effectiveCatalogPromise: Promise<EffectiveCatalog> | undefined;
  /** The catalog once loaded. Used synchronously by the value listener (dsp_value carries the raw key). */
  private loadedCatalog: EffectiveCatalog | undefined;

  constructor(options: SoundManagerOptions = {}) {
    super();
    this.mode = options.mode || (process.env.PISOUND_MODE === 'production' ? 'production' : 'simulation');
    this.currentPreset = KNOWN_PRESETS[options.initialPreset || 'normal'];

    const watchPath = options.dspWatchPath ?? (process.env.PISOUND_DSP_WATCH_PATH?.trim() || undefined);
    this.watchStore = new WatchStore(watchPath);
    this.injectedCatalog = options.effectiveCatalog;
    const budget = readSubscriptionBudget();
    this.watchMaxSubs = options.dspMaxSubs ?? budget.max;
    this.watchWarnings = budget.warnings;

    // 1. Configure audio mixes (Sali, Striimi, WebRadio, or custom)
    const mixList = options.mixes || DEFAULT_MIXES;
    for (const mix of mixList) {
      this.mixConfigs.set(mix.id, mix);
      this.mixMasterStates.set(mix.id, {
        id: mix.id,
        name: mix.name,
        controlType: mix.controlType,
        volumePercent: mix.defaultMasterVolume,
        isMuted: false,
      });
    }

    // 2. Configure channels
    const channelConfigs = options.channels || DEFAULT_CHANNELS;
    const now = new Date().toISOString();

    for (const cfg of channelConfigs) {
      const profileKey = cfg.defaultProfile || 'speech';
      const profileDef = INPUT_PROFILES[profileKey];

      const isDefaultOn =
        cfg.id === 'kapula1' || cfg.id === 'wired1' || cfg.id === 'wired3';

      // Build mix routing table for this channel
      const channelMixes: Record<string, ChannelMixSend> = {};
      for (const mix of this.mixConfigs.values()) {
        let enabled = mix.defaultEnabled;
        let volumePercent = profileDef.defaultVolume;

        // Specific church acoustic rule: Ambient mic (wired12 Parvi) must NEVER route into Sali (PA)!
        if (cfg.id === 'wired12' && mix.id === 'sali') {
          enabled = false;
          volumePercent = 0;
        } else if (mix.id === 'sali') {
          enabled = isDefaultOn;
          volumePercent = profileDef.defaultVolume; // Sali has its own profile default fader
        }

        channelMixes[mix.id] = { enabled, volumePercent };
      }

      const state: MicChannelState = {
        ...cfg,
        isOn: isDefaultOn,
        volumePercent: profileDef.defaultVolume,
        baseVolumePercent: profileDef.defaultVolume,
        profile: profileKey,
        eq: { ...profileDef.defaultEq },
        agc: { ...profileDef.defaultAgc },
        signalPresent: false,
        agcDryRun: false,
        peakDbfs: -60, // ambient silence floor
        lastChangedAt: now,
        mixes: channelMixes,
      };

      this.channels.set(cfg.id, state);
      this.channelIndexMap.set(cfg.channelIndex, state);
    }

    if (this.mode === 'production') {
      const host = options.host || process.env.PISOUND_SOUNDWEB_HOST || '192.168.1.30';
      const port = options.port || parseInt(process.env.PISOUND_SOUNDWEB_PORT || '1023', 10);
      this.soundweb = new SoundwebClient({ host, port });
    } else {
      this.soundweb = new SoundwebSimulator();
    }

    this.subscriptions = new SubscriptionManager({
      send: (packet) => this.soundweb.send(packet),
      stale: this.dspCache,
      timing: readSubscriptionTiming(),
    });
    this.subscriptionWatchdog = setInterval(() => this.subscriptions.checkStale(), WATCHDOG_TICK_MS);
    this.subscriptionWatchdog.unref();
    // Meter leases (B16): a lease is one meter watcher. The sweep releases leases that were not renewed,
    // so meters go off within their ttl even when the client has vanished.
    this.meterLeases = new MeterLeases({
      acquire: () => this.subscriptions.acquireMeters(),
      release: () => this.subscriptions.releaseMeters(),
      defaultTtlMs: readMeterLeaseDefaultMs(),
    });
    this.meterLeaseSweep = setInterval(() => this.meterLeases.sweep(), METER_LEASE_SWEEP_MS);
    this.meterLeaseSweep.unref();

    const sweepIo: SweepIo = {
      send: (packet) => this.soundweb.send(packet),
      managed: (objectAddress, paramId) =>
        this.subscriptions.isSubscribed(objectAddress, paramId, 'state') ||
        this.subscriptions.isSubscribed(objectAddress, paramId, 'percent'),
      hasValue: (objectAddress, paramId) => this.dspCache.getAt(objectAddress, paramId) !== undefined,
      waiter: this.sweepWaiter,
    };
    this.sweeps = new SweepRunner({
      catalog: () => this.getEffectiveCatalog(),
      io: sweepIo,
      maxPoints: options.dspSweepMax ?? readSweepMax(),
      readEnabled: () => (process.env.PISOUND_DSP_READ ?? '1') !== '0',
    });

    this.dspGate = new DspChangeGate({
      mode: options.dspWriteMode,
      softMode: options.dspSoftMode,
      send: (packet) => {
        this.soundweb.send(packet);
      },
      onChange: (state) => {
        this.emit('gate_change', state);
      },
      getCurrent: (pointId) => this.getDspPointValue(pointId),
      pointSource: () => this.dspPointSource(),
    });

    this.agcGate = new AgcGate({
      mode: options.agcWriteMode,
      softMode: options.agcSoftMode,
      onChange: (state) => {
        this.emit('agc_gate_change', state);
      },
    });

    this.feedbackGuard = new FeedbackGuard({
      mode: options.feedbackGuardMode,
      softMode: options.feedbackGuardSoftMode,
      send: (packet) => {
        this.soundweb.send(packet);
      },
      onChange: (state) => {
        this.emit('feedback_guard_change', state);
      },
    });

    this.setupSoundwebListeners();

    if (options.enableAutoPiLoop !== false) {
      this.startAutoPiLoop();
    }
  }

  public getDspHealth() {
    const base = { status: this.soundweb.getStatus(), mode: this.mode };
    if (this.soundweb instanceof SoundwebClient) {
      return {
        ...base,
        host: this.soundweb.host,
        port: this.soundweb.port,
        lastError: this.soundweb.lastError,
        lastConnectedAt: this.soundweb.lastConnectedAt,
        lastAttemptAt: this.soundweb.lastAttemptAt,
      };
    }
    return base;
  }

  public getSnapshot(): SystemSoundSnapshot {
    const channelList = Array.from(this.channels.values());
    const activeWireless = channelList.filter((c) => c.isWireless && c.isOn).length;
    const activeWired = channelList.filter((c) => !c.isWireless && c.isOn).length;

    let host = 'simulated';
    let port = 1023;
    if (this.soundweb instanceof SoundwebClient) {
      host = this.soundweb.host;
      port = this.soundweb.port;
    }

    return {
      service: 'pisound',
      status: this.soundweb.getStatus(),
      host,
      port,
      mode: this.mode,
      currentPreset: this.currentPreset,
      activeWirelessCount: activeWireless,
      activeWiredCount: activeWired,
      mixes: this.getMixMasterStates(),
      channels: channelList,
      timestamp: new Date().toISOString(),
    };
  }

  public getMode(): 'production' | 'simulation' {
    return this.mode;
  }

  /** Latest raw / percent values seen for DSP catalog points (fed by subscriptions). */
  public getDspCache(): DspValueCache {
    return this.dspCache;
  }

  public getSoundwebStatus(): SoundwebConnectionStatus {
    return this.soundweb.getStatus();
  }

  public getHost(): string {
    return this.soundweb instanceof SoundwebClient ? this.soundweb.host : 'simulated';
  }

  public getPort(): number {
    return this.soundweb instanceof SoundwebClient ? this.soundweb.port : 1023;
  }

  public getActiveWirelessCount(): number {
    return Array.from(this.channels.values()).filter((c) => c.isWireless && c.isOn).length;
  }

  public getActiveWiredCount(): number {
    return Array.from(this.channels.values()).filter((c) => !c.isWireless && c.isOn).length;
  }

  public async probeSoundweb(timeoutMs = 1500): Promise<SoundwebProbeResult> {
    const probeRes = await this.soundweb.probe(timeoutMs);
    const host = this.getHost();
    const port = this.getPort();
    const err = 'error' in probeRes ? probeRes.error : undefined;
    return {
      reachable: probeRes.reachable,
      host,
      port,
      mode: this.mode,
      status: this.getSoundwebStatus(),
      ...(probeRes.latencyMs !== undefined ? { latencyMs: probeRes.latencyMs } : {}),
      ...(err ? { error: err } : {}),
    };
  }

  public async probe(options?: { gatewayUrl?: string | undefined; timeoutMs?: number | undefined } | undefined): Promise<EcosystemProbeResult> {
    const soundwebRes = await this.probeSoundweb(options?.timeoutMs);
    let gatewayRes: { reachable: boolean; url?: string; latencyMs?: number; error?: string } | undefined;

    const gwUrl = (options?.gatewayUrl || process.env.PISOUND_GATEWAY_HTTP_URL || 'http://127.0.0.1:3100').replace(/\/+$/, '');
    try {
      const start = Date.now();
      const res = await fetch(`${gwUrl}/health`, { signal: AbortSignal.timeout(options?.timeoutMs ?? 1500) });
      gatewayRes = {
        reachable: res.ok,
        url: gwUrl,
        latencyMs: Date.now() - start,
      };
    } catch (err: unknown) {
      gatewayRes = {
        reachable: false,
        url: gwUrl,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    return {
      ok: soundwebRes.reachable,
      service: 'pisound',
      soundweb: soundwebRes,
      gateway: gatewayRes,
      telemetry: {
        running: true,
        host: process.env.PISOUND_GATEWAY_HOST || '127.0.0.1',
        port: parseInt(process.env.PISOUND_GATEWAY_PORT || '3102', 10),
      },
      timestamp: new Date().toISOString(),
    };
  }

  public getMixes(): AudioMixConfig[] {
    return Array.from(this.mixConfigs.values());
  }

  public getMixMasterStates(): MixMasterState[] {
    return Array.from(this.mixMasterStates.values());
  }

  public getMixMasterState(mixId: string): MixMasterState | undefined {
    return this.mixMasterStates.get(mixId);
  }

  public getMix(mixId: string): {
    config: AudioMixConfig;
    master: MixMasterState;
    channels: Array<{
      id: string;
      name: string;
      role: string;
      group: MicGroup;
      channelIndex: number;
      send: ChannelMixSend;
      peakDbfs: number;
    }>;
  } {
    const config = this.mixConfigs.get(mixId);
    const master = this.mixMasterStates.get(mixId);
    if (!config || !master) {
      throw new Error(`Unknown mix: ${mixId}`);
    }

    const channels = Array.from(this.channels.values()).map((ch) => ({
      id: ch.id,
      name: ch.name,
      role: ch.role,
      group: ch.group,
      channelIndex: ch.channelIndex,
      send: ch.mixes[mixId] || { enabled: false, volumePercent: 0 },
      peakDbfs: ch.peakDbfs,
    }));

    return { config, master, channels };
  }

  public setMixMasterVolume(mixId: string, volumePercent: number): MixMasterState {
    const master = this.mixMasterStates.get(mixId);
    const config = this.mixConfigs.get(mixId);
    if (!master || !config) {
      throw new Error(`Unknown mix: ${mixId}`);
    }

    const clamped = Math.max(0, Math.min(100, Math.round(volumePercent)));
    master.volumePercent = clamped;

    if (config.objectId) {
      const objId = Buffer.from(config.objectId);
      const paramId = config.masterParamId ?? 0;
      this.soundweb.send(buildSetGainPercentPacket(paramId, clamped, config.nodeId, objId));
    }

    this.emit('mix_master_change', master);
    return master;
  }

  public setMixMasterMute(mixId: string, isMuted: boolean): MixMasterState {
    const master = this.mixMasterStates.get(mixId);
    const config = this.mixConfigs.get(mixId);
    if (!master || !config) {
      throw new Error(`Unknown mix: ${mixId}`);
    }
    if (config.masterMuteParamId === undefined) {
      // Nothing is sent and local state is left untouched.
      throw Object.assign(new Error('no_master_mute'), { code: 'no_master_mute' });
    }

    master.isMuted = isMuted;

    if (config.objectId) {
      const objId = Buffer.from(config.objectId);
      this.soundweb.send(buildSetMutePacket(config.masterMuteParamId, isMuted, config.nodeId, objId));
    }

    this.emit('mix_master_change', master);
    return master;
  }

  public setMixChannel(
    mixId: string,
    channelId: string,
    send: { enabled?: boolean; volumePercent?: number }
  ): ChannelMixSend {
    const config = this.mixConfigs.get(mixId);
    if (!config) {
      throw new Error(`Unknown mix: ${mixId}`);
    }

    const channel = this.channels.get(channelId);
    if (!channel) {
      throw new Error(`Microphone channel not found: ${channelId}`);
    }

    const currentSend = channel.mixes[mixId] || {
      enabled: config.defaultEnabled,
      volumePercent: 75,
    };

    if (send.enabled !== undefined) {
      currentSend.enabled = send.enabled;
      const { nodeId, objectId, muteParam } = this.getChannelSendParams(channel);
      this.soundweb.send(buildSetMutePacket(muteParam, !send.enabled, nodeId, objectId));
    }

    if (send.volumePercent !== undefined) {
      if (config.controlType === 'toggle') {
        throw new Error(
          `Mix '${mixId}' (${config.name}) is a toggle mix (on/off routing only); per-channel gain faders are not supported.`
        );
      }
      currentSend.volumePercent = Math.max(0, Math.min(100, Math.round(send.volumePercent)));
      const { nodeId, objectId, gainParam } = this.getChannelSendParams(channel);
      this.soundweb.send(buildSetGainPercentPacket(gainParam, currentSend.volumePercent, nodeId, objectId));
    }

    channel.mixes[mixId] = currentSend;
    channel.lastChangedAt = new Date().toISOString();

    // If setting default stream mix, keep top-level volumePercent in sync
    if (mixId === 'striimi') {
      channel.volumePercent = currentSend.volumePercent;
      channel.baseVolumePercent = currentSend.volumePercent;
    }

    this.emit('mix_channel_change', { mixId, channelId, send: currentSend });
    this.emit('mic_change', channel);
    return currentSend;
  }

  public toggleMixChannel(mixId: string, channelId: string): ChannelMixSend {
    const channel = this.channels.get(channelId);
    if (!channel) {
      throw new Error(`Microphone channel not found: ${channelId}`);
    }
    const current = channel.mixes[mixId];
    const newEnabled = current ? !current.enabled : true;
    return this.setMixChannel(mixId, channelId, { enabled: newEnabled });
  }

  public getChannel(id: string): MicChannelState | undefined {
    return this.channels.get(id);
  }

  public getAllChannels(): MicChannelState[] {
    return Array.from(this.channels.values());
  }

  private getChannelSendParams(ch: MicChannelConfig) {
    const nodeId = ch.nodeId ?? DEFAULT_NODE_ID;
    const objectId = ch.objectId ? Buffer.from(ch.objectId) : DEFAULT_OBJECT_ID;
    const muteParam = ch.muteParamId ?? paramIdForChannelMute(ch.channelIndex);
    const gainParam = ch.gainParamId ?? paramIdForChannelGain(ch.channelIndex);
    return { nodeId, objectId, muteParam, gainParam };
  }

  public setMicState(id: string, isOn: boolean): MicChannelState {
    const channel = this.channels.get(id);
    if (!channel) {
      throw new Error(`Microphone channel not found: ${id}`);
    }

    channel.isOn = isOn;
    channel.lastChangedAt = new Date().toISOString();

    const isMuted = !isOn;
    const { nodeId, objectId, muteParam } = this.getChannelSendParams(channel);
    const packet = buildSetMutePacket(muteParam, isMuted, nodeId, objectId);
    this.soundweb.send(packet);

    this.emit('mic_change', channel);
    return channel;
  }

  public toggleMic(id: string): MicChannelState {
    const channel = this.channels.get(id);
    if (!channel) {
      throw new Error(`Microphone channel not found: ${id}`);
    }
    return this.setMicState(id, !channel.isOn);
  }

  /**
   * Solo: Turns ON the specified microphone, and immediately MUTES all other microphones in the same category
   * (or all other wireless mics if it is a wireless mic).
   */
  public soloMic(id: string): MicChannelState {
    const target = this.channels.get(id);
    if (!target) {
      throw new Error(`Microphone channel not found: ${id}`);
    }

    const isTargetWireless = target.isWireless;
    const now = new Date().toISOString();

    for (const ch of this.channels.values()) {
      const shouldMute = isTargetWireless ? ch.isWireless && ch.id !== id : ch.group === target.group && ch.id !== id;
      if (shouldMute && ch.isOn) {
        ch.isOn = false;
        ch.lastChangedAt = now;

        // Update mix sends: mute in sali and striimi, preserving ambient mic (wired12) in striimi/webradio
        for (const mixId of Object.keys(ch.mixes)) {
          if (ch.id === 'wired12' && (mixId === 'striimi' || mixId === 'webradio')) {
            continue; // Ambient room mic stays live on stream!
          }
          ch.mixes[mixId]!.enabled = false;
        }

        const { nodeId, objectId, muteParam } = this.getChannelSendParams(ch);
        const packet = buildSetMutePacket(muteParam, true, nodeId, objectId);
        this.soundweb.send(packet);
        this.emit('mic_change', ch);
      }
    }

    // Turn target ON
    target.isOn = true;
    target.lastChangedAt = now;
    for (const mixId of Object.keys(target.mixes)) {
      if (target.id === 'wired12' && mixId === 'sali') {
        continue; // Never route ambient mic into Sali (PA feedback guard)
      }
      target.mixes[mixId]!.enabled = true;
    }

    const { nodeId, objectId, muteParam } = this.getChannelSendParams(target);
    const packet = buildSetMutePacket(muteParam, false, nodeId, objectId);
    this.soundweb.send(packet);
    this.emit('mic_change', target);

    return target;
  }

  public setMicVolume(id: string, volumePercent: number): MicChannelState {
    const channel = this.channels.get(id);
    if (!channel) {
      throw new Error(`Microphone channel not found: ${id}`);
    }

    const clamped = Math.max(0, Math.min(100, volumePercent));
    channel.volumePercent = clamped;
    channel.baseVolumePercent = clamped; // Manual override sets new baseline
    channel.lastChangedAt = new Date().toISOString();

    const { nodeId, objectId, gainParam } = this.getChannelSendParams(channel);
    const packet = buildSetGainPercentPacket(gainParam, clamped, nodeId, objectId);
    this.soundweb.send(packet);

    this.emit('mic_change', channel);
    return channel;
  }

  /**
   * Applies an Input Profile (e.g. speech, guitar, piano, choir) to an input.
   * Snaps fader, EQ, and AGC parameters to profile defaults.
   */
  public setChannelProfile(id: string, profileId: InputProfileId): MicChannelState {
    const channel = this.channels.get(id);
    if (!channel) {
      throw new Error(`Microphone channel not found: ${id}`);
    }

    const profile = INPUT_PROFILES[profileId];
    if (!profile) {
      throw new Error(`Unknown input profile: ${profileId}`);
    }

    channel.profile = profileId;
    channel.volumePercent = profile.defaultVolume;
    channel.baseVolumePercent = profile.defaultVolume;
    channel.eq = { ...profile.defaultEq };
    channel.agc = { ...profile.defaultAgc };
    channel.lastChangedAt = new Date().toISOString();

    // Send updated fader to Soundweb BLU-100
    const { nodeId, objectId, gainParam } = this.getChannelSendParams(channel);
    this.soundweb.send(buildSetGainPercentPacket(gainParam, profile.defaultVolume, nodeId, objectId));

    this.emit('mic_change', channel);
    return channel;
  }

  /**
   * Configures AGC / Auto-leveler settings for a channel.
   */
  public setChannelAgc(id: string, patch: Partial<AgcConfig>): MicChannelState {
    const channel = this.channels.get(id);
    if (!channel) {
      throw new Error(`Microphone channel not found: ${id}`);
    }

    channel.agc = { ...channel.agc, ...patch };
    channel.lastChangedAt = new Date().toISOString();

    this.emit('mic_change', channel);
    return channel;
  }

  /**
   * Updates EQ parameters for a channel.
   */
  public setChannelEq(id: string, patch: Partial<ChannelEqState>): MicChannelState {
    const channel = this.channels.get(id);
    if (!channel) {
      throw new Error(`Microphone channel not found: ${id}`);
    }

    channel.eq = { ...channel.eq, ...patch };
    channel.lastChangedAt = new Date().toISOString();

    this.emit('mic_change', channel);
    return channel;
  }

  /**
   * Updates live meter / peak telemetry for a channel (called from BLU meter stream or test harness).
   */
  public updateChannelMeter(id: string, peakDbfs: number): void {
    const channel = this.channels.get(id);
    if (!channel) return;

    channel.peakDbfs = peakDbfs;
    channel.signalPresent = peakDbfs > (channel.agc.noiseGateThresholdDbfs + 4);
  }

  public muteGroup(group: MicGroup | 'wireless' | 'all'): void {
    const now = new Date().toISOString();
    for (const ch of this.channels.values()) {
      let matches = false;
      if (group === 'all') matches = true;
      else if (group === 'wireless') matches = ch.isWireless;
      else matches = ch.group === group;

      if (matches && ch.isOn) {
        ch.isOn = false;
        ch.lastChangedAt = now;
        this.soundweb.send(buildSetMutePacket(ch.channelIndex, true));
        this.emit('mic_change', ch);
      }
    }
    this.emit('bulk_change', { group, action: 'mute' });
  }

  public unmuteGroup(group: MicGroup | 'wireless' | 'all'): void {
    const now = new Date().toISOString();
    for (const ch of this.channels.values()) {
      let matches = false;
      if (group === 'all') matches = true;
      else if (group === 'wireless') matches = ch.isWireless;
      else matches = ch.group === group;

      if (matches && !ch.isOn) {
        ch.isOn = true;
        ch.lastChangedAt = now;
        this.soundweb.send(buildSetMutePacket(ch.channelIndex, false));
        this.emit('mic_change', ch);
      }
    }
    this.emit('bulk_change', { group, action: 'unmute' });
  }

  /** The change gate for DSP writes. Every HTTP-initiated DSP write goes through it. */
  public getDspGate(): DspChangeGate {
    return this.dspGate;
  }

  /** The effective catalog used by the watch config. Loaded once from the environment, then kept. */
  public getEffectiveCatalog(): Promise<EffectiveCatalog> {
    if (this.injectedCatalog) {
      this.loadedCatalog = this.injectedCatalog;
      return Promise.resolve(this.injectedCatalog);
    }
    if (!this.effectiveCatalogPromise) {
      this.effectiveCatalogPromise = loadEffectiveCatalog()
        .then((catalog) => {
          this.loadedCatalog = catalog;
          return catalog;
        })
        .catch((err: unknown) => {
          this.effectiveCatalogPromise = undefined;
          throw err;
        });
    }
    return this.effectiveCatalogPromise;
  }

  /** Catalog tree for GET /api/v1/dsp/catalog (B10). Reads only. */
  public async getDspCatalogTree(query: CatalogQuery = {}): Promise<CatalogTreeView> {
    const catalog = await this.getEffectiveCatalog();
    return buildCatalogTree(catalog, resolveWatch(catalog, await this.watchStore.load()), query);
  }

  /** One catalog point by raw key, slug or alias (GET /api/v1/dsp/catalog/:id). Undefined when unknown. */
  public async getDspCatalogPoint(id: string): Promise<CatalogPointView | undefined> {
    const catalog = await this.getEffectiveCatalog();
    return findCatalogPoint(catalog, resolveWatch(catalog, await this.watchStore.load()), id);
  }

  /** Watch config and its resolution (B6). Reads only: changes nothing on the DSP. */
  public async getWatch(): Promise<WatchView> {
    const catalog = await this.getEffectiveCatalog();
    return this.watchViewOf(catalog, await this.watchStore.load());
  }

  /**
   * Replaces the whole watch config (B6). Refused with admin_required when any `editable` value
   * changes and `role` is not `admin`, and with subscription_budget_exceeded when the new config
   * would subscribe more points than the budget. Nothing is saved when either check fails.
   */
  public async setWatch(body: unknown, opts: { role?: string | undefined } = {}): Promise<WatchView> {
    const catalog = await this.getEffectiveCatalog();
    const canonical = canonicalizeWatch(catalog, parseWatchConfig(body));
    const next = await this.watchStore.update((current) => {
      assertEditableChange(catalog, current, canonical, opts.role);
      checkBudget(resolveWatch(catalog, canonical), this.watchMaxSubs);
      return canonical;
    });
    this.applyDspPlan(catalog, next);
    return this.watchViewOf(catalog, next);
  }

  /**
   * Changes one point's watch entry (B6). Fields not in the body keep their value; `null` clears a
   * field. Same role and budget rules as setWatch. Unknown point: unknown_point.
   */
  public async patchWatch(
    pointId: string,
    body: unknown,
    opts: { role?: string | undefined } = {},
  ): Promise<WatchPointResult> {
    const catalog = await this.getEffectiveCatalog();
    const point = catalog.find(pointId);
    if (!point) throw new WatchError('unknown_point', `unknown DSP point: ${pointId}`);
    const patch: WatchPatch = parseWatchPatch(body);
    const next = await this.watchStore.update((current) => {
      const updated = applyPointPatch(catalog, current, point.key, patch);
      assertEditableChange(catalog, current, updated, opts.role);
      checkBudget(resolveWatch(catalog, updated), this.watchMaxSubs);
      return updated;
    });
    this.applyDspPlan(catalog, next);
    const resolution = resolveWatch(catalog, next);
    const effective = resolution.points.find((p) => p.key === point.key);
    if (!effective) throw new WatchError('unknown_point', `unknown DSP point: ${pointId}`);
    const entry = next.entries.find((e) => canonicalTarget(catalog, e.target)?.key === `point:${point.key}`);
    return {
      target: { point: point.key },
      entry: entry ?? null,
      effective,
      budget: { max: this.watchMaxSubs, used: resolution.subscribed },
    };
  }

  private watchViewOf(catalog: EffectiveCatalog, config: WatchConfig): WatchView {
    return buildWatchView(catalog, config, {
      persistent: this.watchStore.persistent,
      max: this.watchMaxSubs,
      warnings: this.watchWarnings,
    });
  }

  /** Both layers of the write gate (hard, soft, effective). */
  public getWriteGateState(): DspWriteGateState {
    return this.dspGate.getState();
  }

  /** Soft layer switch of the write gate. Throws DspGateError hard_gate_off when hard is off. */
  public setWriteGateSoft(mode: DspWriteMode): DspWriteGateState {
    return this.dspGate.setSoft(mode);
  }

  /** Both layers of the AGC gate (hard, soft, effective). */
  public getFeedbackGuardState(): FeedbackGuardState {
    return this.feedbackGuard.getState();
  }

  /** Soft layer switch. Throws FeedbackGuardError when hard is lower or the arming restatement is missing. */
  public setFeedbackGuardSoft(mode: FeedbackGuardMode, restatement?: string): FeedbackGuardState {
    return this.feedbackGuard.setSoft(mode, restatement);
  }

  public clearFeedbackGuardBanner(): FeedbackGuardState {
    return this.feedbackGuard.clearBanner();
  }

  /** Confirmed report from pivoice. Alert records it; mute mutes the PA outputs only. */
  public reportFeedback(report: FeedbackReport) {
    return this.feedbackGuard.onReport(report);
  }

  public getAgcGateState(): AgcGateState {
    return this.agcGate.getState();
  }

  /** Soft layer switch of the AGC gate. Throws AgcGateError hard_gate_off when hard is off. */
  public setAgcGateSoft(mode: AgcGateMode): AgcGateState {
    return this.agcGate.setSoft(mode);
  }

  private requireChannel(id: string): MicChannelState {
    const channel = this.channels.get(id);
    if (!channel) {
      throw new ManagerInputError('not_found', `Microphone channel not found: ${id}`);
    }
    return channel;
  }

  private requireMix(mixId: string): { config: AudioMixConfig; master: MixMasterState } {
    const config = this.mixConfigs.get(mixId);
    const master = this.mixMasterStates.get(mixId);
    if (!config || !master) {
      throw new ManagerInputError('not_found', `Unknown mix: ${mixId}`);
    }
    return { config, master };
  }

  private requireVolume(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
      throw new ManagerInputError('bad_value', 'volumePercent must be a number between 0 and 100');
    }
    return value;
  }

  private mixLabel(config: AudioMixConfig): string {
    return MIX_SHORT_NAMES[config.id] ?? config.name;
  }

  private proposeAction(item: { label: string; zone: DspZone; restatement: string; apply: () => void }): DspProposal {
    const change: ChangeItem = { kind: 'action', ...item };
    return this.dspGate.propose([change]);
  }

  private matchesGroup(ch: MicChannelState, group: MicGroup | 'wireless' | 'all'): boolean {
    if (group === 'all') return true;
    if (group === 'wireless') return ch.isWireless;
    return ch.group === group;
  }

  /** Mics that solo of `target` would mute (same rule as soloMic). */
  private soloMuteTargets(target: MicChannelState): MicChannelState[] {
    return Array.from(this.channels.values()).filter((ch) => {
      const shouldMute = target.isWireless ? ch.isWireless && ch.id !== target.id : ch.group === target.group && ch.id !== target.id;
      return shouldMute && ch.isOn;
    });
  }

  // ---- Proposers for the older direct writes. Each validates first, then proposes through the gate.
  // Nothing changes and nothing is sent until the gate's final confirmation runs the apply callback.

  /** Proposes mic on/off (zone pa). Applied by setMicState. */
  public proposeMicState(id: string, isOn: boolean): DspProposal {
    const channel = this.requireChannel(id);
    return this.proposeAction({
      label: `Mic ${channel.name}`,
      zone: 'pa',
      restatement: `Mic ${channel.name}: ${onOff(channel.isOn)} → ${onOff(isOn)}`,
      apply: () => {
        this.setMicState(id, isOn);
      },
    });
  }

  /** Proposes the opposite of the mic's current state, as an absolute on/off (zone pa). */
  public proposeMicToggle(id: string): DspProposal {
    const channel = this.requireChannel(id);
    return this.proposeMicState(id, !channel.isOn);
  }

  /** Proposes solo of a mic (zone pa). Applied by soloMic; the restatement names the mics that get muted. */
  public proposeSoloMic(id: string): DspProposal {
    const target = this.requireChannel(id);
    const muted = this.soloMuteTargets(target).map((c) => c.name);
    const muting = muted.length > 0 ? `, muting ${muted.join(', ')}` : '';
    return this.proposeAction({
      label: `Mic ${target.name}`,
      zone: 'pa',
      restatement: `Mic ${target.name}: ${onOff(target.isOn)} → on (solo${muting})`,
      apply: () => {
        this.soloMic(id);
      },
    });
  }

  /** Proposes a mic fader value (zone pa). Applied by setMicVolume. */
  public proposeMicVolume(id: string, volumePercent: number): DspProposal {
    const channel = this.requireChannel(id);
    const value = this.requireVolume(volumePercent);
    return this.proposeAction({
      label: `Mic ${channel.name}`,
      zone: 'pa',
      restatement: `Mic ${channel.name}: ${fmtPercent(channel.volumePercent)}% → ${fmtPercent(value)}%`,
      apply: () => {
        this.setMicVolume(id, value);
      },
    });
  }

  /** Proposes an input profile (zone pa). Applied by setChannelProfile. */
  public proposeMicProfile(id: string, profileId: InputProfileId): DspProposal {
    const channel = this.requireChannel(id);
    if (!Object.prototype.hasOwnProperty.call(INPUT_PROFILES, profileId)) {
      throw new ManagerInputError('bad_value', `Unknown input profile: ${profileId}`);
    }
    const profile = INPUT_PROFILES[profileId];
    return this.proposeAction({
      label: `Mic ${channel.name}`,
      zone: 'pa',
      restatement: `Mic ${channel.name}: profile ${channel.profile} → ${profileId}, fader ${fmtPercent(channel.volumePercent)}% → ${fmtPercent(profile.defaultVolume)}%`,
      apply: () => {
        this.setChannelProfile(id, profileId);
      },
    });
  }

  /** Proposes mute (or unmute) of a group (zone pa). Applied by muteGroup / unmuteGroup. */
  public proposeGroupMute(group: MicGroup | 'wireless' | 'all', muted: boolean): DspProposal {
    const affected = Array.from(this.channels.values())
      .filter((ch) => this.matchesGroup(ch, group) && (muted ? ch.isOn : !ch.isOn))
      .map((ch) => ch.name);
    const change =
      affected.length > 0
        ? `${muted ? 'mute' : 'unmute'} ${affected.join(', ')}`
        : `no mic changes (already ${muted ? 'muted' : 'open'})`;
    return this.proposeAction({
      label: `Group ${group}`,
      zone: 'pa',
      restatement: `Group ${group}: ${change}`,
      apply: () => {
        if (muted) this.muteGroup(group);
        else this.unmuteGroup(group);
      },
    });
  }

  /** Proposes a mix master fader value. Zone from the mix (sali pa, striimi stream, webradio radio). */
  public proposeMixMasterVolume(mixId: string, volumePercent: number): DspProposal {
    const { config, master } = this.requireMix(mixId);
    const value = Math.max(0, Math.min(100, Math.round(this.requireVolume(volumePercent))));
    return this.proposeAction({
      label: `Mix ${this.mixLabel(config)} master`,
      zone: zoneForMix(mixId),
      restatement: `Mix ${this.mixLabel(config)} master: ${fmtPercent(master.volumePercent)}% → ${value}%`,
      apply: () => {
        this.setMixMasterVolume(mixId, value);
      },
    });
  }

  /** Proposes a mix master mute. Mixes without a master mute (striimi) are refused as no_master_mute. */
  public proposeMixMasterMute(mixId: string, muted: boolean): DspProposal {
    const { config, master } = this.requireMix(mixId);
    if (config.masterMuteParamId === undefined) {
      throw new ManagerInputError('no_master_mute', 'no_master_mute');
    }
    return this.proposeAction({
      label: `Mix ${this.mixLabel(config)} master`,
      zone: zoneForMix(mixId),
      restatement: `Mix ${this.mixLabel(config)} master: ${master.isMuted ? 'muted' : 'unmuted'} → ${muted ? 'muted' : 'unmuted'}`,
      apply: () => {
        this.setMixMasterMute(mixId, muted);
      },
    });
  }

  /** Proposes a channel send in a mix: enabled (routed on/off) and/or volumePercent. Applied by setMixChannel. */
  public proposeMixChannel(
    mixId: string,
    channelId: string,
    patch: { enabled?: unknown; volumePercent?: unknown }
  ): DspProposal {
    const { config } = this.requireMix(mixId);
    const channel = this.requireChannel(channelId);
    if (patch.enabled === undefined && patch.volumePercent === undefined) {
      throw new ManagerInputError('bad_value', 'give enabled and/or volumePercent');
    }
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
      throw new ManagerInputError('bad_value', "Field 'enabled' must be a boolean");
    }
    if (patch.volumePercent !== undefined && config.controlType === 'toggle') {
      throw new ManagerInputError(
        'bad_value',
        `Mix '${mixId}' (${config.name}) is a toggle mix (on/off routing only); per-channel gain faders are not supported.`
      );
    }

    const current = channel.mixes[mixId] || { enabled: config.defaultEnabled, volumePercent: 75 };
    const next: { enabled?: boolean; volumePercent?: number } = {};
    const parts: string[] = [];
    if (patch.enabled !== undefined) {
      next.enabled = patch.enabled as boolean;
      parts.push(`routed ${onOff(current.enabled)} → ${onOff(next.enabled)}`);
    }
    if (patch.volumePercent !== undefined) {
      next.volumePercent = this.requireVolume(patch.volumePercent);
      parts.push(`gain ${fmtPercent(current.volumePercent)}% → ${fmtPercent(next.volumePercent)}%`);
    }

    return this.proposeAction({
      label: `Mix ${this.mixLabel(config)}, Mic ${channel.name}`,
      zone: zoneForMix(mixId),
      restatement: `Mix ${this.mixLabel(config)}, Mic ${channel.name}: ${parts.join(', ')}`,
      apply: () => {
        this.setMixChannel(mixId, channelId, next);
      },
    });
  }

  /** Proposes the opposite of the current routing of a mic in a mix, as an absolute on/off. */
  public proposeMixChannelToggle(mixId: string, channelId: string): DspProposal {
    const channel = this.requireChannel(channelId);
    this.requireMix(mixId);
    const current = channel.mixes[mixId];
    const newEnabled = current ? !current.enabled : true;
    return this.proposeMixChannel(mixId, channelId, { enabled: newEnabled });
  }

  /**
   * The catalog and watch config the write gate resolves point ids against (B11). Synchronous: the
   * routes call primeDspPointSource() first, so both are loaded from the environment before a proposal.
   */
  private dspPointSource(): DspPointSource {
    const catalog = this.injectedCatalog ?? this.loadedCatalog;
    if (!catalog) return builtinPointSource();
    return { catalog, watch: this.watchStore.snapshot() };
  }

  /** Loads the effective catalog and the watch config (both cached after the first call). Throws on an invalid file. */
  public async primeDspPointSource(): Promise<void> {
    await this.getEffectiveCatalog();
    await this.watchStore.load();
  }

  /** Current decoded value of a catalog point from the subscription cache, if known. */
  private getDspPointValue(pointId: string): DspPointValue | undefined {
    const point = this.dspPointSource().catalog.find(pointId);
    if (!point) return undefined;
    const value = buildValueItem(point, this.dspCache.getAt(point.objectAddress, point.paramId))?.value;
    return value === null || value === undefined || typeof value === 'string' ? undefined : value;
  }

  /** Proposes a preset recall through the gate (zone pa). Nothing is sent until confirmed. */
  public proposePreset(presetKeyOrId: RoutingPresetKey | number): DspProposal {
    const preset = this.resolvePreset(presetKeyOrId);
    return this.dspGate.propose([
      {
        kind: 'preset',
        presetId: preset.id,
        label: `Recall preset ${preset.name}`,
        apply: () => {
          this.recallPreset(preset.id);
        },
      },
    ]);
  }

  /** Proposes a full reset through the gate (zone pa). Nothing is sent until confirmed. */
  public proposeReset(): DspProposal {
    return this.dspGate.propose([
      {
        kind: 'reset',
        label: 'Reset mixer and channels',
        apply: () => {
          this.resetToDefaults();
        },
      },
    ]);
  }

  private resolvePreset(presetKeyOrId: RoutingPresetKey | number): RoutingPreset {
    let preset: RoutingPreset | undefined;

    if (typeof presetKeyOrId === 'number') {
      preset = Object.values(KNOWN_PRESETS).find((p) => p.id === presetKeyOrId);
      if (!preset) {
        preset = {
          id: presetKeyOrId,
          key: 'normal',
          name: `Preset #${presetKeyOrId}`,
          description: `Custom Soundweb London parameter preset #${presetKeyOrId}`,
        };
      }
    } else {
      preset = KNOWN_PRESETS[presetKeyOrId];
    }

    if (!preset) {
      throw new Error(`Unknown preset: ${presetKeyOrId}`);
    }
    return preset;
  }

  /**
   * Recalls a preset immediately. Not reachable over HTTP: the routes go through the DSP change gate.
   */
  public recallPreset(presetKeyOrId: RoutingPresetKey | number): RoutingPreset {
    const preset = this.resolvePreset(presetKeyOrId);

    this.currentPreset = preset;
    const packet = buildRecallPresetPacket(preset.id);
    this.soundweb.send(packet);
    this.emit('preset_change', preset);

    return preset;
  }

  /**
   * Resets all mixer parameters and channels to church default state:
   * - Recalls BLU-100 Parameter Preset Group 2 (ID 2: Wireless Defaults -10 dB reference in flash).
   * - Restores all channel sends back to their calibrated profile baseline volume (baseVolumePercent).
   * - Restores channel mute states to default (Kapula 1 (kapula1), Alttari R (wired1), Saarna (wired3) unmuted; others muted).
   * - Restores mix master levels (Sali 80%, Striimi 75%, WebRadio 85%, unmuted).
   * - Synchronizes all channels and master outputs with the physical BLU-100 DSP.
   */
  public resetToDefaults(): SystemSoundSnapshot {
    const now = new Date().toISOString();

    // 1. Reset Mix Master States
    for (const mix of this.mixConfigs.values()) {
      const state = this.mixMasterStates.get(mix.id);
      if (state) {
        state.volumePercent = mix.defaultMasterVolume;
        state.isMuted = false;
        // Sync hardware master output if applicable (e.g. RADIO VOL Obj 360)
        if (mix.id === 'webradio' && mix.objectId) {
          const objId = Buffer.from(mix.objectId);
          const nodeId = mix.nodeId ?? DEFAULT_NODE_ID;
          if (mix.masterParamId !== undefined) {
            this.soundweb.send(buildSetGainPercentPacket(mix.masterParamId, state.volumePercent, nodeId, objId));
          }
          if (mix.masterMuteParamId !== undefined) {
            this.soundweb.send(buildSetMutePacket(mix.masterMuteParamId, false, nodeId, objId));
          }
        }
      }
    }

    // 2. Recall BLU-100 Hardware Preset 2 (Wireless Defaults: -10 dB reference gain)
    const presetPacket = buildRecallPresetPacket(2);
    this.soundweb.send(presetPacket);

    // 3. Reset all channels to baseline
    for (const ch of this.channels.values()) {
      const profileDef = INPUT_PROFILES[ch.profile] || INPUT_PROFILES.speech;
      const isDefaultOn = ch.id === 'kapula1' || ch.id === 'wired1' || ch.id === 'wired3';

      ch.isOn = isDefaultOn;
      ch.volumePercent = profileDef.defaultVolume;
      ch.baseVolumePercent = profileDef.defaultVolume;
      ch.lastChangedAt = now;

      for (const mix of this.mixConfigs.values()) {
        let enabled = mix.defaultEnabled;
        let volumePercent = profileDef.defaultVolume;

        // Specific church acoustic rule: Parvi ambient (wired12) never routes to Sali
        if (ch.id === 'wired12' && mix.id === 'sali') {
          enabled = false;
          volumePercent = 0;
        } else if (mix.id === 'sali') {
          enabled = isDefaultOn;
          volumePercent = profileDef.defaultVolume;
        }

        ch.mixes[mix.id] = { enabled, volumePercent };
      }

      // Sync physical DSP channel if object ID and param IDs exist
      const { nodeId, objectId, gainParam, muteParam } = this.getChannelSendParams(ch);
      const gainPacket = buildSetGainPercentPacket(gainParam, ch.volumePercent, nodeId, objectId);
      this.soundweb.send(gainPacket);
      const mutePacket = buildSetMutePacket(muteParam, !ch.isOn, nodeId, objectId);
      this.soundweb.send(mutePacket);

      this.emit('mic_change', ch);
    }

    this.emit('bulk_change', { action: 'reset', timestamp: now });
    return this.getSnapshot();
  }

  public close(): void {
    if (this.autoPiTimer) {
      clearInterval(this.autoPiTimer);
      this.autoPiTimer = null;
    }
    clearInterval(this.subscriptionWatchdog);
    clearInterval(this.meterLeaseSweep);
    this.soundweb.destroy();
    this.removeAllListeners();
  }

  /**
   * The "auto-pi" Fader Rider Loop:
   * Runs every 100 ms. Evaluates open mics configured with agc.mode === 'agc-pi'.
   * Rides the virtual fader position smoothly to equalize quiet and loud speakers.
   */
  private startAutoPiLoop(): void {
    const INTERVAL_MS = 100;
    this.autoPiTimer = setInterval(() => {
      this.tickAutoPi(INTERVAL_MS);
    }, INTERVAL_MS);
  }

  public tickAutoPi(deltaMs: number): void {
    const now = Date.now();
    // AGC gate: the rider sends only when it is bypass (both layers). The general write gate is not consulted.
    const sending = this.agcGate.getState().effective === 'bypass';

    for (const channel of this.channels.values()) {
      if (!channel.isOn || channel.agc.mode !== 'agc-pi') {
        continue;
      }
      channel.agcDryRun = !sending;

      const agc = channel.agc;
      const peak = channel.peakDbfs;

      // 1. Noise gate / Silence check: Freeze if room is quiet
      if (peak < agc.noiseGateThresholdDbfs) {
        this.channelHoldTimers.set(channel.id, now);
        continue; // Freeze fader during pauses/silence!
      }

      // 2. Hold timer: Don't snap immediately during speech gaps
      const lastSilence = this.channelHoldTimers.get(channel.id) || 0;
      if (now - lastSilence < agc.holdTimeMs && peak < agc.noiseGateThresholdDbfs + 4) {
        continue;
      }

      // 3. Error delta: Difference between target loudness and current peak
      const errorDb = agc.targetDbfs - peak;

      // Deadband: +/- 1.5 dB does not need adjustment
      if (Math.abs(errorDb) <= 1.5) {
        continue;
      }

      // 4. Compute fader adjustment rate
      let adjustmentPercent = 0;
      if (errorDb > 0) {
        // Voice is too quiet -> Gently ramp up (decay time)
        const ratePerSecond = (6.0 / (agc.decayTimeMs / 1000)); // dB per second
        const stepDb = ratePerSecond * (deltaMs / 1000);
        adjustmentPercent = stepDb * 1.5; // ~1 dB is approx 1.5% fader
      } else {
        // Voice is too loud -> Ramp down faster (attack time)
        const ratePerSecond = (8.0 / (agc.attackTimeMs / 1000));
        const stepDb = ratePerSecond * (deltaMs / 1000);
        adjustmentPercent = -stepDb * 1.5;
      }

      // 5. Apply safety clamps (maxBoostDb & maxCutDb from baseVolumePercent)
      const maxAllowed = Math.min(100, channel.baseVolumePercent + (agc.maxBoostDb * 1.5));
      const minAllowed = Math.max(0, channel.baseVolumePercent - (agc.maxCutDb * 1.5));

      const newVolume = Math.max(minAllowed, Math.min(maxAllowed, channel.volumePercent + adjustmentPercent));

      if (Math.abs(newVolume - channel.volumePercent) >= 0.2) {
        channel.volumePercent = Math.round(newVolume * 10) / 10;
        channel.lastChangedAt = new Date().toISOString();

        // Dispatch updated fader to BLU-100 only when the AGC gate is bypass; otherwise dry run (state only).
        if (sending) {
          const { nodeId, objectId, gainParam } = this.getChannelSendParams(channel);
          this.soundweb.send(buildSetGainPercentPacket(gainParam, channel.volumePercent, nodeId, objectId));
        }
        this.emit('mic_change', channel);
      }
    }
  }

  private setupSoundwebListeners(): void {
    this.soundweb.on('status_change', (status: SoundwebConnectionStatus) => {
      if (status === 'disconnected') this.subscriptions.onDisconnected();
      this.emit('connection_change', status);
    });

    // When connection is established with live DSP, subscribe to live channel state & mix levels,
    // then to the DSP points the plan wants (the device forgets subscriptions on reconnect).
    this.soundweb.on('connected', () => {
      this.subscribeLiveDspState();
      this.subscriptions.onConnected();
      this.refreshDspSubscriptions().catch((err: unknown) => {
        console.warn(`DSP subscriptions not planned: ${(err as Error).message}`);
      });
    });

    // Frames that do not decode are dropped; log the first few and then every 100th, with the bytes,
    // so a reply lost on the wire shows up in the journal instead of as silent "No answer" sweeps.
    this.soundweb.on('corrupt_packet', (raw: Buffer) => {
      if (!(this.soundweb instanceof SoundwebClient)) return;
      const n = this.soundweb.corruptCount;
      if (n <= 5 || n % 100 === 0) {
        console.warn(`DSP frame dropped (checksum or framing), count ${n}: ${raw.toString('hex')}`);
      }
    });

    // Two-way synchronization: handle parameter changes arriving from physical DSP (AMX, iPad Mika)
    this.soundweb.on('message', (body: Buffer) => {
      this.handleIncomingLondonDi(body);
      const parsed = parseValueMessage(body);
      const source = parsed && this.sweepWaiter.isTracked(parsed.objectAddress, parsed.paramId) ? 'sweep' : 'subscribe';
      const hit = this.dspCache.applyAddressedMessage(body, undefined, source);
      if (!hit) return;
      this.subscriptions.noteValue(hit.objectAddress, hit.paramId);
      this.sweepWaiter.noteValue(hit.objectAddress, hit.paramId);
      // Only points of the loaded catalog are announced; the payload carries the raw key.
      const point = this.loadedCatalog?.find(rawKeyOf(hit.objectAddress, hit.paramId));
      const item = point ? buildValueItem(point, this.dspCache.getAt(hit.objectAddress, hit.paramId)) : undefined;
      if (item) this.emit('dsp_value', item);
    });

    if (this.soundweb instanceof SoundwebSimulator) {
      this.soundweb.on('sim_mute', ({ objId, paramId, isMuted }) => {
        const ch = Array.from(this.channels.values()).find((c) => {
          const chObj = c.objectId ? Buffer.from(c.objectId) : DEFAULT_OBJECT_ID;
          const chMuteParam = c.muteParamId ?? paramIdForChannelMute(c.channelIndex);
          return chObj.equals(objId) && chMuteParam === paramId;
        });
        if (ch) {
          ch.isOn = !isMuted;
          ch.lastChangedAt = new Date().toISOString();
          this.emit('mic_change', ch);
        }
      });
      this.soundweb.on('sim_volume', ({ objId, paramId, volumePercent }) => {
        const ch = Array.from(this.channels.values()).find((c) => {
          const chObj = c.objectId ? Buffer.from(c.objectId) : DEFAULT_OBJECT_ID;
          const chGainParam = c.gainParamId ?? paramIdForChannelGain(c.channelIndex);
          return chObj.equals(objId) && chGainParam === paramId;
        });
        if (ch) {
          ch.volumePercent = volumePercent;
          ch.lastChangedAt = new Date().toISOString();
          this.emit('mic_change', ch);
        }
      });
    }
  }

  /**
   * Subscribes to live channel gains, mutes, and master mix levels on the Soundweb DSP.
   * Soundweb responds immediately with current values upon receiving a subscribe packet.
   */
  public subscribeLiveDspState(rateMs = 100): void {
    // 1. Subscribe to input channels (gain & mute)
    for (const ch of this.channels.values()) {
      const { nodeId, objectId, gainParam, muteParam } = this.getChannelSendParams(ch);
      this.soundweb.send(buildSubscribePercentPacket(gainParam, rateMs, nodeId, objectId));
      this.soundweb.send(buildSubscribeStatePacket(muteParam, rateMs, nodeId, objectId));
    }

    // 2. Subscribe to mix masters (volume & mute)
    for (const mix of this.mixConfigs.values()) {
      if (!mix.objectId) continue;
      const objId = Buffer.from(mix.objectId);
      const nodeId = mix.nodeId ?? DEFAULT_NODE_ID;
      if (mix.masterParamId !== undefined) {
        this.soundweb.send(buildSubscribePercentPacket(mix.masterParamId, rateMs, nodeId, objId));
      }
      if (mix.masterMuteParamId !== undefined) {
        this.soundweb.send(buildSubscribeStatePacket(mix.masterMuteParamId, rateMs, nodeId, objId));
      }
    }
  }

  /**
   * Plans the DSP point subscriptions from the catalog and watch config and sends only the difference
   * (SUBSCRIBE / UNSUBSCRIBE, see dsp/discovery/subscriptions.ts). Read-only on the DSP.
   */
  public async refreshDspSubscriptions(): Promise<void> {
    const catalog = await this.getEffectiveCatalog();
    this.applyDspPlan(catalog, await this.watchStore.load());
  }

  private applyDspPlan(catalog: EffectiveCatalog, config: WatchConfig): void {
    this.subscriptions.configure(
      planDspSubscriptions({
        catalog,
        resolution: resolveWatch(catalog, config),
        watchConfigured: this.watchStore.persistent || config.entries.length > 0,
        readEnabled: (process.env.PISOUND_DSP_READ ?? '1') !== '0',
        metersOn: process.env.PISOUND_DSP_METERS === '1',
        meterRateMs: readSubscriptionTiming().meterRateMs,
      }),
    );
  }

  /**
   * Starts a one-shot sweep read (B8). Resolves with the job id. Throws SweepError: bad_sweep,
   * unknown_object / unknown_group / unknown_point, sweep_too_large, sweep_in_progress, read_disabled.
   */
  public startDspSweep(body: unknown): Promise<{ id: string }> {
    return this.sweeps.start(body);
  }

  /** A sweep job by id, or undefined when unknown or no longer kept (the last 5 are kept). */
  public getDspSweep(id: string): SweepJob | undefined {
    return this.sweeps.get(id);
  }

  /**
   * Drift report (B9): the last completed sweep against the design values, and the design file hash
   * against the catalog's source hash. Reads only; sends nothing to the DSP.
   */
  public async getDspDrift(opts: { objectAddress?: number | undefined } = {}): Promise<DriftReport> {
    const catalog = await this.getEffectiveCatalog();
    const warnings: string[] = [];
    let designFileSha256: string | undefined;
    const designPath = process.env.PISOUND_DSP_DESIGN_PATH?.trim() || undefined;
    if (designPath) {
      try {
        designFileSha256 = await sha256OfFile(designPath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        warnings.push('design file not found (PISOUND_DSP_DESIGN_PATH): catalog staleness not checked');
      }
    }
    return buildDriftReport(catalog, this.sweeps.lastCompleted(), this.dspCache, {
      designFileSha256,
      objectAddress: opts.objectAddress,
      warnings,
    });
  }

  /**
   * Meter lease (B16): creates one, or renews it when leaseId is given. Meter points are subscribed
   * while at least one live lease exists. Refused with MeterLeaseError when the cap is reached.
   */
  public createMeterLease(ttlMs?: unknown): MeterLeaseView {
    return this.meterLeases.create(ttlMs);
  }

  public renewMeterLease(leaseId: string, ttlMs?: unknown): MeterLeaseView {
    return this.meterLeases.renew(leaseId, ttlMs);
  }

  public releaseMeterLease(leaseId: string): void {
    this.meterLeases.delete(leaseId);
  }

  /** Read-only lease status: live count, bounds and the soonest expiry. */
  public getMeterLeaseStatus(): MeterLeaseStatus {
    return this.meterLeases.status();
  }

  private handleIncomingLondonDi(body: Buffer): void {
    if (body.length < 13) return;
    const msgType = body[0];
    const objId = body.subarray(4, 7);
    const paramId = body.readUInt16BE(7);
    const val = body.readUInt32BE(9);

    if (msgType === MSG_SET) {
      const isMuted = val !== 0;
      // Check channels
      for (const ch of this.channels.values()) {
        const chObj = ch.objectId ? Buffer.from(ch.objectId) : DEFAULT_OBJECT_ID;
        const chMuteParam = ch.muteParamId ?? paramIdForChannelMute(ch.channelIndex);
        if (chObj.equals(objId) && chMuteParam === paramId) {
          ch.isOn = !isMuted;
          ch.lastChangedAt = new Date().toISOString();
          this.emit('mic_change', ch);
          return;
        }
      }

      // Check mix masters
      for (const [mixId, mix] of this.mixConfigs.entries()) {
        if (!mix.objectId) continue;
        const mixObj = Buffer.from(mix.objectId);
        if (mix.masterMuteParamId === undefined) continue;
        if (mixObj.equals(objId) && mix.masterMuteParamId === paramId) {
          const master = this.mixMasterStates.get(mixId);
          if (master) {
            master.isMuted = isMuted;
            this.emit('mix_master_change', master);
          }
          return;
        }
      }
    } else if (msgType === MSG_SET_PERCENT) {
      // 1% = 65536, e.g. 75% = 4915200
      const volumePercent = Math.max(0, Math.min(100, Math.round(val / 65536)));

      // Check channels
      for (const ch of this.channels.values()) {
        const chObj = ch.objectId ? Buffer.from(ch.objectId) : DEFAULT_OBJECT_ID;
        const chGainParam = ch.gainParamId ?? paramIdForChannelGain(ch.channelIndex);
        if (chObj.equals(objId) && chGainParam === paramId) {
          ch.volumePercent = volumePercent;
          ch.baseVolumePercent = volumePercent;
          ch.lastChangedAt = new Date().toISOString();
          this.emit('mic_change', ch);
          return;
        }
      }

      // Check mix masters
      for (const [mixId, mix] of this.mixConfigs.entries()) {
        if (!mix.objectId) continue;
        const mixObj = Buffer.from(mix.objectId);
        if (mix.masterParamId === undefined) continue;
        if (mixObj.equals(objId) && mix.masterParamId === paramId) {
          const master = this.mixMasterStates.get(mixId);
          if (master) {
            master.volumePercent = volumePercent;
            this.emit('mix_master_change', master);
          }
          return;
        }
      }
    }
  }
}
