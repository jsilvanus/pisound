# DSP auto-discovery: operations

How the DSP catalog is built, labelled, watched and checked. Written for the administrator and the operator. It describes behaviour only; no venue data, addresses or design files are in this repository.

Variable definitions and defaults: README.md section 6 (one table). Routes: CONTRACT.md section 5. Design rationale: `docs/plans/dsp-auto-discovery-plan-2026-12-13.md`.

## Where things live

| Item | Where | Committed here? |
|---|---|---|
| Audio Architect design export (`.device`) | venue's private repo | never |
| Generated catalog JSON (`pisound dsp import`) | path in `PISOUND_DSP_CATALOG_PATH` | never |
| Label layer JSON (labels, zones, aliases, editable) | venue's private repo, path in `PISOUND_DSP_LABELS_PATH` | never |
| Watch config (visible, subscribe, rate, editable) | path in `PISOUND_DSP_WATCH_PATH`, written by the service | never |
| Built-in hand catalog, 467 points | `src/dsp/points.ts`, table in `docs/dsp-points.md` (fallback only) | yes |

## Import workflow

1. In Audio Architect, export the design of the DSP as a `.device` file.
2. Store that file in the venue's private repo. Do not copy it into this repository or into a public issue or PR.
3. Import it on the machine that runs pisound:
   ```
   pisound dsp import <design.device> --out <catalog.json>
   ```
   Without `--out` the file goes to `PISOUND_DSP_CATALOG_PATH`. The write is atomic. The catalog records the SHA-256 of the design file, which the drift report uses.
4. Label layer. `scripts/export-hand-labels.ts` writes the 467 built-in hand points as a label layer: raw key, old id as alias (so `sakasti.gain` and the other old ids keep working), label, zone and the old `writable` flag as `editable`. Run it with an output path outside this repository:
   ```
   pnpm tsx scripts/export-hand-labels.ts --out <path-in-private-repo>/labels.json
   ```
   The script refuses an `--out` inside the working tree. Points that are not in the hand catalog (for example mixer channels found only in the design) need their labels added by hand in the private repo.
5. Set `PISOUND_DSP_DESIGN_PATH`, `PISOUND_DSP_CATALOG_PATH`, `PISOUND_DSP_LABELS_PATH` and, if used, `PISOUND_DSP_WATCH_PATH`.
6. Restart the service. The effective catalog is loaded once per process, so an import or a label edit has no effect until a restart.
7. Check with `pisound dsp drift` and `pisound dsp catalog <search>`.

Re-exporting the design after a change in Audio Architect is the same procedure. The drift report flags a catalog built from an older design file.

## Label rules

- Precedence per point: point label > object > default. Zone: point > object > base zone > `pa`. Editable: point > base > false.
- **Unlabelled = zone `pa`, not editable.** A point nobody has labelled gets the strictest confirmation (two steps with the restatement hash) and cannot be proposed through the generic point route.
- Aliases keep old ids working. Every API that takes a point id accepts the raw key (`o<object>.p<param>`), the slug or an alias.

## Watch config

Entries target a point, a whole object, or an object group (for example one channel of a mixer). Per field the most specific entry wins: point > group > object > default. Defaults: not visible, not subscribed, not editable, rate 100 ms (500 ms for meters).

- Operators may change `visible` and `subscribe`: `PUT /api/v1/dsp/watch`, `PATCH /api/v1/dsp/watch/:target`, or `pisound dsp watch-config set <pointId> --visible on --subscribe on`.
- Only an admin may change `editable` (and zones). The request needs the header `X-Pisound-Role: admin`, or `--role admin` in the CLI.
- **The `X-Pisound-Role` header is trusted only from pigateway.** pigateway sets it from its own auth and role check and never forwards a client's value. A client that sends the header directly to pisound is not an admin. Keep pisound on the LAN, as the other gates are.
- The subscription budget (`PISOUND_DSP_MAX_SUBS`, default 800) is checked on every save. Over budget: 409 `subscription_budget_exceeded`, nothing saved.
- Saves are atomic (temp file and rename).

## Subscriptions, stale values and meters

- The subscription manager sends only SUBSCRIBE and UNSUBSCRIBE packets (0x89, 0x8A, 0x8E, 0x8F). Tests assert this on the mock socket. Nothing else is sent from discovery code.
- A non-meter point silent for `PISOUND_DSP_STALE_MS` (default 30 s) is resubscribed and marked `stale` in every value view. After a reconnect everything wanted is subscribed again.
- Meters are subscribed only while a meter lease is live. `POST /api/v1/dsp/meters/lease` creates a lease (one meter watcher), `POST` with its `leaseId` renews it, and `DELETE /api/v1/dsp/meters/lease/:leaseId` releases it. An open `/api/v1/events` stream takes no lease, so a browser tab or picontrol left connected no longer keeps the meters on. A lease that is not renewed within its ttl (default `PISOUND_DSP_METER_LEASE_MS` 30 s, clamped to 5..120 s) expires and releases its meters, so they go off within the ttl even if the client has vanished. At most 8 live leases. `GET /api/v1/dsp/meters/lease` is read only. CLI: `pisound dsp meters` holds a lease until Ctrl-C, `pisound dsp meters status` shows the leases, and `pisound dsp watch --meters` holds one while it runs. `PISOUND_DSP_METERS=1` forces meters on regardless of leases.

## Sweep and drift

- `POST /api/v1/dsp/sweep` (CLI `pisound dsp sweep`, `pisound dsp read <id|object>`, `pisound dsp dump`) reads current values once. It subscribes a batch, takes the first value of each point, unsubscribes the batch, and moves on. Points that never answer are `unconfirmed`. Points the subscription manager already holds are read from the cache and not touched.
- One sweep at a time (409 `sweep_in_progress`). A selection above `PISOUND_DSP_SWEEP_MAX` (default 5000) is refused (400 `sweep_too_large`). `PISOUND_DSP_READ=0` refuses sweeps (409 `read_disabled`).
- `GET /api/v1/dsp/drift` (CLI `pisound dsp drift`) is read only. It lists unconfirmed points, confirmed points whose value differs from the design value (mutes and gains are flagged `notable`, for example a microphone left muted), and whether the catalog is older than the design file.

## Role header and the write gates

- Discovery adds no write path. Every change still goes through the DSP change gate: `PISOUND_DSP_WRITE` (hard, env, default `off`) and the runtime soft layer (`GET`/`PUT /api/v1/dsp/gate`). Nothing is sent until the confirmations are complete.
- `POST /api/v1/dsp/points/:id` is the generic proposal for any point that is labelled editable, verified and of an editable kind (gain, frequency, mute). Not editable: 403 `not_editable`. Out of range: 400 `out_of_range`.
- The AGC gate (`PISOUND_AGC_WRITE`) is separate and unchanged.

## Open items before the first live use

- **The Unsubscribe packet layout (0x8A, 0x8F) is not in `docs/protocol-london-di.md`.** It was built from the Subscribe layout and the unit tests check only the message type. Confirm it on the hardware, with a read-only test point and a SUBSCRIBE that is cancelled again, before the first live use of the subscription manager, the sweep or the drift report.
- Deploying to the Pi (placing the design and label files, running `pisound dsp import`, restarting the service) needs Juha's confirmation. It is done through the Pi thread, not from a development session.
- Unlabelled points stay zone `pa`. Do not label a point as editable or move it out of `pa` without the owner's review.
