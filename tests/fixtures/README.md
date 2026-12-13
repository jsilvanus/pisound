# Test fixtures

`design-sample.device` is a **synthetic** Audio Architect-style design file. It is
hand-written for tests. Its shape follows a `.device` export: a `VirtualDevice` named
"Audio" with objects, dock names and `StateVariable`s, plus a "Logic" virtual device and
a base64 resource. All names are invented and no numbers come from a real installation.

Real design files (`*.device`) belong in the venue's private repo or on the Pi, referenced
through `PISOUND_DSP_DESIGN_PATH`. Never commit a real design file or a generated venue
catalog to this repository.
