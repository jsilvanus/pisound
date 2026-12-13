# pisound Contract & API Specification

`pisound` is the dedicated sound, microphone, and auto-leveling controller service in the Raspberry Pi AV production ecosystem. It interfaces with the **BSS Soundweb London BLU-100** DSP over **Harman HiQnet London Direct Inject (London DI)** TCP port 1023.

---

## 1. Network & Port Allocations

* **Default Service Port**: `3105` (HTTP REST & SSE)
* **Default Host**: `0.0.0.0`
* **BSS Soundweb DSP Target**: `192.168.1.30:1023`
* **Mode**: `simulation` (default) or `production`

---

## 2. Input Profiles & Auto-Leveling (AGC)

Every microphone channel has an assigned **Input Profile**:
* `speech` (Puhe): 75% fader, `agc-pi` active (-22 dBFS target), HPF 80 Hz ON, Mid +2.0 dB at 3.0 kHz.
* `vocal` (Yksinlaulu): 72% fader, `agc-pi` active (-20 dBFS target), HPF 60 Hz ON, Mid +1.5 dB.
* `guitar` (Kitara): 70% fader, AGC off, HPF 50 Hz ON, Low +1.0 dB, Mid -2.0 dB at 800 Hz.
* `piano` (Flyygeli): 70% fader, AGC off, HPF 40 Hz ON.
* `choir` (Kuoro): 68% fader, AGC off, HPF 60 Hz ON.
* `organ` (Urut): 62% fader, AGC off, HPF bypassed (full sub-bass preservation).
* `drums` (Rummut): 55% fader, AGC off, HPF 40 Hz ON, padded for loud peaks.
* `ambient` (Tila/Virsi): 52% fader, AGC off, HPF 80 Hz ON.
* `custom`: User-defined fader, EQ, and AGC values.

### AGC Modes
* `none`: Fixed manual fader.
* `agc-pi`: Intelligent Pi Fader Rider loop (100 ms cadence, noise-gate freeze, configurable attack/decay/hold, feedback guard clamp).
* `agc-blu`: BSS BLU-100 internal DSP hardware AGC block.

---

## 3. REST Endpoints

### Core Endpoints
* `GET /health`: Health status.
* `GET /api/v1/status`: Complete snapshot of all 26 mics, active preset, profiles, and AGC.
* `GET /api/v1/profiles`: List all profile presets.
* `GET /api/v1/mics`: List microphones (with `?group=` or `?wireless=` filter).
* `GET /api/v1/mics/:id`: Single mic state.
* `GET /api/v1/openapi.json`: OpenAPI 3.1 document for every route (`docs/openapi.json`).

### Channel Control
* `POST /api/v1/mics/:id/state`: `{ "on": true | false }` (Mute / Unmute)
* `POST /api/v1/mics/:id/toggle`: Toggle state
* `POST /api/v1/mics/:id/solo`: Solo this mic (mutes other wireless mics)
* `POST /api/v1/mics/:id/volume`: `{ "volumePercent": 0..100 }` (Adjust fader)
* `POST /api/v1/mics/:id/profile`: `{ "profile": "speech" | "vocal" | "guitar" | ... }`
* `GET /api/v1/mics/:id/agc`: Get AGC configuration
* `POST /api/v1/mics/:id/agc`: `{ "mode": "none" | "agc-pi" | "agc-blu", "targetDbfs": -22, "attackTimeMs": 300, ... }`
* `GET /api/v1/mics/:id/eq`: Get EQ state
* `POST /api/v1/mics/:id/eq`: `{ "hpfEnabled": true, "hpfHz": 80, "lowDb": 0, "midHz": 2500, "midDb": 1.5, "highDb": 0 }`
* `POST /api/v1/mics/:id/meter`: `{ "peakDbfs": -24 }` (Update live audio meter)

### Group & Preset Controls
* `POST /api/v1/groups/:group/mute-all`: `handheld`, `madonna`, `wired`, `wireless`, `all`
* `POST /api/v1/groups/:group/unmute-all`: Bulk unmute
* `POST /api/v1/presets/:preset`: `normal`, `mixer`, `open`, `mute`, or ID
* `GET /api/v1/events`: Server-Sent Events (SSE) stream

## 4. Mix masters

