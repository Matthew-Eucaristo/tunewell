# Tunewell

Static, dependency-free browser tuner. No build step.

- `pitch.js`: pure pitch math — MPM coarse estimate with optional matched-window spectral background/hum subtraction (`calibrateAmbient` / `clearCalibration`), onset tail-windowing, local spectral noise floors, sympathetic-string/subharmonic-ghost & octave verification, Tukey-biweight IRLS inharmonicity-aware partial fit (reports partial 1, not the ideal-string f0), unified `confidence`, telemetry (`peak`, `clipRatio`, `residualCents`, `onset`, `octaveFixed`), and note helpers. Works in browser (`window.Pitch`) and Node (`module.exports`). Keep it DOM-free.
- `app.js`: cross-platform mic capture (raw flags without forcing `channelCount: 1`, stereo `ChannelSplitter` auto-channel selection, iOS/Android lifecycle recovery & tap-to-resume), ~35 Hz detection decoupled from 60/120 Hz 1€ needle & strobe rendering, Room/Hum & Match A4 auto-calibration, reference tone generator with feedback mute tail, presets, capo/transpose, haptics, and UI.
- `index.html`: markup + inline CSS tokens (light/dark/auto, safe-area insets, collapsible Tools & Auto-Calibrate panel).
- `manifest.webmanifest`, `sw.js`, `icon.svg`: zero-network, same-origin cache-first offline PWA.
- Invariants: request `getUserMedia` with `echoCancellation`/`noiseSuppression`/`autoGainControl` (and `voiceIsolation` when supported) `false`; analysis window ~170 ms (next power of two ≥ 0.16·sampleRate; shorter windows break piano A0); range 27–4500 Hz; no network calls, no trackers.
- Verify:
  - `node test/pitch.test.cjs`
  - `cd bench && N=8192 node bench.mjs` (vs pitchy/pitchfinder/cwilso; ours must stay best on every row)
  - `cd bench && N=8192 node piano-sweep.mjs`
  - `cd bench && N=8192 node stress.mjs` (real-world clipping, harsh HPF, 50 Hz hum calibration, pink noise, sympathetic strings, piano beating, Bluetooth 16 kHz, high inharmonicity, quiet far mic; `FAST=1` skips ACF2+/cwilso)
  - For UI, serve with `python3 -m http.server` and fake the mic by overriding `navigator.mediaDevices.getUserMedia` (Stop ends the track). A hidden browser pane pauses `requestAnimationFrame`.
