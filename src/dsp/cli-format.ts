/**
 * Terminal views for the `pisound dsp` read commands (B10): the catalog tree, the read and dump
 * tables, and the live table that `pisound dsp watch` redraws from the SSE stream.
 *
 * Pure: no I/O. The CLI does the requests and the terminal writes. Shapes are the HTTP API's
 * (catalog-view.ts, values.ts), so the CLI and the API cannot drift apart.
 */

import type { CatalogPointView, CatalogTreeView } from './discovery/catalog-view.js';
import type { DspSnapshotItem } from './values.js';

export const ANSI = {
  home: '\x1b[H',
  clearDown: '\x1b[J',
  clearAll: '\x1b[2J',
  hideCursor: '\x1b[?25l',
  showCursor: '\x1b[?25h',
  eraseLine: '\x1b[K',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  yellow: '\x1b[33m',
  reset: '\x1b[0m',
} as const;

/** A live value as the API and the SSE stream send it. */
export type ValueItem = DspSnapshotItem;

/** Every point of a catalog tree, in tree order (objects, then groups). */
export function flattenTree(tree: CatalogTreeView): CatalogPointView[] {
  return tree.objects.flatMap((o) => o.groups.flatMap((g) => g.points));
}

/** Value with its unit, for display. Booleans show as true and false; no value shows as a dash. */
export function formatValueText(value: number | boolean | string | null | undefined, unit: string | null): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'number') {
    const shown = value.toFixed(2);
    return unit ? `${shown} ${unit}` : shown;
  }
  return String(value);
}

const pad = (text: string, width: number): string => (text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width));

/** Point flags as words: which of visible, subscribed and editable apply. */
export function pointFlags(p: Pick<CatalogPointView, 'visible' | 'subscribe' | 'editable'>): string {
  const flags = [p.visible ? 'visible' : '', p.subscribe ? 'subscribed' : '', p.editable ? 'editable' : ''].filter((f) => f !== '');
  return flags.length > 0 ? flags.join(' ') : '-';
}

/** `pisound dsp catalog [search]`: the tree, objects and groups as headers, one line per point. */
export function formatCatalog(tree: CatalogTreeView): string[] {
  const lines: string[] = [];
  lines.push(`${ANSI.bold}=== DSP CATALOG (${tree.count} points, ${tree.source}) ===${ANSI.reset}`);
  if (tree.query.q) lines.push(`search: ${tree.query.q}`);
  if (tree.count === 0) lines.push('  no points match');
  for (const obj of tree.objects) {
    lines.push('');
    lines.push(`${ANSI.bold}${obj.label}${ANSI.reset} ${ANSI.dim}(object ${obj.address})${ANSI.reset}`);
    for (const group of obj.groups) {
      const head = group.name === '' ? '(no group)' : group.name;
      const channel = group.channelName && group.channelName !== group.name ? ` - ${group.channelName}` : '';
      lines.push(`  ${head}${channel}`);
      for (const p of group.points) {
        lines.push(
          `    ${pad(p.key, 14)} ${pad(p.label, 44)} ${pad(p.kind, 10)} ${pad(p.unit ?? '', 5)} ${pad(p.zone, 8)} ${pointFlags(p)}`,
        );
      }
    }
  }
  if (tree.warnings.length > 0) {
    lines.push('');
    for (const w of tree.warnings) lines.push(`${ANSI.yellow}${w}${ANSI.reset}`);
  }
  return lines;
}

const TABLE_HEAD = `${pad('key', 14)} ${pad('label', 44)} ${pad('value', 16)} stale`;

function valueLine(p: CatalogPointView, item: ValueItem | undefined): string {
  const value = formatValueText(item?.value ?? null, p.unit);
  const stale = item?.stale ? 'stale' : '';
  return `${pad(p.key, 14)} ${pad(p.label, 44)} ${pad(value, 16)} ${stale}`.trimEnd();
}

/** Table for `pisound dsp read`: the given points with their current values. */
export function formatReadTable(points: readonly CatalogPointView[], values: ReadonlyMap<string, ValueItem>): string[] {
  return [TABLE_HEAD, ...points.map((p) => valueLine(p, values.get(p.key)))];
}

/** Table for `pisound dsp dump`: every point of the catalog, unread ones shown with a dash. */
export function formatDumpTable(points: readonly CatalogPointView[], values: ReadonlyMap<string, ValueItem>): string[] {
  const lines = [TABLE_HEAD];
  let object = -1;
  for (const p of points) {
    if (p.objectAddress !== object) {
      object = p.objectAddress;
      lines.push(`${ANSI.bold}${p.objectLabel ?? p.objectName} (object ${p.objectAddress})${ANSI.reset}`);
    }
    lines.push(valueLine(p, values.get(p.key)));
  }
  return lines;
}

/** One SSE message: its event name and its data text. */
export interface SseMessage {
  event: string;
  data: string;
}

/**
 * Incremental parser for a text/event-stream body. Feed it chunks as they arrive; it returns the
 * complete messages so far and keeps the rest for the next chunk.
 */
export class SseParser {
  private buffer = '';

  feed(chunk: string): SseMessage[] {
    this.buffer += chunk.replace(/\r\n/g, '\n');
    const messages: SseMessage[] = [];
    let end = this.buffer.indexOf('\n\n');
    while (end !== -1) {
      const block = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 2);
      const message = parseBlock(block);
      if (message) messages.push(message);
      end = this.buffer.indexOf('\n\n');
    }
    return messages;
  }
}

function parseBlock(block: string): SseMessage | undefined {
  let event = 'message';
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith(':') || line === '') continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  if (data.length === 0) return undefined;
  return { event, data: data.join('\n') };
}

/** Points the live table shows: the catalog points that match the filter, by key. */
export interface LiveTableOptions {
  /** Points of the filtered catalog, in catalog order. Live values for other keys are ignored. */
  points: readonly CatalogPointView[];
  /** Show meter points (kind meter). They are hidden otherwise. */
  meters: boolean;
}

/**
 * State of `pisound dsp watch`: the latest value per point, keeping the newer one when two sources
 * (the initial values read and the SSE stream) disagree. Renders the table as lines.
 */
export class LiveTable {
  private readonly byKey = new Map<string, CatalogPointView>();
  private readonly values = new Map<string, ValueItem>();
  private readonly order: CatalogPointView[];

  constructor(private readonly options: LiveTableOptions) {
    this.order = options.points.filter((p) => options.meters || p.kind !== 'meter');
    for (const p of options.points) this.byKey.set(p.key, p);
  }

  /** Stores a value if it is for a point of this table and not older than the one held. Returns true when stored. */
  apply(item: ValueItem): boolean {
    if (!this.byKey.has(item.key)) return false;
    const held = this.values.get(item.key);
    if (held && Date.parse(held.lastSeenAt) > Date.parse(item.lastSeenAt)) return false;
    this.values.set(item.key, item);
    return true;
  }

  /** Lines of the table. `header` is printed above it. */
  render(header: string): string[] {
    const lines = [header, TABLE_HEAD];
    for (const p of this.order) {
      const item = this.values.get(p.key);
      if (!item) continue;
      lines.push(valueLine(p, item));
    }
    if (this.values.size === 0) lines.push('  waiting for values');
    return lines;
  }
}