* `sali` (label "Puhemikit (Mic Mixer, ei Sali-pääsumma)") master is the Mic Mixer main fader: Obj 260 param 20000 (gain) and 20001 (mute). The picontrol "Sali" slider now moves this fader. Before this fix it moved the Saarnatuoli channel gain (param 0). The final PA sum is P72 Obj 361 (Main L/R), read only.
* `striimi` master is P71 Output 13 gain (param 17920). The Striimi master has no mute, because the P71 router has no output mute. `POST /api/v1/mixes/striimi/master/mute` returns HTTP 409 `{"error":"no_master_mute"}` and sends nothing.
* `webradio` master is RADIO VOL, Obj 360 (gain param 0, mute param 1).
* `PISOUND_DSP_READ=0` cuts the read-only DSP subscriptions (variable defined in README.md section 6).

## 5. DSP read/set (Sakasti, router, outputs, video inputs)

Read views come from the DSP value cache (subscriptions only, nothing is sent). Writes are proposed and then confirmed through the DSP change gate (`src/dsp/gate.ts`). A proposal route never sends.

### Environment variables
* `PISOUND_DSP_WRITE`: hard layer of the write gate, `off` (default) or `confirm`. Any value other than `confirm` counts as `off`.
* Soft layer (runtime, not an env var): `GET /api/v1/dsp/gate` returns `{hard, soft, effective}`; `PUT /api/v1/dsp/gate` with `{"mode":"off"|"confirm"}` sets it. Soft starts `off` at every start-up and is never `confirm` while hard is `off` (409 `hard_gate_off`). Effective is `confirm` only when both layers are `confirm`. The state is also in `GET /health` and `GET /api/v1/status` (`writeGate`), and the SSE event `gate_change` is sent when soft changes.
* While the effective mode is `off`, every proposal (including the older mic and mix routes below) is refused with 403 `dsp_write_disabled`, and no state changes and nothing is sent.
* Read, meter and discovery variables (`PISOUND_DSP_READ`, `PISOUND_DSP_METERS`, `PISOUND_DSP_METER_MS`, `PISOUND_DSP_METER_LEASE_MS`, `PISOUND_DSP_DESIGN_PATH`, `PISOUND_DSP_CATALOG_PATH`, `PISOUND_DSP_LABELS_PATH`, `PISOUND_DSP_WATCH_PATH`, `PISOUND_DSP_MAX_SUBS`, `PISOUND_DSP_STALE_MS`, `PISOUND_DSP_SWEEP_MAX`) are defined once, with defaults, in README.md section 6. Operation is in `docs/dsp-discovery.md`.

### Zones
* `pa`: anything that can reach the PA: Main L/R (P72), SUB, Kanttori outputs, mixer mains, output card mutes D1-D3 and E1-E4, delays, presets and reset.
* `sakasti`: Sakasti/Seimi output (P73 gain, mute, HPF, EQ) and output card D4. DSP out 4 is shared with toimituskappeli.
* `stream`: router outputs 13 and 14.
* `radio`: Radio volume (router out 12).
* `input`: Kanttori input and VideoMix L/R (input card C channels 3 and 4).
* `meter`: meter points, read only.

### Routes
* Read: `GET /api/v1/dsp/points` (optional `?zone=` and `?writable=`), `GET /api/v1/dsp/values`, `GET /api/v1/dsp/router`, `GET /api/v1/dsp/outputs`, `GET /api/v1/dsp/sakasti`, `GET /api/v1/dsp/inputs/video`.
* Propose (202): `POST /api/v1/dsp/changes` `{"changes":[{"point","value"}]}`, `POST /api/v1/dsp/sakasti` `{gainDb?, muted?, hpf?, eq?}`, `POST /api/v1/dsp/router/:in/:out` `{on?, gainDb?}`, `POST /api/v1/dsp/inputs/video` `{left?, right?}`. Presets and reset (`POST /api/v1/presets/:preset`, `POST /api/v1/reset`) are proposed the same way, zone `pa`.
* Older mic and mix writes, also proposed (202) through the gate. Nothing is applied until the confirmations:
  * Mics (zone `pa`): `POST /api/v1/mics/:id/state` `{on}`, `/toggle`, `/solo`, `/volume` `{volumePercent}`, `/profile` `{profile}`.
  * Groups (zone `pa`): `POST /api/v1/groups/:group/mute-all` and `/unmute-all`.
  * Mixes: `POST /api/v1/mixes/:mixId/master/volume` `{volumePercent}` and `/master/mute` `{muted}`; `POST /api/v1/mixes/:mixId/channels/:channelId` `{enabled?, volumePercent?}` and `/toggle`. Zone by mix: `sali` `pa`, `striimi` `stream`, `webradio` `radio`.
  * Validation first: 404 `not_found` (unknown mic, mix or channel), 400 `bad_value`, 409 `{"error":"no_master_mute"}` (striimi master mute). Nothing is proposed on these.
  * Not gated (send nothing to the DSP): `GET` routes, `POST /api/v1/mics/:id/meter`, `/agc` and `/eq` configuration.
