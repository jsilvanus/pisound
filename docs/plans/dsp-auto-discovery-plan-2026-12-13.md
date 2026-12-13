# pisound: DSP auto-discovery, full catalog and selective subscribe — plan (2026-12-13)

Requested by Juha. Goal in his words: pisound should **automatically discover and catalog
everything in the DSP it connects to**; then it is configuration for the administrator or the
operator to choose which values they actively **see**, **subscribe** to, and **edit**. pisound must
give a complete view of the DSP, so that a separate TCP client is never needed again.

This plan replaces the hand-written point catalog (`src/dsp/points.ts`, 467 points) with a
generated catalog plus a hand label layer, and adds a watch/subscribe configuration with HTTP,
CLI and picontrol hooks.

## Hard rules (apply to every bite)

1. **Cloud work only.** Bites are built and tested in the cloud against the simulator and fixture
   files. Nothing in this plan touches the Pi or the live DSP. Deploying is a separate step done
   later through the Pi thread, with Juha's confirmation (sound system rule).
2. **Every write stays behind the existing gates.** `PISOUND_DSP_WRITE=off|confirm` (hard, env) and
   the soft runtime gate; AGC gate unchanged. PA (Sali) changes keep double confirmation with the
   restatement hash. Discovery and subscribe code may only send SUBSCRIBE / UNSUBSCRIBE packets
   (0x89, 0x8A, 0x8E, 0x8F). A test in every bite that touches the socket asserts this.
3. **Least privilege by default.** A point nobody has labelled is: not editable, zone `pa`
   (strictest confirmation), not subscribed, not shown in the operator view.
4. **No venue details in this public repo.** The design file, the generated venue catalog and the
   venue label layer live in the venue's private repo or in the Pi env. pisound ships only the
   generic importer, class templates and a synthetic test fixture. No IPs, no real design file.
5. Node 24 ESM, TypeScript, pnpm, `node:test` via `tsx --test`. **No new runtime dependencies**
   (the importer uses a small in-tree XML scanner). Every endpoint goes into `docs/openapi.json`
   and gets a CLI command.

## Research: can London DI enumerate the DSP?

**No.** London Direct Inject (TCP 1023) only has SET, SUBSCRIBE, UNSUBSCRIBE, their percent
variants, SET STRING and preset recall, all addressed by a fully known
`node / virtual device / object / parameter` address. There is no "list objects", "list
parameters" or "get name" message (see `docs/protocol-london-di.md`). A SUBSCRIBE to an address
that does not exist simply gets no answer. Brute-force scanning is not practical: 2^24 object ids
times 2^16 parameter ids.

**HiQnet proper (TCP/UDP 3804)** is the protocol Audio Architect uses. It has discovery
(DiscoInfo/Hello), `GetVDList`, `GetAttributes`, `MultiParamGet` and `ParameterSubscribeAll`
(Wireshark dissects them: virtual device count, object count, attribute and parameter count).
Harman does not publish whether a third party gets object names and parameter metadata from a
BLU-100 this way, and the full spec is not public. It is a possible later source (spike S1 below),
not the foundation.

**The Audio Architect design file is complete.** The venue's `.device` file (XML, ~4.8 MB for the
BLU-100) lists for every processing object its `Name`, `Address` (= the 3-byte object id on the
wire) and `ClassID`, the names of its input and output docks (so mixer channel names, such as each
mic on the speech mixer, come for free), and for every parameter (`StateVariable`): `Name`, `ID`
(= the 2-byte param id), `ClassID` (value type), `Group` (for example "Channel 3"), `Min`, `Max`,
the design `Value`, and for enum types the list of `ValueString`s. The design checked on
2026-12-13 has about 130 objects and about 3,600 parameters, including all 448 router
parameters, all per-channel gains and mutes of both mixers, and the card meters.

**Decision:** discovery = **import the design file** (complete metadata) + **live confirmation by
read-only subscribe** (proves each point exists on the running DSP and gives its current value).
This is "automatic" in the sense that matters: when the DSP design changes, an admin re-exports
the design and pisound re-imports it; nothing is typed by hand. Drift between design and device
is detected and reported (bite B9).

