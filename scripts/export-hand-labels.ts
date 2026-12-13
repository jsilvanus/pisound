/**
 * Writes the built-in hand catalog (src/dsp/points.ts, 467 points) as a label layer JSON, the
 * format read through PISOUND_DSP_LABELS_PATH (src/dsp/discovery/labels.ts).
 *
 * Every hand point becomes one entry keyed by its raw key `o<objectAddress>.p<paramId>`:
 *   label    = the hand label
 *   zone     = the hand zone
 *   aliases  = [the old hand id], so `sakasti.gain` and friends keep working
 *   editable = the hand `writable` flag
 *
 * Usage:
 *   pnpm tsx scripts/export-hand-labels.ts --out /path/outside/this/repo/labels.json
 *   pnpm tsx scripts/export-hand-labels.ts            (writes to stdout)
 *
 * The output belongs in the venue's PRIVATE repo, next to the design export, and is never
 * committed to this public repo. For that reason --out inside the working tree is refused.
 */

import { writeFileSync } from 'node:fs';
import { dirname, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DSP_POINTS, type DspPoint } from '../src/dsp/points.js';
import { LABEL_LAYER_SCHEMA, parseLabelLayer, type LabelLayer } from '../src/dsp/discovery/labels.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Raw key of a hand point: stable across renames. */
export function rawKeyOf(p: DspPoint): string {
  return `o${p.objectAddress}.p${p.paramId}`;
}

/** The label layer for every hand point. Pure: no I/O. Throws if the result would not validate. */
export function buildHandLabelLayer(points: readonly DspPoint[] = DSP_POINTS): LabelLayer & { schemaVersion: number } {
  const entries: LabelLayer['points'] = {};
  for (const p of points) {
    const key = rawKeyOf(p);
    if (entries[key] !== undefined) throw new Error(`duplicate raw key ${key} in the hand catalog`);
    entries[key] = {
      label: p.label,
      zone: p.zone,
      aliases: [p.id],
      editable: p.writable,
    };
  }
  const layer = { schemaVersion: LABEL_LAYER_SCHEMA, points: entries, objects: {} };
  // Round-trip through the real validator so the export can never drift from the loader.
  parseLabelLayer(layer);
  return layer;
}

/** True when `target` is inside the repository working tree. */
export function isInsideRepo(target: string, repoRoot: string = root): boolean {
  const rel = relative(repoRoot, resolve(target));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function parseArgs(argv: string[]): { out?: string } {
  const args: { out?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--out') {
      const v = argv[++i];
      if (!v) throw new Error('--out needs a path');
      args.out = v;
    } else if (a.startsWith('--out=')) {
      args.out = a.slice('--out='.length);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return args;
}

function main(argv: string[]): void {
  const { out } = parseArgs(argv);
  if (out !== undefined && isInsideRepo(out)) {
    throw new Error(`refusing to write ${out}: the label layer belongs in the venue's private repo, not in this repo`);
  }
  const text = `${JSON.stringify(buildHandLabelLayer(), null, 2)}\n`;
  if (out === undefined) {
    process.stdout.write(text);
  } else {
    writeFileSync(out, text, { encoding: 'utf8', mode: 0o600 });
    process.stderr.write(`wrote ${DSP_POINTS.length} hand labels to ${out}\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`export-hand-labels: ${(err as Error).message}\n`);
    process.exitCode = 1;
  }
}