* picontrol calls `/api/v1/mixes/*` and the mic routes through pigateway. Those routes now answer 202 with a proposal (both layers open) or 403 `dsp_write_disabled` (gate off), so picontrol must show the proposal and send the confirm calls. This service exposes mic routes `state`, `toggle`, `solo`, `volume` and `profile`; it has no `/gain` or `/mute` mic route, so picontrol's paths need checking against these.
* Confirm and audit: `POST /api/v1/dsp/changes/:id/confirm` `{"step", "restatementHash"?}`, `GET /api/v1/dsp/changes`.
* Soft layer: `GET /api/v1/dsp/gate`, `PUT /api/v1/dsp/gate` `{"mode"}`.
* Errors: 403 `dsp_write_disabled`, 404 `unknown_point`, `unknown_change`, `not_found`, 409 `wrong_step` or `hash_mismatch` or `already_applied` or `hard_gate_off`, 410 `expired`, 500 `send_failed`. Request shape errors are 400 (`bad_value` included).
* DSP auto-discovery (read and watch): `GET /api/v1/dsp/catalog` (`?q=`, `?visible=1`), `GET /api/v1/dsp/catalog/:id`, `GET|PUT /api/v1/dsp/watch`, `PATCH /api/v1/dsp/watch/:target`, `POST /api/v1/dsp/sweep`, `GET /api/v1/dsp/sweep/:id`, `GET /api/v1/dsp/drift`. Sweeps and subscriptions send only SUBSCRIBE and UNSUBSCRIBE. Changing `editable` needs header `X-Pisound-Role: admin`, which only pigateway sets. Operation: `docs/dsp-discovery.md`.
* OpenAPI 3.1 document: `GET /api/v1/openapi.json` (source `docs/openapi.json`). Point table: `docs/dsp-points.md`, the fallback catalog (`pnpm docs:points`). The live catalog comes from the design import when `PISOUND_DSP_CATALOG_PATH` is set.

### Confirmation flow
1. Propose. The 202 response has `changeId`, `restatement` (exact text of the change), `restatementHash` and `requiredConfirmations`. Nothing is sent.
2. Confirm. The final step must always carry `restatementHash` from the proposal.
   * Zone `pa`: two confirmations. Step 1 is `{"step":1}` and returns the restatement. Step 2 is `{"step":2,"restatementHash":"<hash>"}`.
   * Other zones: one confirmation, `{"step":1,"restatementHash":"<hash>"}`.
3. Packets are built and sent only after the final step succeeds. A proposal expires 5 minutes after creation.

### Rules
* Live writes to the DSP (192.168.1.30) need Juha's explicit confirmation. Tests use the simulator or a mock socket only.
* Anything that can reach the PA (zone `pa`: PA changes, presets, reset) needs double confirmation with the restatement hash.
* Sali mix relabel: the `sali` mix is "Puhemikit (Mic Mixer, ei Sali-pääsumma)" and its master is the Mic Mixer main fader (Obj 260 param 20000/20001). See section 4.

### AGC gate

The `agc-pi` fader rider (100 ms loop) is not proposed through the write gate. It has its own gate, with a hard layer (env) and a soft layer (runtime). The effective mode is the stricter of the two.
* Hard: `PISOUND_AGC_WRITE=bypass` (env). Anything else is `off`. Default `off`.
* Soft: `GET /api/v1/agc/gate` and `PUT /api/v1/agc/gate` `{"mode":"off"|"bypass"}`. It starts `off` at every start-up and can never be `bypass` while hard is `off` (409 `hard_gate_off`). Turning it `off` is immediate.
* Effective is `bypass` only when both layers are `bypass`. Then the rider sends fader packets for channels whose AGC mode is `agc-pi`, bypassing the general write gate. Nothing else bypasses it, and the general gate is not consulted.
* With the AGC gate `off`, the rider still computes and updates the channel volume, sends nothing, and reports `agcDryRun: true`.
* `/health` and `/api/v1/status` carry `agcGate` next to `writeGate`. SSE event: `agc_gate_change`.