## Architecture

```
design file (.device XML, private)          venue labels (YAML/JSON, private)
          │ B2 importer                               │ B5 overlay
          ▼                                           ▼
  generated catalog (JSON) ──── merge ────▶  effective catalog (points with ids, labels,
  objects, params, types, ranges,            zones, groups, editable flag)
  design values, dock names                           │
                                                      ▼
                              watch config (B6): per point/object/group:
                              visible · subscribe (rate) · editable
                                                      │
                ┌─────────────────────────────────────┼──────────────────────────────┐
                ▼                                     ▼                              ▼
     subscription manager (B7)              one-shot sweep reads (B8)          write gate (existing)
     budgeted, resubscribe,                 subscribe → first value →          editable points only;
     staleness watchdog                     unsubscribe; full snapshot         zone from labels, else pa
                ▼                                     ▼
            value cache (existing DspValueCache, keyed addr:param) → HTTP / SSE / CLI / picontrol
```

### Point identity

- **Raw key** (always stable, never renamed): `o<objectAddress>.p<paramId>`, for example `o260.p300`.
- **Slug** (readable, generated): `<object-name>.<group>.<param-name>` lowercased and dashed, for
  example `mic-mixer.ch4.gain`. A collision gets `~<paramId>` appended.
- **Alias** (from the label layer): any extra ids, used to keep the 467 existing ids working
  (`sakasti.gain`, `router.in3.out1.on`, ...).
- Every API that takes a point id accepts raw key, slug or alias.

### Value types (from the parameter `ClassID`)

The importer maps each parameter class to a `DspKind` and codec. Known from the design today:
gain classes (106, 107), mute (111), boolean (112), enum/switch with value strings (113),
frequency, boost/cut, width, delay, time-constant and meter classes, and name/signal-label strings
(918-920, never subscribed). Unknown classes import as kind `raw` (value shown raw, never
editable). Bite B3 builds the map with tests; anything not confirmed by a live read stays
`verified:false`, as today.

### Configuration files (all outside the repo, paths from env)

| Env | File | Who writes it |
|---|---|---|
| `PISOUND_DSP_DESIGN_PATH` | the `.device` XML | admin (export from Audio Architect) |
| `PISOUND_DSP_CATALOG_PATH` | generated catalog JSON | `pisound dsp import` |
| `PISOUND_DSP_LABELS_PATH` | label layer (labels, zones, aliases, groups, editable) | admin, in the venue repo |
| `PISOUND_DSP_WATCH_PATH` | watch config (visible / subscribe / rate / editable overrides) | admin + operator via API |

