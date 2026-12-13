# picontrol: pisound Integration Plan

This document outlines how `pisound` is integrated into the browser-based control surface (`picontrol`).

---

## 1. Data Flow & Network Architecture

```
[ picontrol Browser UI ]
          |
    HTTP / SSE (:3000)
          v
    [ pigateway ]
          | Proxy (/api/v1/sound/*)
          v
     [ pisound ] (:3105)
          | London DI (TCP :1023)
          v
 [ BSS BLU-100 DSP ]
```

Calls route through `pigateway` (or directly to `pisound:3105` in LAN/development).

---

## 2. Planned UI Elements in `picontrol`

### A. Dedicated "Ääni / Mikrofonit" (Sound / Microphones) View
Accessible from the main navigation header in `picontrol`:

1. **Routing Preset Header**:
   - Chips: `[ WL Normaali (Automixer) ]` and `[ WL Mikseriin (SQ-5) ]`
   - Active preset highlighted in green.
   - Quick mute button: `[ Mykistä kaikki langattomat ]` (Red).

2. **Handheld Mics Strip (Kapulat 1–4)**:
   - 4 channel cards:
     - Big `[ ON / MYKKÄ ]` toggle button.
     - `[ Solo ]` button.
     - Compact volume slider with dB / % readout.

3. **Madonna / Headset Mics Grid (Madonnat 5–14)**:
   - 10 channel cards:
     - High-visibility status indicator.
     - Fast `[ Solo ]` button for sermon or individual speeches.
     - Volume fader.

4. **Wired Microphones Collapsible Section (1–12)**:
   - Altar, Lectern, Pulpit, Organ, Choir, Floor boxes.

---

## 3. DSP auto-discovery (picontrol DSP page, planned B14)

Planned Audio tab page: a searchable tree (object, channel group, parameter) with live values, a stale badge, visible and subscribe toggles (operator), an editable toggle (admin only), "Read now" (one-shot sweep of an object) and meters only while the page is open. Edits go through the existing propose and confirm dialogs.

What picontrol must know:

- **Role header.** Calls to `PUT`/`PATCH /api/v1/dsp/watch` that change `editable` carry `X-Pisound-Role: admin`. Only pigateway sets it, from its own role check. picontrol never sends it on its own.
- **Meters.** Each open SSE stream (`/api/v1/events`) keeps the meter subscriptions on. Closing the DSP page, or the stream, releases them. A stream left open anywhere keeps them on.
- **Stale values.** Value views carry `stale` and `lastSeenAt`, and `source` (`subscribe` or `sweep`). Show the stale badge from `stale`, not from the age of a value.
- **Writes.** Every write is a proposal (202) and needs the confirmations in CONTRACT.md section 5. Unlabelled points are zone `pa` and not editable, so picontrol shows them read only.
- **Environment.** Variables are defined once in README.md section 6. Operation (import, labels, watch config, drift, sweep) is in `docs/dsp-discovery.md`.
