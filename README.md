# pisound

Sound and microphone controller service and CLI for **BSS Soundweb London (HiQnet)**, built for the Raspberry Pi production ecosystem at **Riihimäen Keskuskirkko**.

`pisound` bridges the church's **BSS Soundweb London BLU-100** audio DSP over TCP port 1023 (Harman London Direct Inject protocol) to provide clean REST/SSE APIs and a fast CLI for controlling:
- **Wireless Handheld Mics 1–4** ("Kapula 1–4")
- **Wireless Headset Mics 5–14** ("Madonna 1–10")
- **Sanctuary Wired Mics 1–12+** (Altar, Lectern, Pulpit, Organ, Choir, Floor boxes)
- **Audio Routing Presets** (Sanctuary automixer vs. SQ-5 live mixing console)

---

## 1. Role in the Pi Production Ecosystem

`pisound` is the dedicated audio subsystem companion to `pimatrix` (video routing), `pitube` (YouTube broadcasts), `pitally` (tally lights), `pivoice` (speech telemetry), and `pigateway`:

```
[ picontrol Browser UI ] / [ Mobile Tablets & Phones ]
                      |
                HTTP / SSE (:3000)
                      v
                [ pigateway ]
                      | Proxy (/api/v1/sound/*)
                      v
             +-----------------+
             |     pisound     |  (Port 3105)
             +-----------------+
                      |
           HiQnet London DI (TCP :1023)
                      v
         +-------------------------+
         |   BSS BLU-100 DSP       |
         +-------------------------+
          /           |           \
 [ BLU-BIBs ]    [ BLU-BOB2 ]    [ BLU-DAN ]
  (14 WL +        (Zone Power     (Dante AoIP to
   12 Wired)       Amplifiers)     SQ-5 & PC)
```

---

## 2. Channel Matrix

### Wireless Handhelds 1–4
- `kapula1`: Kapula 1 (Liturgi / Pappi)
- `kapula2`: Kapula 2 (Kanttori / Avustaja)
- `kapula3`: Kapula 3 (Lukija / Tekstinlukija)
- `kapula4`: Kapula 4 (Vierailija / Yleisö / Varakapula)

### Wireless Headsets 5–14 ("Madonna Mics")
- `madonna1`: Madonna 1 (Päämadonna / Saarnaaja)
- `madonna2`: Madonna 2 (Liturgi Headset)
- `madonna3`: Madonna 3 (Kanttori / Solisti)
- `madonna4`–`madonna10`: Madonna 4–10 (Avustajat, näytelmät, esiintyjät)

### Wired Microphones 1–12+
- `wired1` / `wired2`: Alttari R & Lukupulpetti (Mic Mixer ch 2 & 3, design names)
- `wired3`: Saarna (Mic Mixer ch 4)
- `wired4`: AlttariL (Mic Mixer ch 1)
- `wired5` / `wired6`: Alttari & Alttari II (Mic Mixer ch 5 & 6)
- `wired7` / `wired8`: Urut Positiivi & Pääurut
- `wired9`: Flyygeli / Piano
- `wired10`–`wired12`: Lattiarasiat 1–3 (Kuori AV09, AV10, Parvi)

---

## 3. Installation & Run

Requires **Node.js >= 22**.

```sh
pnpm install
pnpm run build
pnpm test
pnpm start                # Starts daemon on port 3105 (simulation mode by default)
```

For hardware production on the church LAN:
```sh
PISOUND_MODE=production PISOUND_SOUNDWEB_HOST=192.168.1.30 pnpm start
```

---

## 4. CLI Usage

Run with `node bin/pisound.mjs` or `pnpm run cli -- <command>`:

```sh
# View full status table of all handhelds, madonnas, and wired mics
pisound status

# Control individual microphones
pisound mic madonna1 on                  # Turn on (unmute) Madonna 1
pisound mic madonna1 off                 # Mute Madonna 1
pisound mic madonna1 toggle              # Toggle between on and muted
pisound mic madonna1 solo                # Solo Madonna 1 (mutes all other wireless mics!)
pisound mic madonna1 vol 85              # Set volume to 85%

# Fast wireless group controls
pisound wireless mute-all                # Mutes all 14 wireless mics instantly
pisound wireless all-on                  # Unmutes all 14 wireless mics

# Scene & Routing Presets
pisound preset normal                    # WL Normaali (Sanctuary automixer active)
pisound preset mixer                     # WL Mikseriin (Routes wireless mics to SQ-5 console)
pisound preset open                      # Audio Open (Startup state)
pisound preset mute                      # Audio Mute (Shutdown state)
```

