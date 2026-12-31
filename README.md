# Tunewell

Free, open-source instrument tuner that runs in the browser and works offline on Android, iOS, and desktop. No ads, no install, no tracking; audio never leaves the device.

## Features

- **Instruments & tunings**: Chromatic, Piano (A0–C8), Guitar (Standard, Drop D, Drop C, D Standard, Half step down, Open G, Open D, DADGAD, 7 string), Bass (4 string, Drop D, 5 string), Violin, Viola, Cello, Double bass, Ukulele (GCEA, Low G, Baritone), Mandolin, Banjo (Open G).
- **Accurate across mics & rooms**: handles weak bass fundamentals on phone/laptop mics, Bluetooth 16 kHz narrowband mics, close-mic clipping warnings, harsh high-pass filters, pink room noise, sympathetic adjacent strings, piano unison beating, and multi-channel stereo USB interfaces (auto-selects active channel).
- **Auto-Calibrate**:
  - **Room & Hum (1.5s)**: measures ambient room floor and automatically notches stationary narrowband hum (e.g. 50/60 Hz AC mains & harmonics, fan drone) without muting loud played notes.
  - **Match A4**: locks onto a steady reference sound (415.0–466.0 Hz, 0.1 Hz precision) with quick concert presets (415, 432, 440, 442, 444).
- **Musician ergonomics**: 1€-smoothed needle + phase-accurate strobe (Both / Needle / Strobe), 0.1¢ readout within ±10¢, reference tone generator (auto-mutes mic during playback + decay tail), Transpose/Capo (`−12..+12`), tolerance (`±1¢ / ±3¢ / ±5¢`), accidentals (`Auto / ♯ / ♭`), theme (`Auto / Light / Dark`), tuned-string checkmarks, optional haptics, and iOS/Android tap-to-resume recovery.

## Run locally

```bash
python3 -m http.server 8765
```

Open http://localhost:8765. The microphone needs a secure page: `https://` or `localhost`.

## Deploy

Any static host works (GitHub Pages, Cloudflare Pages, Netlify). Upload `index.html`, `pitch.js`, `app.js`, `manifest.webmanifest`, `sw.js`, and `icon.svg`.

## How it works

Two stages in `pitch.js`, zero dependencies:

1. **McLeod Pitch Method (MPM)** finds the period of the waveform with optional matched-window spectral background/hum subtraction learned from room calibration. It resists octave slips even when a phone mic barely captures the fundamental.
2. **Robust inharmonicity-aware partial fit.** Real strings are stiff, so partial *n* sits at `n·f0·√(1+B·n²)`. Tunewell locates each partial in a Gaussian-windowed spectrum (with tail-windowing on fresh pluck onsets), estimates local inter-harmonic noise floors, checks for sympathetic-string subharmonic ghosts and octave traps, and solves for the true fundamental (partial 1) and `B` using Tukey-biweight IRLS.

`app.js` requests raw audio (echo cancellation, noise suppression, auto gain, and voice isolation off when supported), analyses ~170 ms at a time (long enough for piano A0 at 27.5 Hz) at ~35 Hz while rendering needle and strobe at 60/120 Hz.

## Benchmarks

Standard 170 ms buffers (`bench/bench.mjs`, 150 synthetic notes per row, phone mic low-cut + room noise + stiff-string inharmonicity):

| | Guitar | Bass | Bowed strings | Piano A0–C8 | Noisy room (10 dB) | False readings on noise |
|---|---|---|---|---|---|---|
| **Tunewell** | **0.0¢** | **0.1¢** | **0.0¢** | **0.0¢** | **0.1¢** | **0%** |
| pitchy (MPM) | 5.1¢ | 8.9¢ | 0.1¢ | 8.9¢ (1%) | 0.3¢ (1%) | 0% |
| pitchfinder YIN | 7.4¢ | 11.6¢ | 0.2¢ | 12.1¢ (3%) | 0.6¢ (12%) | 100% |
| pitchfinder MPM | 5.2¢ (1%) | 8.1¢ (41%) | 0.1¢ (30%) | 8.1¢ (30%) | 0.3¢ (49%) | 0% |
| pitchfinder ACF2+ | 5.3¢ | 9.1¢ | 0.1¢ (13%) | 9.0¢ (7%) | 0.3¢ (5%) | 0% |
| cwilso autocorrelation | 5.3¢ | 9.1¢ | 0.1¢ (13%) | 9.0¢ (7%) | 0.3¢ (5%) | 0% |

Real-world stress suite (`bench/stress.mjs`, `N=8192`, 80 notes per row — Tunewell vs `pitchy` / `pitchfinder YIN` / `pitchfinder MPM`):

| Scenario | Tunewell | pitchy (MPM) | pitchfinder YIN | pitchfinder MPM |
|---|---|---|---|---|
| Close-mic hard clip | **100.0% · 0.4¢** | 100.0% · 5.3¢ | 100.0% · 8.0¢ | 78.8% · 5.4¢ |
| Harsh phone HPF 320 Hz | **96.3% · 0.0¢** | 48.8% · 13.6¢ | 37.5% · 16.5¢ | 47.5% · 13.6¢ |
| 50 Hz mains hum (calibrated) | **100.0% · 0.0¢** | 23.8% · 7.5¢ | 20.0% · 9.0¢ | 0.0% |
| Pink room noise (SNR 10 dB) | **100.0% · 0.2¢** | 95.0% · 4.7¢ | 100.0% · 7.1¢ | 78.8% · 4.6¢ |
| Sympathetic string (−10 dB) | **92.5% · 4.0¢** | 17.5% · 5.5¢ | 18.8% · 6.3¢ | 0.0% |
| Piano unison beating (±1.5¢) | **100.0% · 0.6¢** | 100.0% · 8.7¢ | 100.0% · 12.7¢ | 88.8% · 8.9¢ |
| Bluetooth HFP 16 kHz | **100.0% · 0.0¢** | 100.0% · 5.5¢ | 100.0% · 6.9¢ | 100.0% · 5.6¢ |
| High inharmonicity (`B=5e-4`) | **100.0% · 0.0¢** | 98.8% · 14.1¢ | 82.5% · 18.3¢ | 81.3% · 14.0¢ |
| Quiet far mic (−40 dBFS) | **100.0% · 0.0¢** | 100.0% · 3.2¢ | 0.0% | 85.0% · 3.2¢ |

Tunewell runs in ~1 ms per frame (synthetic signals; real instrument recordings remain a useful next check).

```bash
cd bench && npm install && N=8192 node bench.mjs
N=8192 node piano-sweep.mjs
N=8192 node stress.mjs
```

## Test

```bash
node test/pitch.test.cjs
```

## License

MIT
