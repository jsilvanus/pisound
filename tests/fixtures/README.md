# Test fixtures

`design-sample.device` is a **synthetic** Audio Architect design file. Its shape matches a real
`.device` export (XML, `Object` / `StateVariable` / `WireDock`), but every name and value is invented
so that it is safe in this public repository.

Never commit a real design file here. Real venue design exports live in the venue's private
repository or in the Pi environment, and are pointed to by `PISOUND_DSP_DESIGN_PATH`.