---

## 5. REST & SSE API

See full contract in [`CONTRACT.md`](CONTRACT.md).
- `GET /health`: Health status.
- `GET /api/v1/status`: Full system snapshot.
- `GET /api/v1/mics`: List all mic states (with `?group=` or `?wireless=` filter).
- `POST /api/v1/mics/:id/state`: `{ "on": boolean }`
- `POST /api/v1/mics/:id/toggle`: Toggle mic on/off.
- `POST /api/v1/mics/:id/solo`: Solo mic.
- `POST /api/v1/mics/:id/volume`: `{ "volumePercent": 0..100 }`
- `POST /api/v1/groups/:group/mute-all`: Bulk mute (`handheld`, `madonna`, `wireless`, `all`).
- `POST /api/v1/presets/:preset`: Recall preset (`normal`, `mixer`, `open`, `mute`, or ID).
- `GET /api/v1/events`: Server-Sent Events stream for live status updates to browser UIs. The stream does not subscribe meter points.
- `POST /api/v1/dsp/meters/lease` `{ "ttlMs?" }` creates a meter lease (201 `{leaseId, expiresAt, ttlMs}`); `POST` with `{ "leaseId" }` renews it; `DELETE /api/v1/dsp/meters/lease/:leaseId` releases it; `GET /api/v1/dsp/meters/lease` shows the live count and soonest expiry. Meters are subscribed while a lease is live (CLI `pisound dsp meters`).
- `GET /api/v1/openapi.json`: OpenAPI 3.1 document for every route (`docs/openapi.json`).

---

## 6. DSP read/set (Sakasti, router, outputs, video inputs)

Read views come from the DSP value cache (subscriptions, no sends). Writes are **proposed**, then confirmed through the DSP change gate. Nothing reaches the DSP from a proposal route.

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `PISOUND_DSP_WRITE` | `off` | Hard layer of the write gate. `off` refuses every proposal (403 `dsp_write_disabled`). `confirm` allows the soft layer to open the gate. Any other value counts as `off`. |
| `PISOUND_DSP_READ` | `1` | `0` disables the read-only subscriptions (and sweeps, 409 `read_disabled`). |
| `PISOUND_DSP_METERS` | off | Legacy switch: `1` subscribes to the meter points all the time. Normally meters are subscribed only while a meter lease is live (see below). |
| `PISOUND_DSP_METER_MS` | `500` | Meter subscription rate in milliseconds. |
| `PISOUND_DSP_METER_LEASE_MS` | `30000` | Default meter lease time in milliseconds, clamped to 5000..120000. A lease not renewed within it expires and releases the meters (the sweep runs every second). Max 8 live leases (409 `too_many_leases`). |
| `PISOUND_DSP_DESIGN_PATH` | unset | The Audio Architect `.device` export (private, never committed). Used only to report catalog staleness in `GET /api/v1/dsp/drift` (SHA-256 against the catalog). |
| `PISOUND_DSP_CATALOG_PATH` | unset | Generated catalog JSON, written by `pisound dsp import`. Unset: the built-in hand catalog (`docs/dsp-points.md`) is the fallback. A missing file falls back with a warning; a broken file stops the load. |
| `PISOUND_DSP_LABELS_PATH` | unset | Label layer JSON (labels, zones, aliases, groups, editable), kept in the venue's private repo. Unset: nothing is labelled, so every point is zone `pa` and not editable. |
| `PISOUND_DSP_WATCH_PATH` | unset | Watch config file (visible, subscribe, rate and editable per point, object or group; see `/api/v1/dsp/watch`). Written atomically. Unset keeps the config in memory only. |
| `PISOUND_DSP_MAX_SUBS` | `800` | Subscription budget: points with an effective subscribe. A PUT or PATCH over it is refused with 409 `subscription_budget_exceeded`. |
| `PISOUND_DSP_STALE_MS` | `30000` | Silence limit for non-meter points. After it the watchdog resubscribes the point and marks it `stale`. Meters use max(2 s, 5 intervals). |
| `PISOUND_DSP_SWEEP_MAX` | `5000` | Most points one one-shot sweep (`POST /api/v1/dsp/sweep`, `pisound dsp sweep`) may cover. A larger selection is refused with 400 `sweep_too_large`. |