If no catalog is found, pisound falls back to the built-in hand catalog (today's behaviour), so a
missing file never breaks a service.

### Watch config rules

- Entries target a point, a whole object, or an object group (for example "all of Channel 3").
- `visible`: shown in operator views. `subscribe`: kept live, with `rateMs`. `editable`: may be
  proposed to the write gate.
- Operators may change `visible` and `subscribe`. Only admins may change `editable` and zones.
  In pigateway all watch-config writes are LAN-only, like the gate toggles.
- Subscription budget `PISOUND_DSP_MAX_SUBS` (default 800 parameters). Meters are only
  subscribed while someone watches them (reference-counted by SSE clients), at
  `PISOUND_DSP_METER_MS` (default 500 ms).
- "Complete view" without permanent load: any object can be read on demand with a one-shot
  sweep (B8), so the operator sees every value even when it is not subscribed.

## Gaps found 2026-12-13 that this plan closes

| Gap | Closed by |
|---|---|
| Catalog lacks per-mic gain/mute on the speech and wireless mixers (for example channel 4 gain 300 / mute 301) | B2/B4: the importer brings every mixer channel, named from the dock names |
| Value cache stale since 12-06 | B7: last-message timestamp per point, watchdog that resubscribes on silence, `stale` flag in every API answer, reconnect resubscribes everything |
| CLI has no live view | B10: `pisound dsp watch` |
| A live read needed a separate TCP client | B8 sweep read + B10 `pisound dsp read` / `dsp dump` |

## Bites (in order; each is one Haiku session, one PR, tests green, merge on green)

**B1 — Synthetic design fixture.** `tests/fixtures/design-sample.device`: a small hand-written
XML in the same shape as an Audio Architect `.device` file (one input card, one mixer of 4 channels
with named docks, one router 4x4, one gain block, one EQ with 2 bands, one meter object, an enum
parameter with `ValueString`s, a name parameter of class 918). Invented names only. Plus
`tests/fixtures/README.md` saying where real files live (private) and never to commit one.

**B2 — Design importer (pure).** `src/dsp/discovery/design-import.ts`: streaming tag scanner (no
XML dependency) that reads the virtual device "Audio" subtree and returns
`{ source: {file, sha256, importedAt}, objects: [{address, name, classId, inputs: string[],
outputs: string[], params: [{id, name, classId, group, min, max, designValue, valueStrings?}]}] }`.
Ignore base64 blobs, logic and linking virtual devices (record their counts only). Tests on the
B1 fixture: object and parameter counts, dock names, enum strings, XML entities decoded.

**B3 — Parameter class map + codec.** `src/dsp/discovery/classes.ts`: `classIdToKind(classId,
name)` and a codec per kind built on `src/dsp/values.ts` (gain, frequency, meter, delay, enum via
value strings, bool). Unknown → `raw`. Tests: every class id present in the fixture maps; codecs
round-trip; string classes are flagged `subscribable:false`.

**B4 — Catalog builder + CLI import.** `src/dsp/discovery/catalog.ts`: design import → catalog
JSON with raw keys, slugs (collision rule above), kind, unit, range, design value, group, object
name, dock-derived channel names (group "Channel n" → input dock n name). `pisound dsp import
<design.device> [--out path]` writes `PISOUND_DSP_CATALOG_PATH`. Tests: slugs stable across two
runs, collision rule, mixer channel 4 gets its dock name.

**B5 — Label layer + effective catalog.** `src/dsp/discovery/labels.ts`: load YAML-free JSON
(`{points: {<key>: {label, zone, aliases[], editable}}, objects: {<address>: {label, zone}}}`),
merge with the generated catalog into `EffectiveCatalog` with `find(idOrSlugOrAlias)`. Default
for unlabelled points: zone `pa`, editable false. `src/dsp/points.ts` gains
`loadEffectiveCatalog()` that falls back to the built-in hand catalog when no file is set.
Tests: precedence (point > object > default), alias lookup, fallback.

**B6 — Watch config store + API.** `src/dsp/discovery/watch.ts`: load/save
`PISOUND_DSP_WATCH_PATH` atomically (write temp + rename). Entries `{target: point|object|group,
visible?, subscribe?, rateMs?, editable?}`; resolve to a per-point effective setting. HTTP:
`GET /api/v1/dsp/watch`, `PUT /api/v1/dsp/watch` (validate, budget check → 409
`subscription_budget_exceeded`), `PATCH /api/v1/dsp/watch/:target`. `editable` changes require
`role=admin` header from pigateway (default deny). Tests: resolution order, budget, persistence.

**B7 — Subscription manager.** `src/dsp/discovery/subscriptions.ts` replaces
`subscribeDspPoints()`: diff desired vs active subscriptions on every watch change and send only
SUBSCRIBE/UNSUBSCRIBE; resubscribe all on reconnect; track `lastSeenAt` per point; watchdog
(`PISOUND_DSP_STALE_MS`, default 30 s for non-meters) resubscribes silent points and marks them
`stale` in the cache view; meter subscriptions reference-counted by watchers. Simulator: answer
SUBSCRIBE for any address present in a loaded fixture catalog. Tests: only 0x89/0x8A/0x8E/0x8F
are written (assert on the mock socket), diff correctness, resubscribe after reconnect, stale flag.

**B8 — One-shot sweep read.** `sweepRead(points, {batch=50, timeoutMs=1500})`: subscribe a batch,
take the first value for each point, unsubscribe, next batch. Points that never answer are marked
`unconfirmed`. HTTP: `POST /api/v1/dsp/sweep` with `{object?|group?|all?}` returns a job id;
`GET /api/v1/dsp/sweep/:id` gives progress and results; values land in the normal cache. Rate
limited to one sweep at a time. Tests with the simulator: answered vs unconfirmed, unsubscribe
always sent, only read packets.

**B9 — Drift report.** `GET /api/v1/dsp/drift`: compares the last sweep with the catalog: points
`unconfirmed` (design has them, DSP does not answer), values that differ from the design value
(useful to spot, for example, a mic left muted), catalog older than design file hash. Read only.
Tests with a fixture and a simulator seeded with differing values.

**B10 — Read API + CLI live view.** HTTP: `GET /api/v1/dsp/catalog` (tree: objects → groups →
points, with `?q=` search, `?visible=1`), `GET /api/v1/dsp/catalog/:id`, `GET /api/v1/dsp/values`
gains `stale`, `lastSeenAt`, `source: subscribe|sweep`. SSE `dsp_value` unchanged in shape plus the
raw key. CLI: `pisound dsp catalog [search]`, `pisound dsp read <id|object>` (sweep and print),
`pisound dsp dump [--json]` (sweep everything, print table), `pisound dsp watch [filter]` (SSE
live table, refreshes in place; `--meters` adds meters while running), `pisound dsp drift`.
Tests: route shapes, CLI output on a fake server.

**B11 — Write path uses the effective catalog.** The gate resolves points through
`EffectiveCatalog.find()`; refuse `not_editable` (403) for points not editable after labels +
watch; zone from the label layer, unlabelled = `pa` (double confirmation). Existing set endpoints
(`/dsp/sakasti`, `/dsp/router/...`, `/dsp/inputs/video`) keep working through aliases. Add
`POST /api/v1/dsp/points/:id` (generic propose for any editable point). Tests: unlabelled point is
`pa`, non-editable refused, aliases still accepted, nothing sent before final confirm.

**B12 — Migration of the 467 hand points.** Script `scripts/export-hand-labels.ts` writes the
current hand catalog as a label layer JSON (raw key → old id as alias, label, zone, editable =
today's `writable`). The output file goes to the venue's private repo, not here. Test: for the
built-in catalog, every old id resolves through the generated label file to the same object and
param. Mic channels in `src/channels.ts` get optional `pointKey` so they can point at catalog
points (behaviour unchanged when absent).

**B13 — pigateway proxy.** (repo `pigateway`) Proxy the new read routes; watch-config writes and
sweep start are LAN-only; `editable` changes need the admin role. OpenAPI + tests.

**B14 — picontrol DSP browser.** (repo `picontrol`) Audio tab gets a "DSP" page: searchable tree
(object → channel group → parameter), live value, stale badge, per-row toggles for visible and
subscribe (operator), editable (admin only), "Read now" button (sweep the object), meters shown
only while the page is open. Edits go through the existing propose/confirm dialogs.

**B15 — Docs + cleanup.** Regenerate `docs/dsp-points.md` from the effective catalog (built-in
fallback only in the public repo). Update `CONTRACT.md`, `docs/picontrol-integration.md`, README
env table. Mark `scripts/gen-dsp-points.ts` as the fallback generator.

### Optional spike (only after B10, and only with Juha's go, since it speaks a new protocol to the live DSP)

**S1 — HiQnet 3804 read-only probe.** A standalone script that sends `GetVDList` and
`GetAttributes` to the DSP and prints what comes back. If the BLU-100 returns object classes and
counts, a later bite can check the imported catalog against the device without a design export.
It never sends a set message.

## Size

Juha asked how big this is. Medium. pisound gets 12 bites (B1-B12, B15). pigateway and
picontrol get one each. Each bite is a small Haiku PR of roughly 150-400 lines including tests.
Nothing in the existing write gate changes in principle. It only learns to look points up in a
bigger catalog. Deployment to the Pi then needs the design file and the label file placed on the
Pi and one `pisound dsp import` run. That step is done by the Pi thread with Juha's confirmation.

## Out of scope

Logic virtual device objects (read-only listing only), presets editing, the Fohhn sub amp, the
SQ-5 console, auto-detecting zones from the wiring graph (possible later: walk the dock
connections from an object to the PA output cards and suggest `pa`).
