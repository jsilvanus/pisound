/**
 * Label layer and effective catalog (pure merge, plus JSON file I/O for the label file).
 *
 * The label layer is written by the admin in the venue's private repo and pointed to by
 * `PISOUND_DSP_LABELS_PATH`. It gives points a readable label, a zone, extra aliases and an
 * editable flag. Objects can carry a zone for all their points.
 *
 * Precedence for each point:
 *   - label:    point label > generated default (object name, group, parameter name)
 *   - zone:     point zone > object zone > base zone (built-in points keep their zone) > `pa`
 *   - editable: point editable > base editable (built-in points: writable) > false
 * An unlabelled point is therefore zone `pa` and not editable: the strictest setting.
 *
 * Object labels are kept as `objectLabel`. They are not used as point labels, so one object
 * label never renames every parameter of that object.
 */

import { readFile } from 'node:fs/promises';
import type { DspZone } from '../points.js';
import { DSP_ZONES } from '../points.js';
import type { GeneratedCatalog, GeneratedPoint } from './catalog.js';
import type { DiscoveryKind } from './classes.js';

export const LABEL_LAYER_SCHEMA = 1;

const RAW_KEY_RE = /^o(\d+)\.p(\d+)$/;
const OBJECT_KEY_RE = /^\d+$/;
const MAX_OBJECT_ADDRESS = 0xffffff;

export interface PointLabel {
  label?: string;
  zone?: DspZone;
  aliases?: string[];
  editable?: boolean;
}

export interface ObjectLabel {
  label?: string;
  zone?: DspZone;
}

/** Parsed and validated label layer. Keys are raw keys (`o260.p300`) and object addresses (`260`). */
export interface LabelLayer {
  points: Record<string, PointLabel>;
  objects: Record<string, ObjectLabel>;
}

export class LabelLayerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LabelLayerError';
  }
}

/** A catalog point before labels are applied. Built-in points set `baseZone` and `baseEditable`. */
export interface BasePoint {
  key: string;
  /** Readable id from the generated catalog, or the hand id of a built-in point. */
  slug: string;
  objectAddress: number;
  objectName: string;
  paramId: number;
  group: string;
  /** Dock-derived channel name (Channel n groups only). Used by catalog search. */
  channelName?: string;
  name: string;
  /** Label used when no label layer entry is given. */
  defaultLabel: string;
  kind: DiscoveryKind;
  unit: string | null;
  min: number | null;
  max: number | null;
  designValue: number | null;
  valueStrings?: string[];
  subscribable: boolean;
  verified: boolean;
  baseZone?: DspZone;
  baseEditable?: boolean;
}

export interface EffectivePoint {
  /** Primary id: the slug (generated) or the hand id (built-in). */
  id: string;
  key: string;
  slug: string;
  aliases: string[];
  label: string;
  objectAddress: number;
  objectName: string;
  objectLabel: string | null;
  paramId: number;
  group: string;
  /** Dock-derived channel name (Channel n groups only). */
  channelName?: string;
  name: string;
  kind: DiscoveryKind;
  unit: string | null;
  min: number | null;
  max: number | null;
  designValue: number | null;
  valueStrings?: string[];
  subscribable: boolean;
  verified: boolean;
  zone: DspZone;
  zoneSource: 'point' | 'object' | 'base' | 'default';
  editable: boolean;
}