The discovery variables are operated step by step in `docs/dsp-discovery.md`. This table is the one place where they are defined. CONTRACT.md and docs/picontrol-integration.md refer back here.

Two layers gate every write (hard and soft; the effective mode is the stricter of the two):
- **Hard**: `PISOUND_DSP_WRITE` from the environment, fixed for the life of the process.
- **Soft**: runtime switch, `GET` and `PUT /api/v1/dsp/gate` with `{"mode": "off" | "confirm"}`. It starts `off` at every start-up. Setting `confirm` while hard is `off` is refused with 409 `hard_gate_off`. Turning soft on only allows proposals; each write still needs its confirmations.
- The effective mode is `confirm` only when both are `confirm`. `GET /health`, `GET /api/v1/status` and the SSE event `gate_change` carry `writeGate: {hard, soft, effective}`.

Zones (every DSP point and router output has one):
- `pa`: anything that can reach the PA. Main L/R (P72), SUB, Kanttori outputs, mixer mains, output cards D1-D3 and E1-E4 mutes, delays, presets and reset.
- `sakasti`: Sakasti/Seimi output (P73 gain, mute, HPF, EQ) and output card D4. DSP out 4 is shared with toimituskappeli.
- `stream`: router outputs 13 and 14 (StreamL/R).
- `radio`: Radio volume (router out 12).
- `input`: Kanttori input and VideoMix L/R (input card C channels 3 and 4).
- `meter`: meter points (read only).

Routes:
- Read: `GET /api/v1/dsp/points`, `values`, `router`, `outputs`, `sakasti`, `inputs/video`. Gate state: `GET /api/v1/dsp/gate`, set soft layer: `PUT /api/v1/dsp/gate`.
- Propose: `POST /api/v1/dsp/changes` (point list), `POST /api/v1/dsp/sakasti`, `POST /api/v1/dsp/router/:in/:out`, `POST /api/v1/dsp/inputs/video`. Presets and reset (`POST /api/v1/presets/:preset`, `POST /api/v1/reset`) are proposed the same way (zone `pa`).
- Older mic and mix writes are proposed through the same gate: `POST /api/v1/mics/:id/state|toggle|solo|volume|profile`, `POST /api/v1/groups/:group/mute-all|unmute-all`, `POST /api/v1/mixes/:mixId/master/volume|mute`, `POST /api/v1/mixes/:mixId/channels/:channelId` and `.../toggle`. They answer 202 with a proposal, or 403 `dsp_write_disabled` while the gate is off. Nothing changes until the confirmations. Zones: mic, group and `sali` changes are `pa`; `striimi` is `stream`; `webradio` is `radio`. Validation (404 unknown mic or mix, 400 bad value, 409 `no_master_mute` for the Striimi master) happens before anything is proposed. Read routes, meter, AGC and EQ configuration are not gated because they send nothing to the DSP.
- The Striimi master has no mute, so `POST /api/v1/mixes/striimi/master/mute` answers 409 `no_master_mute` and nothing is proposed.
- Confirm and audit: `POST /api/v1/dsp/changes/:id/confirm`, `GET /api/v1/dsp/changes`.
- CLI: `pisound dsp points|values|router|outputs|sakasti|video`, `pisound dsp set`, `router-set`, `sakasti-set`, `video-set`, `confirm`, `changes`, `gate [off|confirm]`. The older mic and mix commands (`pisound mic`, `pisound mix`, `pisound wireless`) print the proposal and the confirm commands when the gate is open.

Confirmation flow:
1. Propose. The response (202) holds `changeId`, `restatement` (the exact text of the change), `restatementHash` and `requiredConfirmations`. Nothing is sent.
2. Confirm. `POST /api/v1/dsp/changes/:id/confirm` with `{"step": n}` and, on the final step, `"restatementHash"` (the hash from the proposal).
   - Zone `pa` needs **two** confirmations. Step 1 is `{"step": 1}` and returns the restatement. Step 2 must be `{"step": 2, "restatementHash": "<hash>"}`.
   - Other zones need **one** confirmation: `{"step": 1, "restatementHash": "<hash>"}`.
