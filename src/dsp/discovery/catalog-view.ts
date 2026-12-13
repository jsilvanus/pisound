/**
 * Read-only views over the effective catalog for the catalog HTTP API and the CLI (B10).
 *
 * Pure functions: they take the effective catalog, the watch resolution and the value cache, and
 * return plain data. Nothing here sends a packet or changes a cache. The raw key (`o<obj>.p<param>`)
 * is the stable id of every point; slug and alias are accepted on lookup only.
 */

import { codecFor, type DisplayValue } from './classes.js';
import type { EffectiveCatalog, EffectivePoint } from './labels.js';
import type { WatchPointSetting, WatchResolution } from './watch.js';
import { DspValueCache, type DspCacheEntry, type DspSnapshotItem } from '../values.js';
import type { DspZone } from '../points.js';

/** Decodes a raw value of a catalog point. Same rules as the built-in decoder, extended to generated kinds. */
export function decodeCatalogValue(point: EffectivePoint, raw: number | undefined): DisplayValue {
  if (raw === undefined) return null;
  const codec = codecFor(
    { classId: 0, kind: point.kind, unit: point.unit, verified: point.verified, subscribable: point.subscribable, editable: false },
    { min: point.min, max: point.max, ...(point.valueStrings ? { valueStrings: point.valueStrings } : {}) },
  );
  return codec.decode(raw).value;
}

/** One value item for a catalog point, or undefined when the point has no cached value. */
export function buildValueItem(point: EffectivePoint, entry: DspCacheEntry | undefined): DspSnapshotItem | undefined {
  if (!entry) return undefined;
  return {
    pointId: point.id,
    key: point.key,
    raw: entry.raw,
    percent: entry.percent,
    value: decodeCatalogValue(point, entry.raw),
    at: entry.at,
    lastSeenAt: entry.lastSeenAt,
    stale: entry.stale,
    source: entry.source,
  };
}

/** Every catalog point that has a cached value, in catalog order. */
export function buildValuesFromCatalog(
  catalog: EffectiveCatalog,
  cache: DspValueCache,
  at: string = new Date().toISOString(),
): { values: DspSnapshotItem[]; at: string } {
  const values: DspSnapshotItem[] = [];
  for (const point of catalog.list()) {
    const item = buildValueItem(point, cache.getAt(point.objectAddress, point.paramId));
    if (item) values.push(item);
  }
  return { values, at };
}

export interface CatalogPointView {
  /** Primary id: slug (generated catalog) or hand id (built-in). */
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
  channelName: string | null;
  name: string;
  kind: string;
  unit: string | null;
  min: number | null;
  max: number | null;
  designValue: number | null;
  valueStrings?: string[];
  zone: DspZone;
  /** Effective: label layer editable flag, writable kind and the watch `editable` setting. */
  editable: boolean;
  /** False for string parameters, which are never sent SUBSCRIBE. */
  subscribable: boolean;
  /** Watch: shown in operator views. */
  visible: boolean;
  /** Watch: kept live (effective: false for points that are not subscribable). */
  subscribe: boolean;
  rateMs: number;
}

/** Object name for display. The built-in catalog has no object names, so those objects show their address. */
export function objectNameOf(point: Pick<EffectivePoint, 'objectName' | 'objectAddress'>): string {
  return point.objectName.trim() !== '' ? point.objectName : `object ${point.objectAddress}`;
}

export function toPointView(point: EffectivePoint, setting: WatchPointSetting | undefined): CatalogPointView {
  return {
    id: point.id,
    key: point.key,
    slug: point.slug,
    aliases: [...point.aliases],
    label: point.label,
    objectAddress: point.objectAddress,
    objectName: objectNameOf(point),
    objectLabel: point.objectLabel,
    paramId: point.paramId,
    group: point.group,
    channelName: point.channelName ?? null,
    name: point.name,
    kind: point.kind,
    unit: point.unit,
    min: point.min,
    max: point.max,
    designValue: point.designValue,
    ...(point.valueStrings ? { valueStrings: [...point.valueStrings] } : {}),
    zone: point.zone,
    editable: setting?.editable ?? false,
    subscribable: point.subscribable,
    visible: setting?.visible ?? false,
    subscribe: setting?.subscribe ?? false,
    rateMs: setting?.rateMs ?? 0,
  };
}

export interface CatalogQuery {
  /** Search text: every whitespace-separated term must match some field (label, slug, name, channelName or alias). */
  q?: string | undefined;
  /** Only points the watch config shows (visible). */
  visibleOnly?: boolean | undefined;
  /** Only points of this object address. */
  objectAddress?: number | undefined;
}

export interface CatalogGroupView {
  name: string;
  channelName: string | null;
  points: CatalogPointView[];
}

export interface CatalogObjectView {
  address: number;
  name: string;
  label: string;
  groups: CatalogGroupView[];
}

export interface CatalogTreeView {
  source: 'generated' | 'builtin';
  catalogSha256: string | null;
  query: { q: string | null; visible: boolean; object: number | null };
  count: number;
  objects: CatalogObjectView[];
  warnings: string[];
}

/** True when every search term matches at least one of the point's searchable fields (case-insensitive). */
export function matchesSearch(point: EffectivePoint, q: string): boolean {
  const terms = q.toLowerCase().split(/\s+/).filter((t) => t.length > 0);
  if (terms.length === 0) return true;
  const fields = [point.label, point.slug, point.name, point.channelName ?? '', ...point.aliases].map((f) => f.toLowerCase());
  return terms.every((term) => fields.some((f) => f.includes(term)));
}

/** The catalog as a tree: objects, then groups, then points. Filters are applied before grouping. */
export function buildCatalogTree(
  catalog: EffectiveCatalog,
  resolution: WatchResolution,
  query: CatalogQuery = {},
): CatalogTreeView {
  const settings = new Map(resolution.points.map((s) => [s.key, s] as const));
  const q = query.q?.trim() ? query.q.trim() : null;
  const visibleOnly = query.visibleOnly === true;
  const objectAddress = query.objectAddress ?? null;

  const objects = new Map<number, CatalogObjectView>();
  let count = 0;
  for (const point of catalog.list()) {
    if (objectAddress !== null && point.objectAddress !== objectAddress) continue;
    const setting = settings.get(point.key);
    if (visibleOnly && !setting?.visible) continue;
    if (q !== null && !matchesSearch(point, q)) continue;

    let obj = objects.get(point.objectAddress);
    if (!obj) {
      obj = {
        address: point.objectAddress,
        name: objectNameOf(point),
        label: point.objectLabel ?? objectNameOf(point),
        groups: [],
      };
      objects.set(point.objectAddress, obj);
    }
    let group = obj.groups.find((g) => g.name === point.group);
    if (!group) {
      group = { name: point.group, channelName: point.channelName ?? null, points: [] };
      obj.groups.push(group);
    }
    group.points.push(toPointView(point, setting));
    count += 1;
  }

  return {
    source: catalog.source,
    catalogSha256: catalog.catalogSha256 ?? null,
    query: { q, visible: visibleOnly, object: objectAddress },
    count,
    objects: [...objects.values()],
    warnings: [...catalog.warnings, ...resolution.warnings],
  };
}

/** One point by raw key, slug or alias (exact match). Undefined when unknown. */
export function findCatalogPoint(
  catalog: EffectiveCatalog,
  resolution: WatchResolution,
  id: string,
): CatalogPointView | undefined {
  const point = catalog.find(id);
  if (!point) return undefined;
  const setting = resolution.points.find((s) => s.key === point.key);
  return toPointView(point, setting);
}
