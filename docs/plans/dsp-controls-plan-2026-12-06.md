# pisound: more DSP read/set controls — plan (2026-12-06)

Requested by Juha. Scope comes from the gap list made 2026-12-06 against the Keskuskirkko
discovery notes. Object and parameter IDs below were read from the Audio Architect design
in `jsilvanus/keskuskirkko` (`refs/audioarchitect/Devices/Room 1/Rack 1/BLU-100-11.device`,
node 1, virtual device 3 = Audio). Object ID on the wire = the object's `Address` as 3 bytes
big-endian (e.g. 359 = `00 01 67`).

## Hard rules (apply to every bite)

1. **No SET to the live DSP (192.168.1.30) without Juha's explicit confirmation.** Code must make
   this impossible by accident: all new set paths go through the change gate (bite 5), which is
   **off by default** (`PISOUND_DSP_WRITE=off`). Tests use the simulator / a mock socket only.
2. **Anything that can reach the PA (Sali) needs double confirmation**: propose, first confirm,
   the API restates the exact change, second confirm with the restated text's hash.
3. READ (SUBSCRIBE / SUBSCRIBE PERCENT / UNSUBSCRIBE) is allowed against the live DSP.
4. Node 24 ESM, TypeScript, pnpm, `node:test` via `tsx --test`. No new runtime dependencies.
5. Every new endpoint goes into `docs/openapi.json` and gets a CLI command.

## Facts from the design file

### Single-channel gain blocks (class 257): Gain=0, Mute=1, Polarity=2

| Obj | Name | What it is | Zone |
|---|---|---|---|
| 359 (P73) | Sakasti/Seimi output gain | DSP out 4 (card D ch 4), shared by sakasti and toimituskappeli | `sakasti` |
| 360 | RADIO VOL | Radio output (router out 12) | `radio` |
| 358 | Kanttori GAIN | Kanttori input (router in 14) | `input` |

### P72 (Obj 361, class 384, 2-ch gain) = final **Main L/R** master
Gain L=0, Gain R=1, Mute L=32, Mute R=33, Master=96, Override Mute=97. Zone `pa`.

### Mixers (class 320): channel k (0-based) Gain=100k, Mute=100k+1; **Main Gain=20000, Main Mute=20001**
- Obj 260 Mic Mixer (fixed speech mics), Obj 333 WL Mixer (wireless).
- BUG today: mix `sali` uses Obj 260 param 0/1 as "master". Param 0/1 is **channel 1 (Saarnatuoli)
  gain/mute**, not a master. Mic Mixer is a router input, not the final PA mix (that is P72).

### P71 router (Obj 334, class 323), 14 in x 14 out
- On/Off(in i, out o) = `(i-1) + 128*(o-1)`; Gain(in i, out o) = `16384 + (i-1) + 128*(o-1)` (i, o 1-based).
- Inputs: 1 Mic Mixer, 2 WL Mixer, 3 VideoMix L, 4 VideoMix R, 5 N/A, 6 N/A, 7 Mixer L, 8 Mixer R,
  9 Aux 1, 10 Aux 2, 11 Aux 3, 12 Aux 4, 13 Patch Mics, 14 Kanttori. (7-12 are SQ-5 returns.)
- Outputs (zone): 1 Main L (pa), 2 Main R (pa), 3 SUB (pa), 4 Sakasti/Seimi (sakasti),
  5 Mon Alttari (pa), 6 Dly Parven alla (pa), 7 Dly Sivulaivat (pa), 8 Dly UrkuMon (pa),
  9 Kanttori Vas. (pa), 10 Kanttori Oik. (pa), 11 InduktioAmp (pa), 12 Radio (radio),
  13 StreamL (stream), 14 StreamR (stream).
- BUG today: mix `striimi` mute uses `masterParamId+1` = 17921 = WL Mixer→StreamL **gain**.
  P71 has no output mute; reset sends gain to param 0 of whatever object.

### Analog cards
- Input cards A/B/C (Obj 1/2/3, class 16), channel n (1-based): Meter=6(n-1), Gain=6(n-1)+4,
  Phantom=6(n-1)+5, Mute=2000+(n-1). **Card C ch 3/4 = VideoMix L/R** (zone `input`).