3. Packets are built and sent only when the final step succeeds. A proposal expires after 5 minutes (410 `expired`).

Rules:
- Live writes to the DSP (192.168.1.30) need Juha's explicit confirmation. Tests use the simulator or a mock socket only.
- Anything in zone `pa` (PA changes, presets, reset) needs double confirmation with the restatement hash.
- Sali mix: the `sali` mix is labelled "Puhemikit (Mic Mixer, ei Sali-pääsumma)". Its master is the Mic Mixer main fader (Obj 260 param 20000/20001), not the final PA sum (P72, read only) and not Saarnatuoli. See CONTRACT.md section 4.
- OpenAPI: `GET /api/v1/openapi.json` (source `docs/openapi.json`). Point table: `docs/dsp-points.md`, regenerate with `pnpm docs:points`.
- Migrating the hand catalog to labels: `pnpm tsx scripts/export-hand-labels.ts --out <path>` writes the 467 built-in points as a label layer (raw key, old id as alias, label, zone, editable). **The output belongs in the venue's private repo, next to the design export, and is never committed here.** `--out` inside this repository is refused. Without `--out` it writes to stdout.

**AGC gate (separate from the write gate).** The `agc-pi` fader rider (100 ms loop) is not proposed. It has its own gate, with two layers (effective = the stricter of the two):
- Hard: `PISOUND_AGC_WRITE=bypass` (env). Anything else is off. Default off.
- Soft: runtime, `GET /api/v1/agc/gate` and `PUT /api/v1/agc/gate {"mode":"off"|"bypass"}`. It starts off at every start-up and can never be `bypass` while hard is off (409 `hard_gate_off`). Turning it off is immediate.
- Effective is `bypass` only when both are `bypass`. Then the rider sends its fader packets for channels with AGC mode `agc-pi`, bypassing the general write gate. Nothing else bypasses it.
- While the AGC gate is off the rider still computes and updates `volumePercent`, but sends nothing. Such channels report `agcDryRun: true`.
- `/health` and `/api/v1/status` carry `agcGate` next to `writeGate`. SSE sends `agc_gate_change`. CLI: `pisound agc gate [off|bypass]`.

## Pi Ecosystem Integration & Status Updates

This project is an integral component of the [Pi Production Ecosystem](file:///d:/piecosystem).

> [!IMPORTANT]
> Any changes to this repository's architectural role, API routes, communication protocols, exposed ports, dependencies, or runtime status **must be documented in the central `piecosystem` coordination repository** (`docs/projects-catalog.md` and `docs/inter-service-matrix.md`).
> Always verify cross-system health with `npm run status` in `D:\piecosystem`.

## 7. Access levels

Levels, each including the ones below: `view` < `content-creation` < `operate` < `setup` < `admin` (shared contract: piecosystem `docs/access-levels.md`).

| Variable | Default | Meaning |
|---|---|---|
| `PISOUND_ACCESS_ENFORCE` | `off` | `off`: no check, as before. `log`: check and log each refusal (`access_would_refuse`), still serve. `on`: 401 without a valid token, 403 when the token's level is too low. Any other value counts as `off`. |
| `PISOUND_KEY_VIEW`, `PISOUND_KEY_CONTENT_CREATION`, `PISOUND_KEY_OPERATE`, `PISOUND_KEY_SETUP`, `PISOUND_KEY_ADMIN` | unset | One static key per level for app-to-app and machine callers, sent as `Authorization: Bearer <key>`. A key has exactly one level; a higher key passes lower routes. Empty values are ignored. |

- `GET /health` is always open.
- Every other route has a level in `src/access.ts` (`ROUTE_LEVELS`). GET defaults to `view`; any other unlisted route is `admin` (fail closed). A test fails if a non-GET route has no level.
- In `on` mode the watch `editable` change needs an admin token. The `X-Pisound-Role` header is ignored; in `off` and `log` it still works as before.
- Sound is not a level. The DSP write gate, the PA gate, the feedback guard and the confirmations apply at every level.
- The CLI sends `PISOUND_TOKEN` as a Bearer token when it is set.
- Tunnus person tokens are not verified here yet. Only the level keys are accepted, so `on` needs callers to send a key.
