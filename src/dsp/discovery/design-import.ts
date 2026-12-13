/**
 * Audio Architect `.device` design import (pure, no I/O).
 *
 * Reads the XML of a BLU-100 design export and returns every object of the Audio virtual device
 * (ClassID 8) with its parameters (StateVariable), dock names and enum value strings.
 * The XML is scanned with a small tag tokenizer, so no XML dependency is needed.
 * Logic and Linking virtual devices are not imported; only their object counts are kept.
 */

export interface DesignParam {
  id: number;
  name: string;
  classId: number;
  group: string;
  min: number | null;
  max: number | null;
  /** The design value (`<Value>`, falling back to DefaultValue). */
  designValue: number | null;
  /** Enum labels for switch-type parameters (class 113 and similar). */
  valueStrings?: string[];
}

export interface DesignObject {
  address: number;
  name: string;
  classId: number;
  inputs: string[];
  outputs: string[];
  params: DesignParam[];
}

export interface DesignImport {
  nodeName: string;
  objects: DesignObject[];
  skipped: { logicObjects: number; linkingObjects: number };
}

const AUDIO_VIRTUAL_DEVICE = 8;
const LOGIC_VIRTUAL_DEVICE = 7;
const LINKING_VIRTUAL_DEVICE = 6;

// Matches an opening, closing or self-closing tag. Attributes are double-quoted in these files.
const TAG_RE = /<(\/?)([A-Za-z_][\w.-]*)((?:\s+[^\s=>/]+\s*=\s*"[^"]*")*)\s*(\/?)>/g;
const ATTR_RE = /([^\s=]+)\s*=\s*"([^"]*)"/g;

export function decodeXmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(ATTR_RE)) out[m[1] ?? ''] = decodeXmlEntities(m[2] ?? '');
  return out;
}

function toNumberOrNull(v: string | undefined): number | null {
  if (v === undefined || v.trim() === '') return null;
  const n = Number(v.trim());
  return Number.isFinite(n) ? n : null;
}

function requireInt(v: string | undefined, what: string): number {
  const n = toNumberOrNull(v);
  if (n === null || !Number.isInteger(n)) throw new Error(`design import: ${what} is not an integer: ${v}`);
  return n;
}

/** One open <Object> element on the stack. */
interface Frame {
  virtual: 'audio' | 'logic' | 'linking' | null;
  /** Set for objects inside the Audio virtual device. */
  obj: DesignObject | null;
  /** Dock section of the current object, while inside <Inputs> or <Outputs>. */
  section: 'inputs' | 'outputs' | null;
}

/** The parameter a <StateVariable> is currently filled in. */
interface OpenParam {
  owner: DesignObject;
  param: DesignParam;
}

type TextTarget =
  | { kind: 'dockName'; owner: DesignObject; section: 'inputs' | 'outputs' }
  | { kind: 'min' | 'max' | 'value'; open: OpenParam }
  | { kind: 'valueString'; open: OpenParam };

/**
 * Parses an Audio Architect `.device` XML document.
 * Throws when there is no Node element or an address / id is not an integer.
 */
