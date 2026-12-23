#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type {
  AudioMixConfig,
  ChannelMixSend,
  EcosystemProbeResult,
  InputProfileDefinition,
  MicChannelState,
  MixMasterState,
  SystemSoundSnapshot,
} from './types.js';
import type { DspPoint } from './dsp/points.js';
import type { DspSnapshotItem } from './dsp/values.js';
import type { DspAuditEntry, DspProposal, DspWriteGateState } from './dsp/gate.js';
import type { AgcGateState } from './dsp/agc-gate.js';
import type {
  MixerMainView,
  NamedOutputView,
  RouterView,
  SakastiView,
  VideoChannelView,
} from './dsp/views.js';
import { importDesignXml } from './dsp/discovery/design-import.js';
import { buildCatalog, saveCatalog } from './dsp/discovery/catalog.js';
import type { WatchPointSetting, WatchView } from './dsp/discovery/watch.js';
import type { CatalogPointView, CatalogTreeView } from './dsp/discovery/catalog-view.js';
import {
  ANSI,
  LiveTable,
  SseParser,
  flattenTree,
  formatCatalog,
  formatDumpTable,
  formatReadTable,
  type ValueItem,
} from './dsp/cli-format.js';

const API_BASE = process.env.PISOUND_API_URL || 'http://127.0.0.1:3105';

async function fetchJson<T>(path: string, options: RequestInit = {}): Promise<T> {
  const url = `${API_BASE}${path}`;
  const headers: Record<string, string> = { ...(options.headers as Record<string, string>) };
  if (process.env.PISOUND_TOKEN && !headers.Authorization) {
    headers.Authorization = `Bearer ${process.env.PISOUND_TOKEN}`;
  }
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  let res: Response;
  try {
    res = await fetch(url, {
      ...options,
      headers,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`\x1b[31mError connecting to pisound daemon at ${url}:\x1b[0m ${message}`);
    console.error(`Is the pisound service running? (pnpm start)`);
    process.exit(1);
  }
  if (!res.ok) {
    // Refusals (e.g. 403 dsp_write_disabled, 409 hard_gate_off) come back as JSON bodies: show them as they are.
    const body = await res.text();
    console.error(`\x1b[31mHTTP ${res.status}\x1b[0m ${body}`);
    process.exit(1);
  }
  return (await res.json()) as T;
}

/** Older mic and mix writes answer 202 with a proposal while the write gate is open; nothing is applied yet. */
interface ProposalResponse {
  ok: boolean;
  status: string;
  proposal: DspProposal;
}

/**
 * Calls a route that proposes through the write gate. Prints the proposal (with its confirm commands)
 * and returns null when the route proposed; returns the body when it applied directly.
 */
async function gatedFetch<T extends object>(path: string, options: RequestInit = {}): Promise<T | null> {
  const res = await fetchJson<T | ProposalResponse>(path, options);
  if (typeof res === 'object' && res !== null && 'proposal' in res) {
    printDspProposal(res.proposal);
    return null;
  }
  return res as T;
}

function printWriteGate(state: DspWriteGateState): void {
  console.log(`\x1b[1mWrite gate\x1b[0m effective: ${state.effective === 'confirm' ? '\x1b[32mconfirm\x1b[0m' : '\x1b[31moff\x1b[0m'}`);
  console.log(`  hard (PISOUND_DSP_WRITE, env): ${state.hard}`);
  console.log(`  soft (runtime, starts off):    ${state.soft}`);
}

function printAgcGate(state: AgcGateState): void {
  console.log(`\x1b[1mAGC gate\x1b[0m effective: ${state.effective === 'bypass' ? '\x1b[32mbypass\x1b[0m' : '\x1b[31moff\x1b[0m'}`);
  console.log(`  hard (PISOUND_AGC_WRITE, env): ${state.hard}`);
  console.log(`  soft (runtime, starts off):    ${state.soft}`);
}

async function runAgcCommand(args: string[]): Promise<void> {
  const sub = args[0];
  if (sub === 'gate') {
    const mode = args[1];
    if (mode === undefined) {
      printAgcGate(await fetchJson<AgcGateState>('/api/v1/agc/gate'));
      return;
    }
    if (mode !== 'off' && mode !== 'bypass') {
      console.error(`Usage: pisound agc gate [off|bypass]`);
      process.exit(1);
    }
    printAgcGate(await fetchJson<AgcGateState>('/api/v1/agc/gate', { method: 'PUT', body: JSON.stringify({ mode }) }));
    return;
  }
  console.error(`Usage: pisound agc gate [off|bypass]`);
  process.exit(1);
}

function printStatusTable(snapshot: SystemSoundSnapshot): void {
  console.log(`\n\x1b[1m=== PISOUND SOUND SYSTEM STATUS ===\x1b[0m`);
  console.log(`Daemon: \x1b[36m${API_BASE}\x1b[0m | Soundweb DSP: \x1b[33m${snapshot.host}:${snapshot.port}\x1b[0m (${snapshot.status.toUpperCase()})`);
  console.log(`Active Preset: \x1b[32m\x1b[1m${snapshot.currentPreset.name}\x1b[0m (${snapshot.currentPreset.description})`);
  console.log(`Active Wireless: \x1b[1m${snapshot.activeWirelessCount}\x1b[0m | Active Wired: \x1b[1m${snapshot.activeWiredCount}\x1b[0m\n`);

  const printGroup = (title: string, mics: MicChannelState[]) => {
    console.log(`\x1b[1m${title}\x1b[0m`);
    console.log(`-----------------------------------------------------------------------------------------------`);
    for (const m of mics) {
      const stateBadge = m.isOn
        ? '\x1b[42m\x1b[30m PÄÄLLÄ (ON)  \x1b[0m'
        : '\x1b[41m\x1b[37m MYKISTETTY   \x1b[0m';
      const volStr = `${m.volumePercent.toFixed(1)}%`.padStart(6);
      const idStr = m.id.padEnd(10);
      const nameStr = m.name.padEnd(15);
      const profileStr = `[${m.profile}]`.padEnd(10);

      let agcBadge = '\x1b[90mAGC:OFF\x1b[0m';
      if (m.agc.mode === 'agc-pi') agcBadge = `\x1b[36mAGC:PI(${m.agc.targetDbfs}dB)\x1b[0m`;
      else if (m.agc.mode === 'agc-blu') agcBadge = `\x1b[35mAGC:BLU\x1b[0m`;

      const hpfStr = m.eq.hpfEnabled ? `HPF:${m.eq.hpfHz}Hz` : 'HPF:OFF';
      const eqBadge = m.eq.isBypassed ? '\x1b[90mEQ:BYP\x1b[0m' : `\x1b[33mEQ(${hpfStr})\x1b[0m`;

      console.log(`  ${idStr} ${nameStr} ${stateBadge}  Vol:${volStr}  ${profileStr}  ${agcBadge}  ${eqBadge}  (${m.role})`);
    }
    console.log();
  };

  const handhelds = snapshot.channels.filter((c) => c.group === 'handheld');
  const madonnas = snapshot.channels.filter((c) => c.group === 'madonna');
  const wired = snapshot.channels.filter((c) => c.group === 'wired');

  printGroup('LANGATTOMAT KAPULAMIKROFONIT (1-4):', handhelds);
  printGroup('LANGATTOMAT MADONNAMIKROFONIT (5-14):', madonnas);
  printGroup('KIINTEÄT MIKROFONIT (1-12+):', wired);
}

const DSP_CELL_ON = '●';
const DSP_CELL_OFF = '·';
const DSP_CELL_UNKNOWN = '?';

function fmtDb(v: number | null | undefined): string {
  return v === null || v === undefined ? '?' : `${v.toFixed(1)} dB`;
}

function fmtHz(v: number | null | undefined): string {
  return v === null || v === undefined ? '?' : `${v.toFixed(1)} Hz`;
}

function fmtMute(v: boolean | null | undefined): string {
  if (v === null || v === undefined) return '?';
  return v ? '\x1b[31mMUTED\x1b[0m' : '\x1b[32mopen\x1b[0m';
}

function fmtBypass(v: boolean | null | undefined): string {
  if (v === null || v === undefined) return '?';
  return v ? 'bypassed' : 'active';
}


/** Reads `--flag value`. Exits with a message when the flag is present without a value. */
function readFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  const value = args[idx + 1];
  if (value === undefined || value.startsWith('--')) {
    console.error(`${flag} needs a value.`);
    process.exit(1);
  }
  return value;
}

function parseNumberFlag(raw: string, flag: string): number {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n)) {
    console.error(`${flag} must be a number, got '${raw}'.`);
    process.exit(1);
  }
  return n;
}

/** Point values on the CLI: numbers (dB or Hz), or on/off/true/false/muted/unmuted as booleans. */
function parseDspValue(raw: string): number | boolean | undefined {
  const s = raw.trim().toLowerCase();
  if (['on', 'true', 'muted'].includes(s)) return true;
  if (['off', 'false', 'unmuted'].includes(s)) return false;
  if (/^[-+]?(\d+\.?\d*|\.\d+)$/.test(s)) return Number(s);
  return undefined;
}