- Output cards D/E (Obj 4/5, class 17), channel n: Meter=4(n-1), Mute=2000+(n-1).
  D: 1 Main L, 2 Main R, 3 SUB, 4 Sakasti/Seimi. E: 1 Mon Alttari, 2 Dly Parven alla,
  3 Dly Sivulaivat, 4 Dly UrkuMon. All `pa` except D4 (`sakasti`).

### Filters
- HPF (class 266): Bypass=0, Frequency=1, Filter Type=4. Obj 337 Sakasti HPF, 335 SUB XO.
- EQ (class 271): band b (0-based) Bypass=16b, Frequency=16b+1, Boost/Cut=16b+2, Width=16b+3,
  Filter Type=16b+4. Obj 338 Sakasti EQ, 336 SUB EQ. (Sakasti EQ: 4+ bands; read what answers.)
- Delays (class 289): Delay=0. Obj 355 Dly Parven alla, 351 Dly Sivulaivat, 352 Dly UrkuMon. Read only.

### Value formats (London DI)
- Gain raw: dB >= -10 → raw = dB*10000; dB < -10 → raw = -log10(|dB|/10)*200000 - 100000.
- Frequency raw = log10(Hz)*1000000. Meter raw = dB*10000. Delay raw: unverified, expose raw.
- Percent messages: 1 % = 65536 (as already used in pisound).
- Anything marked "unverified" is exposed as raw + percent and flagged `verified:false` until a
  live read confirms it.

### Presets
Parameter presets 0 WL to Mixer, 1 WL Normal, 2 Wireless defaults, 3 Audio Open, 4 Audio Mute.
All can change what the PA plays → zone `pa`.

## Out of scope (later)
Fohhn DLI-130ANA sub amp (separate device and protocol). SQ-5 console itself (only its returns
into P71 are read). AGC/EQ on mic channels (existing, not touched).

## Bites (do in order; each is one Haiku session, one commit, tests green)

**B1 — Point catalog (pure data).** New `src/dsp/points.ts`: types `DspZone = 'pa'|'sakasti'|
'stream'|'radio'|'input'|'meter'`, `DspKind = 'gain'|'mute'|'onoff'|'frequency'|'boostcut'|'width'|
'bypass'|'meter'|'delay'|'polarity'`, `DspPoint {id, label, objectAddress, paramId, kind, zone,
writable, verified}`. Helpers `objectIdBytes(addr)`, `routerOnOffParam(i,o)`, `routerGainParam(i,o)`,
`inputCardParams(n)`, `outputCardParams(n)`, `eqBandParams(b)`, `mixerMainParams()`. Export
`ROUTER_INPUTS`, `ROUTER_OUTPUTS` (with zones), `DSP_POINTS` (all points in the tables above;
P71 crosspoints generated for 14x14 on/off+gain; meters for cards C, D, E). Point ids are stable
strings like `sakasti.gain`, `main.l.mute`, `router.in3.out1.on`, `card.c.ch3.gain`,
`out.d4.meter`, `sakasti.eq.b0.boostcut`. Tests: formulas match the table, ids unique,
every `pa` output point has zone `pa`, Sakasti points have zone `sakasti`.

**B2 — Value codec + cache.** `src/dsp/values.ts`: `gainRawToDb`, `dbToGainRaw`, `freqRawToHz`,
`hzToFreqRaw`, `meterRawToDb`, `percentRawToPercent`. `DspValueCache` keyed `addr:param` storing
`{raw?, percent?, at}`; `applyLondonDiMessage(body)` updates it from SET (0x88) and SET PERCENT
(0x8D) and returns the point that changed (or null). Tests for codec round trips and decoding.

**B3 — Subscriptions (read only).** In `SoundwebManager`: on `connected`, subscribe (raw + percent)
to every catalog point except meters; meters only when `PISOUND_DSP_METERS=1` (rate
`PISOUND_DSP_METER_MS`, default 500). Feed incoming messages into the cache and emit
`dsp_value` (SSE). Extend `SoundwebSimulator` and `scripts/simulate-soundweb.mjs` so a SUBSCRIBE
answers with a stored SET value (default 0 / unmuted). Assert in a test that connecting sends
**only** 0x89/0x8E packets for the new points (no 0x88/0x8C/0x8D).

