# Test fixtures

`design-sample.device` is a **synthetic** Audio Architect `.device` file. It is hand-written
by a generator for tests and follows the real export shape: a root `Node` > `VenueData` >
`Processors` > processor `Node` with a big `PREDESERIALIZATION_HOOK/AC2Factory` base64 block,
four `VIRTUAL_DEVICE` elements (each with a root `Object`, `OBJECT` wrappers and a trailing
`VirtualDevice`), `STATE_VARIABLE` wrappers around `StateVariable`, `WireDock` docks named
`[slot] label`, and two wiring transmitters at processor level. All names are invented and
no numbers come from a real installation.

Contents (object addresses are decimal wire addresses; `OBJ_ADDR` is only an index):

| VD | OBJ_ADDR | Object | Surface | Address | ClassID | Param IDs |
|----|----------|--------|---------|---------|---------|-----------|
| 0 | 1 | Input Card 1 | Audio | 100 | 1001 | 10, 11 |
| 0 | 2 | Speech Mixer | Audio | 260 | 2001 | 100, 101, 200, 102, 103, 201, 104, 105, 202, 106, 107, 203, 120 |
| 1 | 3 | Router 4x4 | Audio | 300 | 3001 | 1-16, 33-48 |
| 1 | 4 | Level Trim | Audio | 340 | 4001 | 1 |
| 2 | 5 | Speech EQ | Audio | 360 | 5001 | 10-15 |
| 2 | 6 | Speech Meter | Audio | 400 | 6001 | 1 (no Min/Max/Value) |
| 3 | 7 | Logic AND 1 | Logic | 900 | 7001 | 1 (ignore for audio) |

Also: VD 0 root object (Address 0) holds Locate (ID 0), Device Time (ID 1) and Sample Rate
(ID 2); VD 1-3 root objects have no parameters. Processor-level wiring transmitters: `WT1`
(Address 65536, ClassID 5500) and `WR1` (Address 65537, ClassID 5501), no parameters.

Parameter counts: 55 audio parameters (2 + 13 + 32 + 1 + 6 + 1), 1 logic, 3 VD 0 root.
WireDock counts: 23 in total. Gain parameters use ClassID 107 with raw integers in
-500000..200000. The label parameters use ClassID 918.

Entities appear in a dock name (`Wireless &amp; Hand`), in a `Notes` attribute with `&#xD;&#xA;`
and `&quot;`, and in an `AssociatedSurface` attribute that is escaped XML.

Real design files (`*.device`) belong in the venue's private repo or on the Pi, referenced
through `PISOUND_DSP_DESIGN_PATH`. Never commit a real design file or a generated venue
catalog to this repository.