/** Prints a proposal and the exact next command(s). Nothing is applied by proposing. */
function printDspProposal(p: DspProposal): void {
  console.log(`\x1b[33m[PROPOSED]\x1b[0m Change ${p.changeId} is NOT applied yet.`);
  console.log(`Zones: ${p.zones.join(', ')} | confirmations required: ${p.requiredConfirmations} | expires ${p.expiresAt}`);
  console.log(p.restatement);
  console.log(`Restatement hash: ${p.restatementHash}`);
  console.log(`Next:`);
  if (p.requiresDoubleConfirmation) {
    console.log(`  pisound dsp confirm ${p.changeId} --step 1`);
    console.log(`  pisound dsp confirm ${p.changeId} --step 2 --hash ${p.restatementHash}`);
  } else {
    console.log(`  pisound dsp confirm ${p.changeId} --step 1 --hash ${p.restatementHash}`);
  }
}

async function proposeDspChange(path: string, body: unknown): Promise<void> {
  const res = await fetchJson<{ ok: boolean; status: string; proposal: DspProposal }>(path, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  printDspProposal(res.proposal);
}

/**
 * `pisound dsp import <design.device> [--out path]`: local, no daemon. Reads the Audio Architect
 * export and writes the generated catalog atomically to --out or PISOUND_DSP_CATALOG_PATH.
 */
async function runDspImport(args: string[]): Promise<void> {
  const usage = `Usage: pisound dsp import <design.device> [--out path]  (default out: PISOUND_DSP_CATALOG_PATH)`;
  let designPath: string | undefined;
  let out = process.env.PISOUND_DSP_CATALOG_PATH || undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--out') {
      const v = args[i + 1];
      if (!v || v.startsWith('--')) {
        console.error(usage);
        process.exit(1);
      }
      out = v;
      i++;
    } else if (a.startsWith('--') || designPath !== undefined) {
      console.error(usage);
      process.exit(1);
    } else {
      designPath = a;
    }
  }
  if (!designPath) {
    console.error(usage);
    process.exit(1);
  }
  if (!out) {
    console.error('No --out given and PISOUND_DSP_CATALOG_PATH is unset.');
    process.exit(1);
  }

  const bytes = await readFile(designPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const design = importDesignXml(bytes.toString('utf8'));
  const catalog = buildCatalog(design, {
    file: basename(designPath),
    sha256,
    importedAt: new Date().toISOString(),
  });
  await saveCatalog(out, catalog);

  const points = catalog.points;
  const subscribable = points.filter((p) => p.subscribable).length;
  const named = points.filter((p) => p.channelName !== undefined).length;
  const unverified = points.filter((p) => !p.verified).length;
  console.log(`\x1b[1mDSP import\x1b[0m ${basename(designPath)} (sha256 ${sha256.slice(0, 12)})`);
  console.log(`  objects:           ${catalog.objects.length}`);
  console.log(`  points:            ${points.length}`);
  console.log(`  subscribable:      ${subscribable}`);
  console.log(`  not subscribable:  ${points.length - subscribable}`);
  console.log(`  channel-named:     ${named}`);
  console.log(`  unverified:        ${unverified}`);
  console.log(`  skipped (logic/linking objects): ${design.skipped.logicObjects}/${design.skipped.linkingObjects}`);
  console.log(`Wrote ${out}`);
}

function printWatchView(v: WatchView): void {
  console.log(`\x1b[1mDSP watch config\x1b[0m (catalog: ${v.catalog}, ${v.persistent ? 'saved' : 'in memory only'})`);
  console.log(`  entries:            ${v.entries.length}`);
  console.log(`  subscribe budget:   ${v.budget.used}/${v.budget.max}`);
  if (v.points.length === 0) console.log('  no point is visible, subscribed or editable');
  for (const p of v.points) {
    const vis = p.visible ? 'visible' : 'hidden ';
    const sub = p.subscribe ? `sub ${p.rateMs}ms`.padEnd(12) : ''.padEnd(12);
    const edit = p.editable ? 'editable' : '';
    console.log(`  ${p.id.padEnd(40)} ${vis}  ${sub}  ${edit.padEnd(8)}  ${p.key}`);
  }
  for (const w of v.warnings) console.log(`\x1b[33mwarning:\x1b[0m ${w}`);
}

function printWatchPoint(p: WatchPointSetting, budget: { used: number; max: number }): void {
  console.log(`\x1b[1m${p.id}\x1b[0m (${p.key})`);
  console.log(`  visible:   ${p.visible}`);
  console.log(`  subscribe: ${p.subscribe}${p.subscribe ? ` at ${p.rateMs} ms` : ''}`);
  console.log(`  editable:  ${p.editable}`);
  console.log(`  budget:    ${budget.used}/${budget.max}`);
}

/**
 * `pisound dsp watch-config [get]` shows the config. `set <point> [--visible on|off|unset]
 * [--subscribe ...] [--rate ms] [--editable ...] [--role admin]` changes one point.
 * `set --file <json> [--role admin]` replaces the whole config from a JSON file.
 * Changing editable needs --role admin. Subscriptions are not changed here (B7).
 */
async function runDspWatchConfig(args: string[]): Promise<void> {
  const usage = [
    'Usage: pisound dsp watch-config [get]',
    '       pisound dsp watch-config set <pointId> [--visible on|off|unset] [--subscribe on|off|unset]',
    '                                              [--rate ms|unset] [--editable on|off|unset] [--role admin]',
    '       pisound dsp watch-config set --file <entries.json> [--role admin]',
  ].join('\n');
  const sub = args[0];
  if (sub === undefined || sub === 'get') {
    if (args.length > 1) {
      console.error(usage);
      process.exit(1);
    }
    printWatchView(await fetchJson<WatchView>('/api/v1/dsp/watch'));
    return;
  }
  if (sub !== 'set') {
    console.error(usage);
    process.exit(1);
  }

  const flags: Record<string, string> = {};
  let pointId: string | undefined;
  const rest = args.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] ?? '';
    if (a.startsWith('--')) {
      const v = rest[i + 1];
      if (!v || v.startsWith('--')) {
        console.error(usage);
        process.exit(1);
      }
      flags[a.slice(2)] = v;
      i++;
    } else if (pointId === undefined) {
      pointId = a;
    } else {
      console.error(usage);
      process.exit(1);
    }
  }
  const allowed = ['visible', 'subscribe', 'rate', 'editable', 'role', 'file'];
  if (Object.keys(flags).some((k) => !allowed.includes(k))) {
    console.error(usage);
    process.exit(1);
  }
  const headers: Record<string, string> = flags.role !== undefined ? { 'x-pisound-role': flags.role } : {};

  if (flags.file !== undefined) {
    if (pointId !== undefined || flags.visible || flags.subscribe || flags.rate || flags.editable) {
      console.error('Use either <pointId> with flags, or --file, not both.');
      process.exit(1);
    }
    const parsed: unknown = JSON.parse(await readFile(flags.file, 'utf8'));
    const body = Array.isArray(parsed) ? { entries: parsed } : parsed;
    printWatchView(
      await fetchJson<WatchView>('/api/v1/dsp/watch', { method: 'PUT', body: JSON.stringify(body), headers }),
    );
    return;
  }

  if (pointId === undefined) {
    console.error(usage);
    process.exit(1);
  }
  const patch: Record<string, boolean | number | null> = {};
  const tristate = (name: 'visible' | 'subscribe' | 'editable'): void => {
    const v = flags[name];
    if (v === undefined) return;
    if (v === 'on') patch[name] = true;
    else if (v === 'off') patch[name] = false;
    else if (v === 'unset') patch[name] = null;
    else {
      console.error(`--${name} takes on, off or unset`);
      process.exit(1);
    }
  };
  tristate('visible');
  tristate('subscribe');
  tristate('editable');
  if (flags.rate !== undefined) {
    if (flags.rate === 'unset') patch.rateMs = null;
    else if (/^\d+$/.test(flags.rate)) patch.rateMs = Number(flags.rate);
    else {
      console.error('--rate takes milliseconds or unset');
      process.exit(1);
    }
  }
  if (Object.keys(patch).length === 0) {
    console.error(usage);
    process.exit(1);
  }
  const res = await fetchJson<{ effective: WatchPointSetting; budget: { used: number; max: number } }>(
    `/api/v1/dsp/watch/${encodeURIComponent(pointId)}`,
    { method: 'PATCH', body: JSON.stringify(patch), headers },
  );
  printWatchPoint(res.effective, res.budget);
}

interface SweepJobView {
  id: string;
  state: 'running' | 'done' | 'failed';
  progress: { done: number; total: number };
  confirmed: number;
  unconfirmed: string[];
  skipped: { managed: number; notSubscribable: number };
  error?: string;
}