export interface EffectiveCatalog {
  source: 'generated' | 'builtin';
  points: readonly EffectivePoint[];
  /** Label entries that matched no point or object, and other non-fatal notes. */
  warnings: readonly string[];
  /** Finds a point by id, raw key, slug or alias. Exact match only. */
  find(idOrRawKeyOrSlugOrAlias: string): EffectivePoint | undefined;
  /** All points in catalog order. */
  list(): EffectivePoint[];
  /** SHA-256 of the design file the generated catalog was imported from. Absent for the built-in catalog. */
  catalogSha256?: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Validates a parsed label layer JSON value. Collects every problem and throws one LabelLayerError
 * that lists them all, so an admin can fix the file in one pass.
 */
export function parseLabelLayer(value: unknown): LabelLayer {
  const issues: string[] = [];
  if (!isPlainObject(value)) throw new LabelLayerError('labels: top level must be a JSON object');

  for (const k of Object.keys(value)) {
    if (k !== 'points' && k !== 'objects' && k !== 'schemaVersion') issues.push(`unknown top-level key "${k}"`);
  }
  if (value.schemaVersion !== undefined && value.schemaVersion !== LABEL_LAYER_SCHEMA) {
    issues.push(`schemaVersion must be ${LABEL_LAYER_SCHEMA}`);
  }

  const out: LabelLayer = { points: {}, objects: {} };

  if (value.points !== undefined) {
    if (!isPlainObject(value.points)) {
      issues.push('points must be an object keyed by raw key');
    } else {
      for (const [key, raw] of Object.entries(value.points)) {
        const at = `points.${key}`;
        if (!RAW_KEY_RE.test(key)) {
          issues.push(`${at}: key must look like o<objectAddress>.p<paramId>`);
          continue;
        }
        if (!isPlainObject(raw)) {
          issues.push(`${at}: must be an object`);
          continue;
        }
        const entry: PointLabel = {};
        for (const k of Object.keys(raw)) {
          if (!['label', 'zone', 'aliases', 'editable'].includes(k)) issues.push(`${at}: unknown key "${k}"`);
        }
        if (raw.label !== undefined) {
          if (typeof raw.label !== 'string' || raw.label.trim() === '') issues.push(`${at}.label must be a non-empty string`);
          else entry.label = raw.label.trim();
        }
        if (raw.zone !== undefined) {
          if (!isZone(raw.zone)) issues.push(`${at}.zone "${String(raw.zone)}" is not one of ${DSP_ZONES.join(', ')}`);
          else entry.zone = raw.zone;
        }
        if (raw.aliases !== undefined) {
          if (!Array.isArray(raw.aliases)) {
            issues.push(`${at}.aliases must be an array`);
          } else {
            const seen = new Set<string>();
            const aliases: string[] = [];
            raw.aliases.forEach((a: unknown, i: number) => {
              if (typeof a !== 'string' || a.trim() === '' || a !== a.trim()) {
                issues.push(`${at}.aliases[${i}] must be a non-empty string without surrounding spaces`);
              } else if (seen.has(a)) {
                issues.push(`${at}.aliases[${i}] "${a}" is listed twice`);
              } else {
                seen.add(a);
                aliases.push(a);
              }
            });
            entry.aliases = aliases;
          }
        }
        if (raw.editable !== undefined) {
          if (typeof raw.editable !== 'boolean') issues.push(`${at}.editable must be true or false`);
          else entry.editable = raw.editable;
        }
        out.points[key] = entry;
      }
    }
  }

  if (value.objects !== undefined) {
    if (!isPlainObject(value.objects)) {
      issues.push('objects must be an object keyed by object address');
    } else {
      for (const [key, raw] of Object.entries(value.objects)) {
        const at = `objects.${key}`;
        const address = Number(key);
        if (!OBJECT_KEY_RE.test(key) || !Number.isInteger(address) || address > MAX_OBJECT_ADDRESS) {
          issues.push(`${at}: key must be a decimal object address (0-${MAX_OBJECT_ADDRESS})`);
          continue;
        }
        if (!isPlainObject(raw)) {
          issues.push(`${at}: must be an object`);
          continue;
        }
        const entry: ObjectLabel = {};
        for (const k of Object.keys(raw)) {
          if (!['label', 'zone'].includes(k)) issues.push(`${at}: unknown key "${k}"`);
        }
        if (raw.label !== undefined) {
          if (typeof raw.label !== 'string' || raw.label.trim() === '') issues.push(`${at}.label must be a non-empty string`);
          else entry.label = raw.label.trim();
        }
        if (raw.zone !== undefined) {
          if (!isZone(raw.zone)) issues.push(`${at}.zone "${String(raw.zone)}" is not one of ${DSP_ZONES.join(', ')}`);
          else entry.zone = raw.zone;
        }
        out.objects[key] = entry;
      }
    }
  }

  if (issues.length > 0) throw new LabelLayerError(`invalid label layer: ${issues.join('; ')}`);
  return out;
}

function isZone(v: unknown): v is DspZone {
  return typeof v === 'string' && (DSP_ZONES as readonly string[]).includes(v);
}

/** Reads and validates a label layer JSON file. Throws on a missing file, bad JSON or bad content. */
export async function loadLabelLayer(path: string): Promise<LabelLayer> {
  const text = await readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new LabelLayerError(`labels: ${path} is not valid JSON: ${(err as Error).message}`);
  }
  try {
    return parseLabelLayer(parsed);
  } catch (err) {
    throw new LabelLayerError(`${(err as Error).message} (${path})`);
  }
}

function defaultLabelFor(p: GeneratedPoint): string {
  const group = p.channelName ?? p.group;
  return [p.objectName, group, p.name].filter((s) => s.trim() !== '').join(' ');
}