**B4 — Fix mix master mapping.** Add optional `masterMuteParamId` to `AudioMixConfig`. `sali` →
rename label to "Puhemikit (Mic Mixer, ei Sali-pääsumma)", master Gain 20000 / Mute 20001.
`striimi` → no master mute (`masterMuteParamId` undefined; mute endpoint returns 409
`no_master_mute`), master gain stays 17920 but labelled "Mic Mixer → StreamL". Replace every
`masterParamId+1` and the hard-coded param 0 in `resetToDefaults` with the config values.
Update `tests/mixes.test.ts`. Note in CONTRACT.md that picontrol's "Sali" slider now moves the Mic
Mixer main fader, not Saarnatuoli.

**B5 — Change gate.** `src/dsp/gate.ts`: `PISOUND_DSP_WRITE = off|confirm` (default `off`).
`propose(changes[])` → `{changeId, summary, zones, requiredConfirmations (2 if any zone is pa,
else 1), restatement (exact human text: point label, from→to), restatementHash, expiresAt (+5 min)}`.
`confirm(changeId, {step, restatementHash?})`: step 2 for pa must carry the hash of the
restatement returned after step 1. Only when all steps are done is the SET sent (via an injected
`send` function). `off` → propose returns 403 `dsp_write_disabled` and nothing is ever sent.
Audit ring (last 200) of proposals/confirms/sends. Route existing `POST /api/v1/presets/:preset`
and `POST /api/v1/reset` through the gate (zone pa). Tests with a fake send: nothing sent before
final confirm, wrong hash rejected, expiry, `off` mode.

**B6 — HTTP + CLI read API.** `GET /api/v1/dsp/points`, `GET /api/v1/dsp/values`,
`GET /api/v1/dsp/router` (14x14 named matrix: on, gainDb), `GET /api/v1/dsp/outputs`
(Main L/R from P72, card D/E mutes and meters, Sakasti P73, Radio, delays),
`GET /api/v1/dsp/sakasti` (gain, mute, HPF, EQ bands), `GET /api/v1/dsp/inputs/video`
(card C ch 3/4). CLI: `pisound dsp points|values|router|outputs|sakasti|video`. Server tests.

**B7 — HTTP + CLI set API (through the gate).** `POST /api/v1/dsp/changes` body
`{changes:[{point, value}]}` (value in dB / Hz / boolean) → proposal. `POST
/api/v1/dsp/changes/:id/confirm` `{step, restatementHash?}`. `GET /api/v1/dsp/changes` (audit).
Convenience proposers: `POST /api/v1/dsp/sakasti` `{gainDb?, muted?, hpf?, eq?}`,
`POST /api/v1/dsp/router/:in/:out` `{on?, gainDb?}`, `POST /api/v1/dsp/inputs/video` `{gainDb?, muted?}`.
Only points with `writable:true` accepted (Sakasti gain/mute/HPF/EQ, card C ch3/4 gain/mute,
P71 crosspoints, presets). CLI `pisound dsp set …` prints the restatement and asks for
`--confirm <id> [--hash …]`. Server tests against the simulator.

**B8 — OpenAPI + docs.** `docs/openapi.json` (all routes incl. existing), served at
`GET /api/v1/openapi.json`; `docs/dsp-points.md` generated table; README/CONTRACT updated
(gate, env vars, zones, confirmation rule).

## Deploy
Main only, through a Pi remote-control thread, never during services (Sun 9-12, 17-20).
Ship with `PISOUND_DSP_WRITE=off`. First live step is read-only: compare `GET /api/v1/dsp/*`
with Audio Architect, flip `verified` flags. Any live write needs Juha in the thread
(double confirmation for PA).

## Status