export function importDesignXml(xml: string): DesignImport {
  const nodeMatch = /<Node\s+Name="([^"]*)"/.exec(xml);
  if (!nodeMatch) throw new Error('design import: no Node element found');
  const result: DesignImport = {
    nodeName: decodeXmlEntities(nodeMatch[1] ?? ''),
    objects: [],
    skipped: { logicObjects: 0, linkingObjects: 0 },
  };

  const frames: Frame[] = [];
  let openParam: OpenParam | null = null;
  let target: TextTarget | null = null;
  let buf = '';

  /** Assigns the text collected since the last tag to the pending target. */
  const flushText = (): void => {
    if (!target) {
      buf = '';
      return;
    }
    const text = decodeXmlEntities(buf).trim();
    switch (target.kind) {
      case 'dockName':
        // Keep empty names as '' so the dock index stays aligned with `Channel n`.
        target.owner[target.section].push(text);
        break;
      case 'min':
        target.open.param.min = toNumberOrNull(text);
        break;
      case 'max':
        target.open.param.max = toNumberOrNull(text);
        break;
      case 'value':
        target.open.param.designValue = toNumberOrNull(text) ?? target.open.param.designValue;
        break;
      case 'valueString':
        (target.open.param.valueStrings ??= []).push(text);
        break;
    }
    target = null;
    buf = '';
  };

  const currentAudioObject = (): DesignObject | null => {
    for (let i = frames.length - 1; i >= 0; i--) {
      const obj = frames[i]?.obj;
      if (obj) return obj;
    }
    return null;
  };

  let last = 0;
  const re = new RegExp(TAG_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    buf += xml.slice(last, m.index);
    last = re.lastIndex;
    flushText();

    const closing = m[1] === '/';
    const name = m[2];
    const selfClosing = m[4] === '/';
    const attrs = closing ? {} : parseAttrs(m[3] ?? '');

    if (closing) {
      if (name === 'Object') {
        frames.pop();
      } else if (name === 'StateVariable') {
        openParam = null;
      } else if (name === 'Inputs' || name === 'Outputs') {
        const top = frames[frames.length - 1];
        if (top) top.section = null;
      }
      continue;
    }

    switch (name) {
      case 'Object': {
        const classId = requireInt(attrs.ClassID, 'Object ClassID');
        const parent = frames[frames.length - 1];
        const insideAudio = frames.some((f) => f.virtual === 'audio');
        const frame: Frame = { virtual: null, obj: null, section: null };
        if (!parent) {
          // Top level: a virtual device.
          if (classId === AUDIO_VIRTUAL_DEVICE) frame.virtual = 'audio';
          else if (classId === LOGIC_VIRTUAL_DEVICE) frame.virtual = 'logic';
          else if (classId === LINKING_VIRTUAL_DEVICE) frame.virtual = 'linking';
        } else if (insideAudio) {
          const obj: DesignObject = {
            address: requireInt(attrs.Address, `object ${attrs.Name ?? '?'} Address`),
            name: attrs.Name ?? '',
            classId,
            inputs: [],
            outputs: [],
            params: [],
          };
          frame.obj = obj;
          result.objects.push(obj);
        } else {
          // Objects inside Logic or Linking: counted, not imported.
          const owner = frames.find((f) => f.virtual)?.virtual;
          if (owner === 'logic') result.skipped.logicObjects++;
          else if (owner === 'linking') result.skipped.linkingObjects++;
        }
        if (!selfClosing) frames.push(frame);
        break;
      }
      case 'StateVariable': {
        const owner = currentAudioObject();
        if (!owner) break;
        const param: DesignParam = {
          id: requireInt(attrs.ID, `parameter ${attrs.Name ?? '?'} ID`),
          name: attrs.Name ?? '',
          classId: requireInt(attrs.ClassID, 'parameter ClassID'),
          group: attrs.Group ?? '',
          min: null,
          max: null,
          designValue: toNumberOrNull(attrs.DefaultValue),
        };
        owner.params.push(param);
        if (!selfClosing) openParam = { owner, param };
        break;
      }
      case 'Inputs':
      case 'Outputs': {
        const top = frames[frames.length - 1];
        if (top?.obj && !selfClosing) top.section = name === 'Inputs' ? 'inputs' : 'outputs';
        break;
      }
      case 'Name': {
        const top = frames[frames.length - 1];
        if (top?.obj && top.section) {
          if (selfClosing) top.obj[top.section].push(''); // <Name/> is an empty dock name
          else target = { kind: 'dockName', owner: top.obj, section: top.section };
        }
        break;
      }
      case 'Min':
      case 'Max':
      case 'Value': {
        if (openParam && !selfClosing) {
          const kind = name === 'Min' ? 'min' : name === 'Max' ? 'max' : 'value';
          target = { kind, open: openParam };
        }
        break;
      }
      case 'ValueString': {
        if (openParam && !selfClosing) target = { kind: 'valueString', open: openParam };
        break;
      }
      default:
        break;
    }
  }
  buf += xml.slice(last);
  flushText();
  return result;
}
