/**
 * Generated DSP catalog: design import -> catalog JSON (pure build) plus atomic JSON file I/O.
 *
 * Every parameter of the design becomes a point with a raw key `o<objectAddress>.p<paramId>`
 * (stable, never renamed) and a readable slug `<object-name>.<group>.<param-name>`.
 * Points are sorted by object address, then param id, so the output is stable between builds.
 *
 * Slug collisions: the first point in that order keeps the bare slug; each later one gets
 * `~<paramId>` appended, and `~<paramId>~o<address>` if that is still taken.
 *
 * Values min, max and designValue are raw DSP integers. Decode them with codecFor() in classes.ts.
 * Nothing here is venue-specific: names come from the design file given at import time.
 */

import { randomBytes } from 'node:crypto';
import { open, mkdir, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { DesignImport, DesignObject, DesignParam } from './design-import.js';
import { classify, type DiscoveryKind } from './classes.js';

export const GENERATED_CATALOG_SCHEMA = 1;

export interface CatalogSource {
  /** File name of the design export (no directory, so no local paths end up in the catalog). */
  file: string;
  /** Hex SHA-256 of the design file bytes. */
  sha256: string;
  /** ISO 8601 time of the import. */
  importedAt: string;
}

export interface GeneratedObject {
  address: number;
  name: string;
  classId: number;
  inputs: string[];
  outputs: string[];
}

export interface GeneratedPoint {
  /** Raw key `o<objectAddress>.p<paramId>`. Never changes. */
  key: string;
  /** Readable, unique slug. */
  slug: string;
  objectAddress: number;
  objectName: string;
  paramId: number;
  name: string;
  group: string;
  kind: DiscoveryKind;
  unit: string | null;
  /** Raw DSP integers from the design. */
  min: number | null;
  max: number | null;
  designValue: number | null;
  valueStrings?: string[];
  /** Only on `Channel n` groups: the nth input dock label of the object (or `Channel n`). */
  channelName?: string;
  /** False for string parameters, which are never sent SUBSCRIBE. */
  subscribable: boolean;
  /** True only when the raw scaling is confirmed (see classes.ts). */
  verified: boolean;
}

export interface GeneratedCatalog {
  schemaVersion: typeof GENERATED_CATALOG_SCHEMA;
  source: CatalogSource;
  objects: GeneratedObject[];
  points: GeneratedPoint[];
}

const DOCK_PREFIX_RE = /^\s*\[\d+\]\s*/;
const CHANNEL_GROUP_RE = /^Channel\s+(\d+)$/i;

/** Dock label without the Audio Architect `" [31] "` slot prefix. May be empty. */
export function dockLabel(raw: string): string {
  return raw.replace(DOCK_PREFIX_RE, '').trim();
}

/** Lowercase ASCII slug part: accents folded, runs of other characters become one dash. */
export function slugPart(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Channel name for a `Channel n` group: the nth input dock, else `Channel n`. */
function channelNameFor(obj: DesignObject, group: string): string | undefined {
  const m = CHANNEL_GROUP_RE.exec(group);
  if (!m) return undefined;
  const n = Number(m[1]);
  const fallback = `Channel ${n}`;
  const dock = obj.inputs[n - 1];
  if (dock === undefined) return fallback;
  return dockLabel(dock) || fallback;
}

function baseSlug(objectName: string, objectAddress: number, group: string, name: string, paramId: number): string {
  const parts = [slugPart(objectName) || `obj${objectAddress}`];
  const groupPart = slugPart(group);
  if (groupPart) parts.push(groupPart);
  parts.push(slugPart(name) || `p${paramId}`);
  return parts.join('.');
}

interface Draft {
  obj: DesignObject;
  param: DesignParam;
  objectAddress: number;
  paramId: number;
  base: string;
}

/**
 * Builds the generated catalog from a design import. Pure: the same input and source always give
 * the same output. Throws when one object holds the same param id twice (the raw key would collide).
 */
export function buildCatalog(design: DesignImport, source: CatalogSource): GeneratedCatalog {
  const objects: GeneratedObject[] = [...design.objects]
    .sort((a, b) => a.address - b.address)
    .map((o) => ({ address: o.address, name: o.name, classId: o.classId, inputs: [...o.inputs], outputs: [...o.outputs] }));

  const drafts: Draft[] = [];
  for (const obj of design.objects) {
    for (const param of obj.params) {
      drafts.push({
        obj,
        param,
        objectAddress: obj.address,
        paramId: param.id,
        base: baseSlug(obj.name, obj.address, param.group, param.name, param.id),
      });
    }
  }
  drafts.sort((a, b) => a.objectAddress - b.objectAddress || a.paramId - b.paramId);

  const keys = new Set<string>();
  for (const d of drafts) {
    const key = `o${d.objectAddress}.p${d.paramId}`;
    if (keys.has(key)) throw new Error(`design import: duplicate raw key ${key} (object ${d.obj.name})`);
    keys.add(key);
  }

  const taken = new Set<string>();
  const points: GeneratedPoint[] = drafts.map((d) => {
    let slug = d.base;
    if (taken.has(slug)) slug = `${d.base}~${d.paramId}`;
    if (taken.has(slug)) slug = `${d.base}~${d.paramId}~o${d.objectAddress}`;
    if (taken.has(slug)) throw new Error(`design import: slug collision cannot be resolved for ${d.base}`);
    taken.add(slug);

    const p = d.param;
    const cls = classify(p.classId, p.name, {
      min: p.min,
      max: p.max,
      hasValueStrings: p.valueStrings !== undefined,
    });
    const point: GeneratedPoint = {
      key: `o${d.objectAddress}.p${d.paramId}`,
      slug,
      objectAddress: d.objectAddress,
      objectName: d.obj.name,
      paramId: d.paramId,
      name: p.name,
      group: p.group,
      kind: cls.kind,
      unit: cls.unit,
      min: p.min,
      max: p.max,
      designValue: p.designValue,
      subscribable: cls.subscribable,
      verified: cls.verified,
    };
    if (p.valueStrings !== undefined) point.valueStrings = [...p.valueStrings];
    const channelName = channelNameFor(d.obj, p.group);
    if (channelName !== undefined) point.channelName = channelName;
    return point;
  });

  return {
    schemaVersion: GENERATED_CATALOG_SCHEMA,
    source: { ...source },
    objects,
    points,
  };
}

function assertCatalog(value: unknown, path: string): GeneratedCatalog {
  const c = value as Partial<GeneratedCatalog> | null;
  if (
    typeof c !== 'object' ||
    c === null ||
    c.schemaVersion !== GENERATED_CATALOG_SCHEMA ||
    typeof c.source !== 'object' ||
    c.source === null ||
    !Array.isArray(c.objects) ||
    !Array.isArray(c.points)
  ) {
    throw new Error(`catalog: ${path} is not a schema ${GENERATED_CATALOG_SCHEMA} generated catalog`);
  }
  return c as GeneratedCatalog;
}

/** Reads a generated catalog JSON file. Throws when the file is missing or not a catalog. */
export async function loadCatalog(path: string): Promise<GeneratedCatalog> {
  const text = await readFile(path, 'utf8');
  return assertCatalog(JSON.parse(text), path);
}

/** Writes the catalog atomically: temp file in the same directory, fsync, then rename. */
export async function saveCatalog(path: string, catalog: GeneratedCatalog): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fh = await open(tmp, 'w');
    try {
      await fh.writeFile(`${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}