/** Polls a sweep job until it is done (progress on stderr). Exits with the service's error when it failed. */
async function waitForSweepJob(id: string): Promise<SweepJobView> {
  let job: SweepJobView;
  do {
    await new Promise((resolve) => setTimeout(resolve, 500));
    job = await fetchJson<SweepJobView>(`/api/v1/dsp/sweep/${id}`);
    process.stderr.write(`\r${job.progress.done}/${job.progress.total} points`);
  } while (job.state === 'running');
  process.stderr.write('\n');
  if (job.state === 'failed') {
    console.error(`\x1b[31mSweep failed:\x1b[0m ${job.error ?? 'unknown error'}`);
    process.exit(1);
  }
  return job;
}

/**
 * `pisound dsp sweep [--object X | --group G | --all] [--wait]`: one-shot read of the DSP values
 * (subscribe, first value, unsubscribe; the values land in the cache). Without --wait it prints the
 * job id and returns. With --wait it polls until the job is done and prints the unconfirmed points.
 * X is an object address or name. --all reads every catalog point (capped by PISOUND_DSP_SWEEP_MAX).
 */
async function runDspSweep(args: string[]): Promise<void> {
  const usage = [
    'Usage: pisound dsp sweep [--object <address|name>] [--group <name>] [--all] [--wait]',
    '  --object alone reads every point of one object; with --group, one group of it.',
    '  --all reads the whole catalog (capped by PISOUND_DSP_SWEEP_MAX on the service).',
  ].join('\n');
  const body: Record<string, unknown> = {};
  let wait = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--wait') {
      wait = true;
    } else if (a === '--all') {
      body.all = true;
    } else if (a === '--object' || a === '--group') {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) {
        console.error(usage);
        process.exit(1);
      }
      body[a === '--object' ? 'object' : 'group'] = value;
      i++;
    } else {
      console.error(usage);
      process.exit(1);
    }
  }
  if (body.all === undefined && body.object === undefined && body.group === undefined) {
    console.error(usage);
    process.exit(1);
  }

  const started = await fetchJson<{ id: string }>('/api/v1/dsp/sweep', { method: 'POST', body: JSON.stringify(body) });
  console.log(`Sweep ${started.id} started`);
  if (!wait) return;

  const job = await waitForSweepJob(started.id);
  console.log(`Confirmed: ${job.confirmed}   Unconfirmed: ${job.unconfirmed.length}   Skipped (held by subscriptions): ${job.skipped.managed}   Not subscribable: ${job.skipped.notSubscribable}`);
  for (const key of job.unconfirmed) console.log(`  no answer: ${key}`);
}

interface DriftView {
  state: 'ok' | 'no_sweep';
  hint?: string;
  sweepAt: string | null;
  catalogStale: boolean;
  unconfirmed: { key: string; label: string }[];
  differing: { key: string; label: string; decoded: { design: unknown; live: unknown; unit: string | null }; notable: boolean }[];
  counts: { unconfirmed: number; confirmed: number; differing: number; notable: number };
  warnings: string[];
}

/**
 * `pisound dsp drift [--object addr] [--json]`: the last sweep against the design values. Read only.
 * Lists points the DSP did not answer, and confirmed points whose live value differs from the design
 * (mutes and gains that differ are marked as notable). --json prints the report as it is.
 */
async function runDspDrift(args: string[]): Promise<void> {
  const usage = 'Usage: pisound dsp drift [--object <address>] [--json]';
  const params = new URLSearchParams();
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') {
      json = true;
    } else if (a === '--object') {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) {
        console.error(usage);
        process.exit(1);
      }
      params.set('objectAddress', value);
      i++;
    } else {
      console.error(usage);
      process.exit(1);
    }
  }
  const query = params.toString() ? `?${params.toString()}` : '';
  const view = await fetchJson<DriftView>(`/api/v1/dsp/drift${query}`);
  if (json) {
    console.log(JSON.stringify(view, null, 2));
    return;
  }
  if (view.state === 'no_sweep') {
    console.log(view.hint ?? 'No sweep has run yet.');
    return;
  }
  console.log(`\x1b[1mDrift report\x1b[0m (last sweep: ${view.sweepAt ?? 'unknown'})`);
  if (view.catalogStale) console.log('\x1b[33mCatalog is older than the design file: run pisound dsp import again.\x1b[0m');
  for (const w of view.warnings) console.log(`\x1b[33m${w}\x1b[0m`);
  console.log(`Confirmed: ${view.counts.confirmed}   Unconfirmed: ${view.counts.unconfirmed}   Differing: ${view.counts.differing} (notable: ${view.counts.notable})`);
  if (view.unconfirmed.length > 0) {
    console.log('\nNo answer from the DSP:');
    for (const u of view.unconfirmed) console.log(`  ${u.key.padEnd(16)} ${u.label}`);
  }
  if (view.differing.length > 0) {
    console.log('\nDiffers from design:');
    for (const d of view.differing) {
      const mark = d.notable ? '!' : ' ';
      const unit = d.decoded.unit ? ` ${d.decoded.unit}` : '';
      console.log(`${mark} ${d.key.padEnd(16)} ${d.label}: design ${String(d.decoded.design)}${unit}, live ${String(d.decoded.live)}${unit}`);
    }
  }
}

/** The catalog tree, optionally searched (GET /api/v1/dsp/catalog?q=). */
async function fetchCatalog(search?: string): Promise<CatalogTreeView> {
  const params = new URLSearchParams();
  if (search) params.set('q', search);
  const query = params.toString() ? `?${params.toString()}` : '';
  return fetchJson<CatalogTreeView>(`/api/v1/dsp/catalog${query}`);
}

/** Cached values by raw key. */
async function fetchValuesByKey(): Promise<Map<string, ValueItem>> {
  const res = await fetchJson<{ values: ValueItem[] }>('/api/v1/dsp/values');
  return new Map(res.values.map((v) => [v.key, v] as const));
}

/** `pisound dsp catalog [search]`: the catalog as a tree. Read only. */
async function runDspCatalog(args: string[]): Promise<void> {
  if (args.some((a) => a.startsWith('--'))) {
    console.error('Usage: pisound dsp catalog [search words]');
    process.exit(1);
  }
  const search = args.join(' ').trim() || undefined;
  for (const line of formatCatalog(await fetchCatalog(search))) console.log(line);
  console.log();
}

/**
 * `pisound dsp read <id|object>`: sweeps one point (id: raw key, slug or alias) or one object (address
 * or name), waits for the sweep, then prints the values with their stale flag.
 */
async function runDspRead(args: string[]): Promise<void> {
  const usage = 'Usage: pisound dsp read <point id | object address or name>';
  if (args.length !== 1 || args[0]!.startsWith('--')) {
    console.error(usage);
    process.exit(1);
  }
  const target = args[0]!;
  const tree = await fetchCatalog();
  const all = flattenTree(tree);
  const point = all.find((p) => p.key === target || p.id === target || p.slug === target || p.aliases.includes(target));
  let body: Record<string, unknown>;
  let points: CatalogPointView[];
  if (point) {
    body = { points: [point.key] };
    points = [point];
  } else {
    const lower = target.toLowerCase();
    const obj = tree.objects.find(
      (o) => String(o.address) === target || o.name.toLowerCase() === lower || o.label.toLowerCase() === lower,
    );
    if (!obj) {
      console.error(`\x1b[31mNo DSP point or object "${target}".\x1b[0m Try: pisound dsp catalog ${target}`);
      process.exit(1);
    }
    body = { object: obj.address };
    points = flattenTree({ ...tree, objects: [obj] });
  }

  const started = await fetchJson<{ id: string }>('/api/v1/dsp/sweep', { method: 'POST', body: JSON.stringify(body) });
  const job = await waitForSweepJob(started.id);
  const values = await fetchValuesByKey();
  for (const line of formatReadTable(points, values)) console.log(line);
  console.log(`\nConfirmed ${job.confirmed} of ${points.length}   No answer: ${job.unconfirmed.length}`);
}