/** Converts a generated catalog into base points (no labels applied). */
export function basePointsFromGenerated(catalog: GeneratedCatalog): BasePoint[] {
  const objectName = new Map(catalog.objects.map((o) => [o.address, o.name]));
  return catalog.points.map((p) => {
    const base: BasePoint = {
      key: p.key,
      slug: p.slug,
      objectAddress: p.objectAddress,
      objectName: objectName.get(p.objectAddress) ?? p.objectName,
      paramId: p.paramId,
      group: p.group,
      name: p.name,
      defaultLabel: defaultLabelFor(p),
      ...(p.channelName !== undefined ? { channelName: p.channelName } : {}),
      kind: p.kind,
      unit: p.unit,
      min: p.min,
      max: p.max,
      designValue: p.designValue,
      subscribable: p.subscribable,
      verified: p.verified,
    };
    if (p.valueStrings !== undefined) base.valueStrings = [...p.valueStrings];
    return base;
  });
}

/**
 * Merges base points with the label layer. Throws when two points claim the same alias or when an
 * alias equals another point's id, slug or key (lookups would be ambiguous).
 */
export function buildEffectiveCatalog(
  source: 'generated' | 'builtin',
  base: readonly BasePoint[],
  labels: LabelLayer | null,
  extraWarnings: readonly string[] = [],
): EffectiveCatalog {
  const warnings: string[] = [...extraWarnings];
  const layer: LabelLayer = labels ?? { points: {}, objects: {} };

  const keys = new Set(base.map((b) => b.key));
  for (const key of Object.keys(layer.points)) {
    if (!keys.has(key)) warnings.push(`label for ${key} matches no point in the catalog`);
  }
  const objectAddresses = new Set(base.map((b) => b.objectAddress));
  for (const addr of Object.keys(layer.objects)) {
    if (!objectAddresses.has(Number(addr))) warnings.push(`label for object ${addr} matches no object in the catalog`);
  }

  const points: EffectivePoint[] = base.map((b) => {
    const pl = layer.points[b.key] ?? {};
    const ol = layer.objects[String(b.objectAddress)] ?? {};
    let zone: DspZone = 'pa';
    let zoneSource: EffectivePoint['zoneSource'] = 'default';
    if (pl.zone !== undefined) {
      zone = pl.zone;
      zoneSource = 'point';
    } else if (ol.zone !== undefined) {
      zone = ol.zone;
      zoneSource = 'object';
    } else if (b.baseZone !== undefined) {
      zone = b.baseZone;
      zoneSource = 'base';
    }
    return {
      id: b.slug,
      key: b.key,
      slug: b.slug,
      aliases: [...(pl.aliases ?? [])],
      label: pl.label ?? b.defaultLabel,
      objectAddress: b.objectAddress,
      objectName: b.objectName,
      objectLabel: ol.label ?? null,
      paramId: b.paramId,
      group: b.group,
      ...(b.channelName !== undefined ? { channelName: b.channelName } : {}),
      name: b.name,
      kind: b.kind,
      unit: b.unit,
      min: b.min,
      max: b.max,
      designValue: b.designValue,
      ...(b.valueStrings !== undefined ? { valueStrings: [...b.valueStrings] } : {}),
      subscribable: b.subscribable,
      verified: b.verified,
      zone,
      zoneSource,
      editable: pl.editable ?? b.baseEditable ?? false,
    };
  });

  // Index: id, key, slug and alias all resolve to one point. Collisions between different points fail.
  const index = new Map<string, EffectivePoint>();
  const claim = (name: string, p: EffectivePoint, what: string): void => {
    const owner = index.get(name);
    if (owner && owner !== p) {
      throw new Error(`effective catalog: ${what} "${name}" is claimed by ${owner.key} and ${p.key}`);
    }
    index.set(name, p);
  };
  for (const p of points) {
    claim(p.key, p, 'raw key');
    claim(p.slug, p, 'slug');
  }
  for (const p of points) {
    for (const alias of p.aliases) claim(alias, p, 'alias');
  }

  const list = (): EffectivePoint[] => [...points];
  return {
    source,
    points,
    warnings,
    find: (name: string) => index.get(name),
    list,
  };
}

/** Builds the effective catalog from a generated catalog and an optional label layer. */
export function buildGeneratedEffectiveCatalog(
  catalog: GeneratedCatalog,
  labels: LabelLayer | null,
  extraWarnings: readonly string[] = [],
): EffectiveCatalog {
  return {
    ...buildEffectiveCatalog('generated', basePointsFromGenerated(catalog), labels, extraWarnings),
    catalogSha256: catalog.source.sha256,
  };
}