- B1 done: point catalog (`src/dsp/points.ts`), commit 350196c.
- B2 done: value codec and cache (`src/dsp/values.ts`), commit 433f25e.
- B3 done: read-only subscriptions for catalog points, commit e67354e.
- B4 done: mix master mapping fixed (Sali is Mic Mixer main, Striimi has no master mute), commit 2258220.
- B5 done: change gate, off by default (`src/dsp/gate.ts`), commit 2394403.
- B6 done: HTTP and CLI read API, commit fd1cdd3.
- B7 done: HTTP and CLI set API through the gate, commit fe0ca28.
- B8 done: OpenAPI for all routes (`docs/openapi.json`, served at `/api/v1/openapi.json`), `docs/dsp-points.md`, README and CONTRACT DSP sections; this commit.
- G2 done: separate AGC gate with hard (`PISOUND_AGC_WRITE`, env) and soft (`/api/v1/agc/gate`, runtime, starts off) layers (`src/dsp/agc-gate.ts`). The agc-pi loop sends only when effective is bypass; otherwise it dry-runs (`agcDryRun`). The general write gate is not consulted for AGC sends. Routes, CLI `pisound agc gate`, OpenAPI, README and CONTRACT updated; this commit.

## Follow-up (Juha 2026-12-06): gate the older writes, separate AGC gate

Juha: "Gate. Separate gate for agc, so it can bypass write gate if agc is on and set to bypass
general write gate."

**G1 — Older mic/mix HTTP writes through the gate.** Every HTTP route that today makes
`SoundManager` call `soundweb.send` (mics state/toggle/solo/volume/profile, groups mute-all /
unmute-all, mixes master volume/mute, mixes channel send/toggle, and any other found by grep)
goes through `DspChangeGate`:
- `PISOUND_DSP_WRITE=off` (default): 403 `dsp_write_disabled`, no state change, nothing sent.
- `confirm`: 202 proposal; the existing manager method runs as the gate's `apply` callback on the
  final confirmation (state change + packets only then). Zone: anything feeding the speech/WL
  mixers, P71 Main/SUB, or `sali` = `pa` (2 confirmations). Striimi-only and webradio-only
  changes = `stream` / `radio` (1 confirmation).
- Restatement names the channel/mix and old → new value.
- Read routes and pure local config (meter POST, EQ/AGC config that sends nothing) stay direct.
- Manager methods stay callable directly from code; only HTTP goes through the gate.

**G2 — Separate AGC gate.** The agc-pi loop never goes through the proposal flow (it runs every
100 ms). Instead it has its own gate:
- `PISOUND_AGC_WRITE = off | bypass` (default `off`). `off`: the loop still computes the target
  level and updates state (`agcDryRun: true` in state/events) but sends nothing. `bypass`: when a
  channel's AGC mode is `agc-pi` (AGC on), its fader packets are sent directly, bypassing the
  general write gate. Nothing else bypasses.
- Runtime: `GET /api/v1/agc/gate` → {mode, source}; `PUT /api/v1/agc/gate {mode}` → turning
  bypass ON is itself a gate proposal (zone `pa`, 2 confirmations); turning it OFF is immediate
  (safe direction). With the general gate `off`, enabling bypass is only possible via env.
- Setting a channel's AGC mode to `agc-pi` over HTTP while bypass is on is a `pa` proposal too.

**Hard + soft layers (Juha: "Gates: hard (env) and soft (runtime)").** Both gates have two layers;
the effective mode is the stricter of the two.
- General write gate: hard `PISOUND_DSP_WRITE = off|confirm` (env, default off). Soft
  `GET/PUT /api/v1/dsp/gate {mode: off|confirm}`. Soft starts `off` at every start-up. Soft can
  never exceed hard (PUT confirm with hard off → 409 `hard_gate_off`). Soft on/off is immediate:
  enabling it only allows proposals; each write still needs its confirmations.
- AGC gate: hard `PISOUND_AGC_WRITE = off|bypass` (env, default off). Soft
  `GET/PUT /api/v1/agc/gate {mode: off|bypass}`, starts `off` at every start-up, can't exceed hard.
  Soft on/off is immediate and works even when the general write gate is off (that is the point
  of the bypass); the hard env layer is the safety. (Replaces the runtime part of G2 above,
  including the "pa proposal" lines.)
- Both gates' state (hard, soft, effective) appear in `/health`, `/api/v1/status` and SSE
  `gate_change` events.