/** `pisound dsp dump [--json]`: sweeps the whole catalog and prints every point. --json prints the values. */
async function runDspDump(args: string[]): Promise<void> {
  const usage = 'Usage: pisound dsp dump [--json]';
  const json = args.includes('--json');
  if (args.some((a) => a !== '--json')) {
    console.error(usage);
    process.exit(1);
  }
  const started = await fetchJson<{ id: string }>('/api/v1/dsp/sweep', { method: 'POST', body: JSON.stringify({ all: true }) });
  const job = await waitForSweepJob(started.id);
  if (json) {
    const res = await fetchJson<{ values: ValueItem[]; at: string }>('/api/v1/dsp/values');
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  const points = flattenTree(await fetchCatalog());
  const values = await fetchValuesByKey();
  for (const line of formatDumpTable(points, values)) console.log(line);
  console.log(`\nConfirmed ${job.confirmed} of ${points.length}   No answer: ${job.unconfirmed.length}`);
}

interface MeterLeaseView {
  leaseId: string;
  expiresAt: string;
  ttlMs: number;
}

interface MeterLeaseStatusView {
  active: number;
  max: number;
  defaultTtlMs: number;
  minTtlMs: number;
  maxTtlMs: number;
  soonestExpiresAt: string | null;
}

interface MeterLeaseHold {
  stop: () => Promise<void>;
}

const METER_LEASE_URL = `${API_BASE}/api/v1/dsp/meters/lease`;

/** POST to the lease route. Undefined when the service refuses or cannot be reached. */
async function postMeterLease(body: { leaseId?: string }): Promise<MeterLeaseView | undefined> {
  try {
    const res = await fetch(METER_LEASE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.ok ? ((await res.json()) as MeterLeaseView) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Takes a meter lease and renews it a third of its ttl before it lapses, until stop() releases it.
 * A renewal that fails (the lease lapsed, the service restarted) takes a new lease. Undefined when the
 * first lease cannot be taken.
 */
async function holdMeterLease(): Promise<MeterLeaseHold | undefined> {
  const first = await postMeterLease({});
  if (!first) return undefined;
  let leaseId = first.leaseId;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const renew = async (): Promise<void> => {
    timer = undefined;
    if (stopped) return;
    const next = (await postMeterLease({ leaseId })) ?? (await postMeterLease({}));
    if (stopped) return;
    if (next) leaseId = next.leaseId;
    timer = setTimeout(() => void renew(), next ? Math.max(1000, Math.floor(next.ttlMs / 3)) : 1000);
  };
  timer = setTimeout(() => void renew(), Math.max(1000, Math.floor(first.ttlMs / 3)));
  return {
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      await fetch(`${METER_LEASE_URL}/${encodeURIComponent(leaseId)}`, { method: 'DELETE' }).catch(() => undefined);
    },
  };
}

/**
 * `pisound dsp meters [status]`: holds a meter lease, renewed until Ctrl-C releases it, so the service
 * keeps the meter points subscribed while this command runs. `status` prints the lease status only
 * (GET /api/v1/dsp/meters/lease).
 */
async function runDspMeters(args: string[]): Promise<void> {
  const usage = 'Usage: pisound dsp meters [status]';
  if (args.length === 1 && args[0] === 'status') {
    const s = await fetchJson<MeterLeaseStatusView>('/api/v1/dsp/meters/lease');
    console.log(`Meter leases: ${s.active} of ${s.max} live`);
    console.log(`Soonest expiry: ${s.soonestExpiresAt ?? 'none'}`);
    console.log(`Default ttl ${s.defaultTtlMs} ms (allowed ${s.minTtlMs}-${s.maxTtlMs} ms)`);
    return;
  }
  if (args.length > 0) {
    console.error(usage);
    process.exit(1);
  }
  const hold = await holdMeterLease();
  if (!hold) {
    console.error('\x1b[31mCould not take a meter lease\x1b[0m: the service is unreachable or 8 leases are already live.');
    process.exit(1);
  }
  console.log('Meter lease held: the meter points stay subscribed while this runs. Ctrl-C releases the lease.');
  const quit = (): void => {
    void hold.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
}

/**
 * `pisound dsp watch [search] [--meters]`: a live table of the matching points, redrawn in place as
 * the SSE stream (GET /api/v1/events, dsp_value) delivers values. Ctrl-C exits cleanly. The stream
 * itself does not subscribe meters; --meters takes a meter lease for the duration of the watch.
 */
async function runDspWatch(args: string[]): Promise<void> {
  const usage = 'Usage: pisound dsp watch [search words] [--meters]';
  let meters = false;
  const words: string[] = [];
  for (const a of args) {
    if (a === '--meters') meters = true;
    else if (a.startsWith('--')) {
      console.error(usage);
      process.exit(1);
    } else words.push(a);
  }
  const search = words.join(' ').trim() || undefined;
  const points = flattenTree(await fetchCatalog(search));
  const table = new LiveTable({ points, meters });
  const header = `${ANSI.bold}DSP WATCH${ANSI.reset}  ${search ? `filter: ${search}  ` : ''}${meters ? 'meters: on  ' : ''}(Ctrl-C to quit)`;

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let meterLease: MeterLeaseHold | undefined;
  const draw = (): void => {
    timer = undefined;
    const lines = table.render(header).map((line) => line + ANSI.eraseLine);
    process.stdout.write(`${ANSI.home}${lines.join('\n')}${ANSI.clearDown}`);
  };
  const schedule = (): void => {
    timer ??= setTimeout(draw, 200);
  };
  const quit = (code: number, note?: string): void => {
    if (timer) clearTimeout(timer);
    controller.abort();
    process.stdout.write(`${ANSI.showCursor}\n${note ?? ''}`);
    const exit = (): void => process.exit(code);
    // The meter lease is released before the process exits (it would lapse on its own within its ttl).
    if (meterLease) void meterLease.stop().then(exit, exit);
    else exit();
  };
  process.on('SIGINT', () => quit(0));
  process.on('SIGTERM', () => quit(0));

  process.stdout.write(`${ANSI.hideCursor}${ANSI.clearAll}`);
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/api/v1/events`, { headers: { accept: 'text/event-stream' }, signal: controller.signal });
  } catch (err: unknown) {
    quit(1, `Could not connect to ${API_BASE}: ${err instanceof Error ? err.message : String(err)}\n`);
    return;
  }
  if (!res.ok || !res.body) {
    quit(1, `Event stream refused: HTTP ${res.status}\n`);
    return;
  }
  if (meters) {
    meterLease = await holdMeterLease();
    if (!meterLease) {
      quit(1, 'Could not take a meter lease: the service is unreachable or 8 leases are already live.\n');
      return;
    }
  }
  // Subscribe first, then read the current values: a value that arrives in between is kept by lastSeenAt.
  for (const v of (await fetchJson<{ values: ValueItem[] }>('/api/v1/dsp/values')).values) table.apply(v);
  draw();

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const message of parser.feed(decoder.decode(value, { stream: true }))) {
        if (message.event !== 'dsp_value') continue;
        try {
          if (table.apply(JSON.parse(message.data) as ValueItem)) schedule();
        } catch {
          // A malformed message is skipped; the next one still updates the table.
        }
      }
    }
    quit(1, 'The service closed the event stream.\n');
  } catch (err: unknown) {
    if (controller.signal.aborted) return;
    quit(1, `Event stream failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

async function runDspCommand(args: string[]): Promise<void> {
  const sub = args[0];

  if (sub === 'catalog') {
    await runDspCatalog(args.slice(1));
    return;
  }

  if (sub === 'read') {
    await runDspRead(args.slice(1));
    return;
  }

  if (sub === 'dump') {
    await runDspDump(args.slice(1));
    return;
  }

  if (sub === 'watch') {
    await runDspWatch(args.slice(1));
    return;
  }

  if (sub === 'meters') {
    await runDspMeters(args.slice(1));
    return;
  }

  if (sub === 'import') {
    await runDspImport(args.slice(1));
    return;
  }

  if (sub === 'watch-config') {
    await runDspWatchConfig(args.slice(1));
    return;
  }

  if (sub === 'sweep') {
    await runDspSweep(args.slice(1));
    return;
  }

  if (sub === 'drift') {
    await runDspDrift(args.slice(1));
    return;
  }

  if (sub === 'points') {
    const params = new URLSearchParams();
    const zoneIdx = args.indexOf('--zone');
    if (zoneIdx !== -1) {
      const zone = args[zoneIdx + 1];
      if (!zone || zone.startsWith('--')) {
        console.error(`Usage: pisound dsp points [--zone <pa|sakasti|stream|radio|input|meter>] [--writable]`);
        process.exit(1);
      }
      params.set('zone', zone);
    }
    if (args.includes('--writable')) params.set('writable', 'true');
    const query = params.toString() ? `?${params.toString()}` : '';
    const res = await fetchJson<{ points: DspPoint[] }>(`/api/v1/dsp/points${query}`);
    console.log(`\n\x1b[1m=== DSP POINTS (${res.points.length}) ===\x1b[0m`);
    for (const p of res.points) {
      const flags = `${p.writable ? 'rw' : 'ro'}${p.verified ? '' : ' unverified'}`;
      console.log(`  ${p.id.padEnd(28)} ${p.zone.padEnd(8)} ${p.kind.padEnd(10)} ${flags.padEnd(14)} ${p.label}`);
    }
    console.log();
    return;
  }

  if (sub === 'values') {
    const res = await fetchJson<{ values: DspSnapshotItem[]; at: string }>('/api/v1/dsp/values');
    console.log(`\n\x1b[1m=== DSP VALUES (${res.values.length}) at ${res.at} ===\x1b[0m`);
    if (res.values.length === 0) {
      console.log('  No values read yet (DSP offline, or no subscription answer received).');
    }
    for (const v of res.values) {
      const shown = typeof v.value === 'number' ? v.value.toFixed(2) : v.value === null ? '-' : String(v.value);
      console.log(
        `  ${v.pointId.padEnd(28)} ${shown.padStart(12)}  raw=${v.raw === undefined ? '-' : v.raw}  pct=${v.percent === undefined ? '-' : v.percent.toFixed(2)}`,
      );
    }
    console.log();
    return;
  }

  if (sub === 'router') {
    const res = await fetchJson<RouterView>('/api/v1/dsp/router');
    const byKey = new Map(res.crosspoints.map((c) => [`${c.in}:${c.out}`, c]));
    const cell = (inN: number, outN: number): string => {
      const on = byKey.get(`${inN}:${outN}`)?.on;
      if (on === null || on === undefined) return DSP_CELL_UNKNOWN;
      return on ? DSP_CELL_ON : DSP_CELL_OFF;
    };
    console.log(`\n\x1b[1m=== DSP ROUTER P71 (rows: inputs, columns: outputs) ===\x1b[0m`);
    console.log(`${' '.repeat(15)}${res.outputs.map((o) => String(o.n).padStart(3)).join('')}`);
    for (const i of res.inputs) {
      const cells = res.outputs.map((o) => `  ${cell(i.n, o.n)}`).join('');
      console.log(`${String(i.n).padStart(2)} ${i.name.padEnd(12)}${cells}`);
    }
    console.log(`\nLegend: ${DSP_CELL_ON} on   ${DSP_CELL_OFF} off   ${DSP_CELL_UNKNOWN} not read yet`);
    console.log(`Outputs:`);
    for (const o of res.outputs) {
      console.log(`  ${String(o.n).padStart(2)} ${o.name.padEnd(18)} [${o.zone}]`);
    }
    console.log();
    return;
  }

  if (sub === 'outputs') {
    const res = await fetchJson<{ outputs: NamedOutputView[]; mixerMains: MixerMainView[] }>('/api/v1/dsp/outputs');
    console.log(`\n\x1b[1m=== DSP NAMED OUTPUTS ===\x1b[0m`);
    for (const o of res.outputs) {
      const parts: string[] = [];
      if ('gainDb' in o) parts.push(`gain ${fmtDb(o.gainDb)}`);
      if ('masterGainDb' in o) parts.push(`master ${fmtDb(o.masterGainDb)}`);
      if ('muted' in o) parts.push(`mute ${fmtMute(o.muted)}`);
      if ('gainMuted' in o) parts.push(`gain-stage mute ${fmtMute(o.gainMuted)}`);
      if ('meterDb' in o) parts.push(`meter ${fmtDb(o.meterDb)}`);
      if ('delayRaw' in o) parts.push(`delay raw ${o.delayRaw ?? '?'}`);
      const sources = o.sources === null ? '?' : o.sources.length > 0 ? o.sources.join(', ') : '(none)';
      console.log(`  ${o.name.padEnd(18)} [${o.zone}] ${parts.join(' | ')}`);
      console.log(`    sources: ${sources}`);
    }
    console.log(`\n\x1b[1mMixer mains (router inputs, not outputs)\x1b[0m`);
    for (const m of res.mixerMains) {
      console.log(`  ${m.id.padEnd(14)} ${m.label}: gain ${fmtDb(m.gainDb)} | ${fmtMute(m.muted)}`);
    }
    console.log();
    return;
  }

  if (sub === 'sakasti') {
    const res = await fetchJson<SakastiView>('/api/v1/dsp/sakasti');
    console.log(`\n\x1b[1m=== SAKASTI / SEIMI ===\x1b[0m`);
    console.log(`Gain: ${fmtDb(res.gainDb)} | ${fmtMute(res.muted)}`);
    console.log(`HPF:  ${fmtBypass(res.hpf.bypass)} | ${fmtHz(res.hpf.frequencyHz)}`);
    console.log(`EQ bands:`);
    for (const b of res.eq) {
      const boost = b.boostCutRaw === null ? '?' : String(b.boostCutRaw);
      const width = b.widthRaw === null ? '?' : String(b.widthRaw);
      console.log(`  band ${b.band}: ${fmtBypass(b.bypass).padEnd(9)} ${fmtHz(b.frequencyHz).padStart(12)}  boost/cut raw ${boost}  width raw ${width}`);
    }
    console.log(`\nNote: ${res.note}\n`);
    return;
  }

  if (sub === 'video') {
    const res = await fetchJson<{ left: VideoChannelView; right: VideoChannelView }>('/api/v1/dsp/inputs/video');
    console.log(`\n\x1b[1m=== VIDEOMIX INPUTS (card C ch3/ch4) ===\x1b[0m`);
    for (const [label, ch] of [
      ['VideoMix L', res.left],
      ['VideoMix R', res.right],
    ] as const) {
      console.log(`  ${label.padEnd(12)} gain ${fmtDb(ch.gainDb)} | ${fmtMute(ch.muted)} | meter ${fmtDb(ch.meterDb)}`);
    }
    console.log();
    return;
  }

  // ---- Set API: every command below only proposes. Packets go out after `pisound dsp confirm`. ----

  if (sub === 'set') {
    const pointId = args[1];
    const raw = args[2];
    const value = raw === undefined ? undefined : parseDspValue(raw);
    if (!pointId || raw === undefined || value === undefined) {
      console.error(`Usage: pisound dsp set <pointId> <value>`);
      console.error(`  value: a number (dB for gains, Hz for frequencies) or on|off|true|false|muted|unmuted`);
      console.error(`  point ids: pisound dsp points --writable`);
      process.exit(1);
    }
    // Propose only: prints the proposal id and the confirm commands. Never confirms.
    await proposeDspChange(`/api/v1/dsp/points/${encodeURIComponent(pointId)}`, { value });
    return;
  }

  if (sub === 'router-set') {
    const inN = args[1];
    const outN = args[2];
    const gainRaw = readFlag(args, '--gain');
    const on = args.includes('--on');
    const off = args.includes('--off');
    if (!inN || !outN || (on && off) || (!on && !off && gainRaw === undefined)) {
      console.error(`Usage: pisound dsp router-set <in 1-14> <out 1-14> [--on|--off] [--gain dB]`);
      process.exit(1);
    }
    const body: { on?: boolean; gainDb?: number } = {};
    if (on || off) body.on = on;
    if (gainRaw !== undefined) body.gainDb = parseNumberFlag(gainRaw, '--gain');
    await proposeDspChange(`/api/v1/dsp/router/${inN}/${outN}`, body);
    return;
  }

  if (sub === 'sakasti-set') {
    const gainRaw = readFlag(args, '--gain');
    const hpfRaw = readFlag(args, '--hpf-hz');
    const bypassRaw = readFlag(args, '--hpf-bypass');
    const mute = args.includes('--mute');
    const unmute = args.includes('--unmute');
    if (bypassRaw !== undefined && bypassRaw !== 'on' && bypassRaw !== 'off') {
      console.error(`--hpf-bypass must be on (HPF bypassed) or off (HPF active).`);
      process.exit(1);
    }
    if (mute && unmute) {
      console.error(`Use either --mute or --unmute, not both.`);
      process.exit(1);
    }
    const body: { gainDb?: number; muted?: boolean; hpf?: { frequencyHz?: number; bypass?: boolean } } = {};
    if (gainRaw !== undefined) body.gainDb = parseNumberFlag(gainRaw, '--gain');
    if (mute || unmute) body.muted = mute;
    if (hpfRaw !== undefined || bypassRaw !== undefined) {
      body.hpf = {};
      if (hpfRaw !== undefined) body.hpf.frequencyHz = parseNumberFlag(hpfRaw, '--hpf-hz');
      if (bypassRaw !== undefined) body.hpf.bypass = bypassRaw === 'on';
    }
    if (Object.keys(body).length === 0) {
      console.error(`Usage: pisound dsp sakasti-set [--gain dB] [--mute|--unmute] [--hpf-hz n] [--hpf-bypass on|off]`);
      process.exit(1);
    }
    await proposeDspChange('/api/v1/dsp/sakasti', body);
    return;
  }

  if (sub === 'video-set') {
    const leftRaw = readFlag(args, '--left-gain');
    const rightRaw = readFlag(args, '--right-gain');
    const mute = args.includes('--mute');
    const unmute = args.includes('--unmute');
    if (mute && unmute) {
      console.error(`Use either --mute or --unmute, not both.`);
      process.exit(1);
    }
    if (leftRaw === undefined && rightRaw === undefined && !mute && !unmute) {
      console.error(`Usage: pisound dsp video-set [--left-gain dB] [--right-gain dB] [--mute|--unmute]`);
      console.error(`  --mute and --unmute apply to both VideoMix L and R.`);
      process.exit(1);
    }
    const body: { left?: { gainDb?: number; muted?: boolean }; right?: { gainDb?: number; muted?: boolean } } = {};
    const left: { gainDb?: number; muted?: boolean } = {};
    const right: { gainDb?: number; muted?: boolean } = {};
    if (leftRaw !== undefined) left.gainDb = parseNumberFlag(leftRaw, '--left-gain');
    if (rightRaw !== undefined) right.gainDb = parseNumberFlag(rightRaw, '--right-gain');
    if (mute || unmute) {
      left.muted = mute;
      right.muted = mute;
    }
    if (Object.keys(left).length > 0) body.left = left;
    if (Object.keys(right).length > 0) body.right = right;
    await proposeDspChange('/api/v1/dsp/inputs/video', body);
    return;
  }

  if (sub === 'confirm') {
    const changeId = args[1];
    const stepRaw = readFlag(args, '--step');
    const hash = readFlag(args, '--hash');
    const step = stepRaw === undefined ? NaN : Number(stepRaw);
    if (!changeId || (step !== 1 && step !== 2)) {
      console.error(`Usage: pisound dsp confirm <changeId> --step 1|2 [--hash <restatementHash>]`);
      process.exit(1);
    }
    const res = await fetchJson<{ ok: boolean; proposal: DspProposal }>(`/api/v1/dsp/changes/${changeId}/confirm`, {
      method: 'POST',
      body: JSON.stringify({ step, ...(hash !== undefined ? { restatementHash: hash } : {}) }),
    });
    const p = res.proposal;
    if (p.status === 'applied') {
      console.log(`\x1b[32m[APPLIED]\x1b[0m Change ${p.changeId} sent to the DSP.`);
      console.log(p.restatement);
      return;
    }
    console.log(`\x1b[33m[STEP ${step} RECORDED]\x1b[0m Change ${p.changeId} is NOT applied yet.`);
    console.log(p.restatement);
    console.log(`Next: pisound dsp confirm ${p.changeId} --step ${p.confirmationsDone + 1} --hash ${p.restatementHash}`);
    return;
  }

  if (sub === 'changes') {
    const res = await fetchJson<{ mode: string; changes: DspProposal[]; audit: DspAuditEntry[] }>('/api/v1/dsp/changes');
    console.log(`\n\x1b[1m=== DSP CHANGES (write mode: ${res.mode}) ===\x1b[0m`);
    if (res.changes.length === 0) console.log('  No proposals.');
    for (const c of res.changes) {
      console.log(`  ${c.changeId} [${c.status}] confirmations ${c.confirmationsDone}/${c.requiredConfirmations} zones ${c.zones.join(',')} expires ${c.expiresAt}`);
      console.log(`    ${c.restatement.split('\n').join('\n    ')}`);
    }
    console.log(`\n\x1b[1mAudit (last 20)\x1b[0m`);
    for (const e of res.audit.slice(-20)) {
      console.log(`  ${e.at} ${e.action.padEnd(8)} ${(e.changeId ?? '-').slice(0, 8).padEnd(8)} ${e.detail}`);
    }
    console.log();
    return;
  }

  if (sub === 'gate') {
    const mode = args[1];
    if (mode === undefined) {
      printWriteGate(await fetchJson<DspWriteGateState>('/api/v1/dsp/gate'));
      return;
    }
    if (mode !== 'off' && mode !== 'confirm') {
      console.error(`Usage: pisound dsp gate [off|confirm]`);
      process.exit(1);
    }
    printWriteGate(
      await fetchJson<DspWriteGateState>('/api/v1/dsp/gate', { method: 'PUT', body: JSON.stringify({ mode }) }),
    );
    return;
  }

  console.error(
    `Usage: pisound dsp <import <design.device> [--out path] | points [--zone z] [--writable] | values | router | outputs | sakasti | video | set | router-set | sakasti-set | video-set | confirm | changes | gate [off|confirm] | watch-config [get|set ...] | sweep [--object x] [--all] [--wait] | drift [--object x] [--json] | catalog [search] | read <id|object> | dump [--json] | watch [search] [--meters]>`,
  );
  process.exit(1);
}

export async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0] || 'status';

  if (command === 'status' || command === 'ls' || command === 'list') {
    const snapshot = await fetchJson<SystemSoundSnapshot>('/api/v1/status');
    printStatusTable(snapshot);
    return;
  }

  if (command === 'probe') {
    const isJson = args.includes('--json');
    let gatewayUrl: string | undefined;
    const gwIndex = args.indexOf('--gateway');
    if (gwIndex !== -1 && args[gwIndex + 1]) {
      gatewayUrl = args[gwIndex + 1];
    }
    const query = gatewayUrl ? `?gateway=${encodeURIComponent(gatewayUrl)}` : '';
    const probe = await fetchJson<EcosystemProbeResult>(`/api/v1/probe${query}`);
    if (isJson) {
      console.log(JSON.stringify(probe, null, 2));
      return;
    }
    console.log(`\n\x1b[1m=== PISOUND ECOSYSTEM PROBE ===\x1b[0m`);
    console.log(`Overall:         ${probe.ok ? '\x1b[32mOK / REACHABLE\x1b[0m' : '\x1b[31mDEGRADED\x1b[0m'}`);
    console.log(`Mode:            ${probe.soundweb.mode}`);
    console.log(`Soundweb DSP:    ${probe.soundweb.host}:${probe.soundweb.port} (${probe.soundweb.status.toUpperCase()})`);
    console.log(`DSP Reachable:   ${probe.soundweb.reachable ? '\x1b[32mYES\x1b[0m' : '\x1b[31mNO\x1b[0m'}${probe.soundweb.latencyMs !== undefined ? ` (${probe.soundweb.latencyMs}ms)` : ''}`);
    if (probe.soundweb.error) {
      console.log(`DSP Error:       \x1b[31m${probe.soundweb.error}\x1b[0m`);
    }
    if (probe.gateway) {
      console.log(`Pi Gateway:      ${probe.gateway.url} -> ${probe.gateway.reachable ? '\x1b[32mONLINE\x1b[0m' : '\x1b[31mOFFLINE\x1b[0m'}${probe.gateway.latencyMs !== undefined ? ` (${probe.gateway.latencyMs}ms)` : ''}`);
      if (probe.gateway.error) {
        console.log(`Gateway Error:   \x1b[31m${probe.gateway.error}\x1b[0m`);
      }
    }
    console.log(`Telemetry:       ${probe.telemetry.running ? '\x1b[32mRUNNING\x1b[0m' : 'STOPPED'} -> ${probe.telemetry.host}:${probe.telemetry.port}`);
    console.log();
    return;
  }

  if (command === 'profiles') {
    const res = await fetchJson<{ profiles: InputProfileDefinition[] }>('/api/v1/profiles');
    console.log(`\n\x1b[1m=== SAATAVILLA OLEVAT INPUT PROFIILIT ===\x1b[0m\n`);
    for (const p of res.profiles) {
      console.log(`  \x1b[1m\x1b[36m${p.id.padEnd(9)}\x1b[0m  \x1b[32m${p.name.padEnd(25)}\x1b[0m  Fader: ${p.defaultVolume}%  AGC: ${p.defaultAgc.mode}`);
      console.log(`             HPF: ${p.defaultEq.hpfEnabled ? `${p.defaultEq.hpfHz}Hz` : 'OFF'} | Low: ${p.defaultEq.lowDb}dB | Mid: ${p.defaultEq.midHz}Hz (${p.defaultEq.midDb}dB) | High: ${p.defaultEq.highDb}dB`);
      console.log(`             ${p.description}\n`);
    }
    return;
  }

  if (command === 'mix' || command === 'mixes') {
    const mixId = args[1];

    if (!mixId || mixId === 'list' || mixId === 'ls') {
      const res = await fetchJson<{ mixes: AudioMixConfig[]; masterStates: MixMasterState[] }>('/api/v1/mixes');
      console.log(`\n\x1b[1m=== AUDIO MIKSAUKSET (CONFIGURED MIXES) ===\x1b[0m\n`);
      for (const m of res.mixes) {
        const master = res.masterStates.find((s) => s.id === m.id);
        const modeBadge =
          m.controlType === 'toggle'
            ? '\x1b[33m[ON/OFF TOGGLE ONLY - NO GAIN]\x1b[0m'
            : '\x1b[36m[FULL FADER GAIN + MUTE]\x1b[0m';
        const muteBadge = master?.isMuted ? '\x1b[41m\x1b[37m MUTED \x1b[0m' : '\x1b[42m\x1b[30m ACTIVE \x1b[0m';
        console.log(`  \x1b[1m\x1b[32m${m.id.padEnd(10)}\x1b[0m  ${m.name.padEnd(28)}  ${modeBadge}`);
        console.log(`              Master Vol: \x1b[1m${master?.volumePercent ?? m.defaultMasterVolume}%\x1b[0m | Master Status: ${muteBadge}\n`);
      }
      return;
    }

    const sub = args[2];

    // Master volume or mute
    if (sub === 'master') {
      const volNum = parseFloat(args[3] || '');
      if (isNaN(volNum) || volNum < 0 || volNum > 100) {
        console.error(`Invalid master volume: ${args[3]}. Must be 0..100.`);
        process.exit(1);
      }
      const res = await gatedFetch<{ ok: boolean; master: MixMasterState }>(`/api/v1/mixes/${mixId}/master/volume`, {
        method: 'POST',
        body: JSON.stringify({ volumePercent: volNum }),
      });
      if (!res) return;
      console.log(`\x1b[32m[OK]\x1b[0m Mix '${mixId}' master volume set to ${res.master.volumePercent}%`);
      return;
    }

    if (sub === 'mute') {
      const res = await gatedFetch<{ ok: boolean; master: MixMasterState }>(`/api/v1/mixes/${mixId}/master/mute`, {
        method: 'POST',
        body: JSON.stringify({ muted: true }),
      });
      if (!res) return;
      console.log(`\x1b[31m[MUTED]\x1b[0m Mix '${mixId}' master is now MUTED`);
      return;
    }

    if (sub === 'unmute') {
      const res = await gatedFetch<{ ok: boolean; master: MixMasterState }>(`/api/v1/mixes/${mixId}/master/mute`, {
        method: 'POST',
        body: JSON.stringify({ muted: false }),
      });
      if (!res) return;
      console.log(`\x1b[32m[OPEN]\x1b[0m Mix '${mixId}' master is now UNMUTED`);
      return;
    }

    // Inspect single mix table
    if (!sub || sub === 'status') {
      const res = await fetchJson<{
        config: AudioMixConfig;
        master: MixMasterState;
        channels: Array<{
          id: string;
          name: string;
          role: string;
          send: ChannelMixSend;
          peakDbfs: number;
        }>;
      }>(`/api/v1/mixes/${mixId}`);

      const typeLabel =
        res.config.controlType === 'toggle'
          ? '\x1b[33mON/OFF ROUTING (NO GAIN FADERS)\x1b[0m'
          : '\x1b[36mPER-CHANNEL GAIN FADERS\x1b[0m';

      console.log(`\n\x1b[1m=== MIX: ${res.config.name} (${res.config.id}) ===\x1b[0m`);
      console.log(`Mode: ${typeLabel} | Master: ${res.master.volumePercent}% (${res.master.isMuted ? 'MUTED' : 'UNMUTED'})\n`);
      console.log(`-----------------------------------------------------------------------------------------------`);

      for (const ch of res.channels) {
        const idStr = ch.id.padEnd(10);
        const nameStr = ch.name.padEnd(15);
        const stateBadge = ch.send.enabled
          ? '\x1b[42m\x1b[30m ROUTED (ON) \x1b[0m'
          : '\x1b[41m\x1b[37m MUTED (OFF) \x1b[0m';
        const gainStr =
          res.config.controlType === 'gain'
            ? `Gain: \x1b[1m${ch.send.volumePercent.toFixed(1)}%\x1b[0m`.padEnd(16)
            : '\x1b[90m(Gain N/A)\x1b[0m'.padEnd(16);

        console.log(`  ${idStr} ${nameStr}  ${stateBadge}  ${gainStr}  (${ch.role})`);
      }
      console.log();
      return;
    }

    // Subcommand is a channel ID: pisound mix <mixId> <channelId> <on|off|toggle|vol <val>>
    const channelId = sub;
    const action = args[3];

    if (!action || action === 'toggle') {
      const res = await gatedFetch<{ ok: boolean; send: ChannelMixSend }>(
        `/api/v1/mixes/${mixId}/channels/${channelId}/toggle`,
        { method: 'POST' }
      );
      if (!res) return;
      const st = res.send.enabled ? '\x1b[32mROUTED (ON)\x1b[0m' : '\x1b[31mMUTED (OFF)\x1b[0m';
      console.log(`\x1b[32m[OK]\x1b[0m ${channelId} in mix '${mixId}' toggled -> ${st}`);
      return;
    }

    if (action === 'on') {
      const res = await gatedFetch<{ ok: boolean; send: ChannelMixSend }>(
        `/api/v1/mixes/${mixId}/channels/${channelId}`,
        {
          method: 'POST',
          body: JSON.stringify({ enabled: true }),
        }
      );
      if (!res) return;
      console.log(`\x1b[32m[OK]\x1b[0m ${channelId} is now \x1b[32m\x1b[1mROUTED (ON)\x1b[0m in mix '${mixId}'`);
      return;
    }

    if (action === 'off') {
      const res = await gatedFetch<{ ok: boolean; send: ChannelMixSend }>(
        `/api/v1/mixes/${mixId}/channels/${channelId}`,
        {
          method: 'POST',
          body: JSON.stringify({ enabled: false }),
        }
      );
      if (!res) return;
      console.log(`\x1b[33m[OK]\x1b[0m ${channelId} is now \x1b[31m\x1b[1mMUTED (OFF)\x1b[0m in mix '${mixId}'`);
      return;
    }

    if (action === 'vol' || action === 'volume') {
      const volNum = parseFloat(args[4] || '');
      if (isNaN(volNum) || volNum < 0 || volNum > 100) {
        console.error(`Invalid volume percentage: ${args[4]}. Must be 0..100.`);
        process.exit(1);
      }
      const res = await gatedFetch<{ ok: boolean; send: ChannelMixSend }>(
        `/api/v1/mixes/${mixId}/channels/${channelId}`,
        {
          method: 'POST',
          body: JSON.stringify({ volumePercent: volNum }),
        }
      );
      if (!res) return;
      console.log(`\x1b[32m[OK]\x1b[0m ${channelId} gain set to ${res.send.volumePercent}% in mix '${mixId}'`);
      return;
    }

    console.error(`Usage: pisound mix <mixId> <channelId> [on|off|toggle|vol <0-100>]`);
    process.exit(1);
  }

  if (command === 'mic') {
    const micId = args[1];
    const action = args[2];

    if (!micId) {
      console.error(`Usage: pisound mic <mic-id> [on|off|toggle|solo|vol <0-100>|profile <name>|agc <none|pi|blu>|eq]`);
      process.exit(1);
    }

    if (!action || action === 'status') {
      const ch = await fetchJson<MicChannelState>(`/api/v1/mics/${micId}`);
      console.log(ch);
      return;
    }

    if (action === 'on') {
      const res = await gatedFetch<{ ok: boolean; channel: MicChannelState }>(`/api/v1/mics/${micId}/state`, {
        method: 'POST',
        body: JSON.stringify({ on: true }),
      });
      if (!res) return;
      console.log(`\x1b[32m[OK]\x1b[0m ${res.channel.name} (${res.channel.id}) is now \x1b[32m\x1b[1mON (Live)\x1b[0m`);
      return;
    }

    if (action === 'off') {
      const res = await gatedFetch<{ ok: boolean; channel: MicChannelState }>(`/api/v1/mics/${micId}/state`, {
        method: 'POST',
        body: JSON.stringify({ on: false }),
      });
      if (!res) return;
      console.log(`\x1b[33m[OK]\x1b[0m ${res.channel.name} (${res.channel.id}) is now \x1b[31m\x1b[1mMUTED (Off)\x1b[0m`);
      return;
    }

    if (action === 'toggle') {
      const res = await gatedFetch<{ ok: boolean; channel: MicChannelState }>(`/api/v1/mics/${micId}/toggle`, {
        method: 'POST',
      });
      if (!res) return;
      const st = res.channel.isOn ? '\x1b[32mON (Live)\x1b[0m' : '\x1b[31mMUTED (Off)\x1b[0m';
      console.log(`\x1b[32m[OK]\x1b[0m ${res.channel.name} toggled -> ${st}`);
      return;
    }

    if (action === 'solo') {
      const res = await gatedFetch<{ ok: boolean; solo: string; channel: MicChannelState }>(`/api/v1/mics/${micId}/solo`, {
        method: 'POST',
      });
      if (!res) return;
      console.log(`\x1b[35m\x1b[1m[SOLO ACTIVE]\x1b[0m ${res.channel.name} (${res.channel.id}) is ON. All other wireless mics MUTED.`);
      return;
    }

    if (action === 'vol' || action === 'volume') {
      const volNum = parseFloat(args[3] || '');
      if (isNaN(volNum) || volNum < 0 || volNum > 100) {
        console.error(`Invalid volume percentage: ${args[3]}. Must be 0..100.`);
        process.exit(1);
      }
      const res = await gatedFetch<{ ok: boolean; channel: MicChannelState }>(`/api/v1/mics/${micId}/volume`, {
        method: 'POST',
        body: JSON.stringify({ volumePercent: volNum }),
      });
      if (!res) return;
      console.log(`\x1b[32m[OK]\x1b[0m ${res.channel.name} volume set to ${res.channel.volumePercent}%`);
      return;
    }

    if (action === 'profile') {
      const profileName = args[3];
      if (!profileName) {
        console.error(`Usage: pisound mic <id> profile <speech|vocal|guitar|piano|choir|organ|drums|ambient|custom>`);
        process.exit(1);
      }
      const res = await gatedFetch<{ ok: boolean; channel: MicChannelState }>(`/api/v1/mics/${micId}/profile`, {
        method: 'POST',
        body: JSON.stringify({ profile: profileName }),
      });
      if (!res) return;
      console.log(`\x1b[32m[OK]\x1b[0m ${res.channel.name} profile set to \x1b[1m\x1b[36m${res.channel.profile}\x1b[0m (Fader: ${res.channel.volumePercent}%, AGC: ${res.channel.agc.mode}, HPF: ${res.channel.eq.hpfHz}Hz)`);
      return;
    }

    if (action === 'agc') {
      const modeStr = args[3];
      if (!['none', 'pi', 'blu', 'agc-pi', 'agc-blu'].includes(modeStr || '')) {
        console.error(`Usage: pisound mic <id> agc <none|pi|blu>`);
        process.exit(1);
      }
      const mappedMode = modeStr === 'pi' ? 'agc-pi' : modeStr === 'blu' ? 'agc-blu' : modeStr;
      const res = await fetchJson<{ ok: boolean; id: string; agc: { mode: string } }>(`/api/v1/mics/${micId}/agc`, {
        method: 'POST',
        body: JSON.stringify({ mode: mappedMode }),
      });
      console.log(`\x1b[32m[OK]\x1b[0m ${micId} AGC mode set to \x1b[1m${res.agc.mode}\x1b[0m`);
      return;
    }

    if (action === 'eq') {
      const chEq = await fetchJson<{ id: string; eq: Record<string, unknown> }>(`/api/v1/mics/${micId}/eq`);
      console.log(`EQ for ${micId}:`, chEq.eq);
      return;
    }

    console.error(`Unknown mic action: ${action}. Valid: on, off, toggle, solo, vol, profile, agc, eq`);
    process.exit(1);
  }

  if (command === 'wireless') {
    const sub = args[1];
    if (sub === 'mute-all' || sub === 'off') {
      const res = await gatedFetch('/api/v1/groups/wireless/mute-all', { method: 'POST' });
      if (!res) return;
      console.log(`\x1b[31m\x1b[1m[ALL WIRELESS MUTED]\x1b[0m All 14 wireless mics are now MUTED.`);
      return;
    }
    if (sub === 'all-on' || sub === 'on') {
      const res = await gatedFetch('/api/v1/groups/wireless/unmute-all', { method: 'POST' });
      if (!res) return;
      console.log(`\x1b[32m\x1b[1m[ALL WIRELESS OPEN]\x1b[0m All 14 wireless mics are now OPEN.`);
      return;
    }
    console.error(`Usage: pisound wireless [mute-all | all-on]`);
    process.exit(1);
  }

  if (command === 'dsp') {
    await runDspCommand(args.slice(1));
    return;
  }

  if (command === 'agc') {
    await runAgcCommand(args.slice(1));
    return;
  }

  if (command === 'preset') {
    const target = args[1];
    if (!target) {
      console.error(`Usage: pisound preset <normal | mixer | open | mute | <number>>`);
      process.exit(1);
    }
    const res = await fetchJson<{ ok: boolean; status: string; proposal: { changeId: string; restatement: string; restatementHash: string; requiredConfirmations: number } }>(`/api/v1/presets/${target}`, {
      method: 'POST',
    });
    const p = res.proposal;
    console.log(`\x1b[33m[PROPOSED]\x1b[0m Preset recall is NOT applied yet. Change ${p.changeId}`);
    console.log(p.restatement);
    console.log(`Confirmations required: ${p.requiredConfirmations}. Restatement hash: ${p.restatementHash}`);
    console.log(`Confirm with POST /api/v1/dsp/changes/${p.changeId}/confirm {"step":1} then {"step":${p.requiredConfirmations},"restatementHash":"${p.restatementHash}"}`);
    return;
  }

  console.log(`pisound - Sound & Mic Controller CLI

Usage:
  pisound status                           Show full status table of all mics, profiles & AGC
  pisound probe [--gateway <url>] [--json] Probe Soundweb DSP hardware & Pi Gateway reachability
  pisound profiles                         List all available input profiles with EQ & AGC settings
  pisound mix list                         List all configured mixes (Sali, Striimi, Web Radio, etc.)
  pisound mix <mixId>                      Show channel status in a mix (e.g. 'pisound mix sali')
  pisound mix <mixId> <micId> on|off       Route or mute a mic in a specific mix
  pisound mix <mixId> <micId> vol <0-100>  Set mic gain in a gain mix (striimi, webradio)
  pisound mix <mixId> master <0-100>       Set master volume of a mix
  pisound mix <mixId> mute|unmute          Mute or unmute master of a mix
  pisound mic <id> on                      Turn on (unmute) a specific microphone
  pisound mic <id> off                     Mute a specific microphone
  pisound mic <id> toggle                  Toggle mic between on and off
  pisound mic <id> solo                    Solo mic (turns this on, mutes all other wireless)
  pisound mic <id> vol <0-100>             Set mic gain/volume percentage
  pisound mic <id> profile <name>          Assign profile (speech, vocal, guitar, piano, choir, organ, drums)
  pisound mic <id> agc <none|pi|blu>       Set AGC auto-leveler mode
  pisound wireless mute-all                Instantly mute all wireless mics
  pisound wireless all-on                  Unmute all wireless mics
  pisound preset <normal|mixer|open|mute>  Recall an audio routing preset
  pisound agc gate [off|bypass]            Show or set the AGC gate (soft layer; hard is PISOUND_AGC_WRITE)
  pisound dsp import <design.device> [--out p] Generate the DSP catalog from an Audio Architect export (default out: PISOUND_DSP_CATALOG_PATH)
  pisound dsp points [--zone z] [--writable] List DSP point catalog (zones: pa, sakasti, stream, radio, input, meter)
  pisound dsp values                       Show cached DSP values (decoded, with raw)
  pisound dsp router                       14x14 router matrix (● on, · off, ? not read)
  pisound dsp outputs                      Named outputs: Main L/R, SUB, Sakasti, monitors, delays, radio, streams
  pisound dsp sakasti                      Sakasti/Seimi gain, mute, HPF and EQ bands
  pisound dsp video                        VideoMix L/R input gain, mute and meter
  pisound dsp set <pointId> <value>        Propose one change (value: dB/Hz number, or on|off|muted|unmuted). Not applied yet
  pisound dsp router-set <in> <out> [--on|--off] [--gain dB]
                                           Propose a router crosspoint change (in/out 1-14)
  pisound dsp sakasti-set [--gain dB] [--mute|--unmute] [--hpf-hz n] [--hpf-bypass on|off]
                                           Propose Sakasti/Seimi changes (--hpf-bypass on = HPF bypassed)
  pisound dsp video-set [--left-gain dB] [--right-gain dB] [--mute|--unmute]
                                           Propose VideoMix L/R changes (--mute applies to both)
  pisound dsp confirm <changeId> --step 1|2 [--hash h]
                                           Confirm a proposal. PA changes need step 1, then step 2 with --hash
  pisound dsp changes                      List proposals and the audit log
  pisound dsp watch-config [get]           Show the watch config: visible, subscribed and editable points, budget
  pisound dsp watch-config set <pointId> [--visible on|off|unset] [--subscribe on|off|unset] [--rate ms|unset] [--editable on|off|unset] [--role admin]
                                           Change one point's watch entry. --editable needs --role admin
  pisound dsp watch-config set --file <entries.json> [--role admin]
                                           Replace the whole watch config from a JSON file
  pisound dsp catalog [search]             The DSP catalog as objects, groups and points (search over label, slug, name, channel and alias)
  pisound dsp read <id|object>             Sweep one point or object, then print the values (stale flag)
  pisound dsp dump [--json]                Sweep the whole catalog and print every point (--json: the values)
  pisound dsp watch [search] [--meters]    Live table of values, updated from the event stream (Ctrl-C to quit). --meters holds a meter lease
  pisound dsp meters [status]              Hold a meter lease until Ctrl-C (meters stay subscribed); status shows the leases (read only)
  pisound dsp sweep [--object <addr|name>] [--group g] [--all] [--wait]
                                           One-shot read of DSP values into the cache (subscribe, first value, unsubscribe)
  pisound dsp drift [--object <addr>] [--json]
                                           Last sweep against the design: unconfirmed points, live values that differ (read only)
`);
}

// Run CLI if invoked directly
const isMain = process.argv[1]?.endsWith('cli.ts') || process.argv[1]?.endsWith('cli.js') || process.argv[1]?.endsWith('pisound.mjs');
if (isMain) {
  runCli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
