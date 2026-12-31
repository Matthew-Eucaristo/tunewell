// Synthetic-signal tests: weak fundamentals (cheap mic high-pass), noise, sample rates,
// clipping, 50/60 Hz hum calibration, harsh HPF, Bluetooth HFP, pink noise, sympathetic
// strings, piano unison beating, octave traps, onset in second half, high inharmonicity, quiet mic.
const { PitchDetector, freqToMidi } = require('../pitch.js');

let seed = 1;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
const gauss = () => {
  const u = Math.max(1e-9, (rnd() + 1) * 0.5);
  const v = (rnd() + 1) * 0.5;
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};

function tone(f, sr, n, { h1 = 1, noise = 0, B = 0, amp = 0.2, harm = [1, 0.7, 0.5, 0.35, 0.25, 0.15] } = {}) {
  const b = new Float32Array(n), ph = harm.map(() => (rnd() + 1) * Math.PI);
  for (let i = 0; i < n; i++) {
    let v = 0;
    harm.forEach((a, k) => {
      const fk = (k + 1) * f * Math.sqrt(1 + B * (k + 1) ** 2);
      if (fk < sr / 2 - 100) v += (k === 0 ? a * h1 : a) * Math.sin((2 * Math.PI * fk * i) / sr + ph[k]);
    });
    b[i] = amp * v + noise * rnd();
  }
  return b;
}

function addPinkNoise(buf, targetRms) {
  let b0 = 0, b1 = 0, b2 = 0, p = 0;
  const nz = new Float32Array(buf.length);
  for (let i = 0; i < buf.length; i++) {
    const w = gauss();
    b0 = 0.997 * b0 + w * 0.029;
    b1 = 0.985 * b1 + w * 0.032;
    b2 = 0.950 * b2 + w * 0.048;
    const s = b0 + b1 + b2 + w * 0.01;
    nz[i] = s;
    p += s * s;
  }
  const scale = targetRms / Math.sqrt(p / buf.length || 1);
  for (let i = 0; i < buf.length; i++) buf[i] += nz[i] * scale;
  return buf;
}

function addHum(buf, sr, baseHz, amp, harms = [1, 0.55, 0.3, 0.18]) {
  for (let h = 0; h < harms.length; h++) {
    const f = baseHz * (h + 1), a = amp * harms[h];
    for (let i = 0; i < buf.length; i++) buf[i] += a * Math.sin((2 * Math.PI * f * i) / sr);
  }
  return buf;
}

function highpass4th(buf, sr, fc) {
  // Two cascaded 2nd-order Butterworth HPF sections
  const w0 = (2 * Math.PI * fc) / sr, cos = Math.cos(w0), sin = Math.sin(w0);
  const runSec = (x, Q) => {
    const alpha = sin / (2 * Q);
    const b0 = (1 + cos) / 2, b1 = -(1 + cos), b2 = (1 + cos) / 2;
    const a0 = 1 + alpha, a1 = -2 * cos, a2 = 1 - alpha;
    const y = new Float32Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i];
      const yi = (b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      y[i] = yi; x2 = x1; x1 = xi; y2 = y1; y1 = yi;
    }
    return y;
  };
  return runSec(runSec(buf, 0.5412), 1.3066);
}

function lowpass4th(buf, sr, fc) {
  const w0 = (2 * Math.PI * fc) / sr, cos = Math.cos(w0), sin = Math.sin(w0);
  const runSec = (x, Q) => {
    const alpha = sin / (2 * Q);
    const b0 = (1 - cos) / 2, b1 = 1 - cos, b2 = (1 - cos) / 2;
    const a0 = 1 + alpha, a1 = -2 * cos, a2 = 1 - alpha;
    const y = new Float32Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i];
      const yi = (b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      y[i] = yi; x2 = x1; x1 = xi; y2 = y1; y1 = yi;
    }
    return y;
  };
  return runSec(runSec(buf, 0.5412), 1.3066);
}

function centsErr(got, truth) {
  return got > 0 ? 100 * (freqToMidi(got) - freqToMidi(truth)) : NaN;
}

const notes = { A0: 27.5, B0: 30.87, E1: 41.2, C2: 65.41, E2: 82.41, A2: 110, C3: 130.81, G3: 196, D4: 293.66, A4: 440, E5: 659.25, A5: 880, C7: 2093, C8: 4186.01 };
const cases = [
  ['clean', {}], ['weak fundamental (h1=0.05)', { h1: 0.05 }], ['no fundamental', { h1: 0 }],
  ['stiff string (B=2e-4, weak fund.)', { h1: 0.1, B: 2e-4 }],
  ['noisy (SNR ~10dB)', { noise: 0.05 }], ['weak fund + noise', { h1: 0.1, noise: 0.04 }],
];

let fail = 0, worst = 0;
const check = (label, ok, detail) => {
  if (!ok) { fail++; console.log(`FAIL ${label}: ${detail}`); }
};

// ---- Original baseline matrix ----
for (const sr of [44100, 48000, 96000]) {
  let N = 1024; while (N < sr * 0.16) N <<= 1; // same rule as app.js
  const d = new PitchDetector(N);
  for (const [label, o] of cases) for (const [name, f] of Object.entries(notes)) {
    if (o.h1 !== undefined && o.h1 < 0.5 && f > 1000) continue; // mics only lose *bass* fundamentals
    const noisy = !!o.noise, est = [], truth = f * Math.sqrt(1 + (o.B || 0));
    for (let k = 0; k < (noisy ? 7 : 1); k++) {
      const r = d.detect(tone(f, sr, N, o), sr);
      est.push(r.freq ? 100 * (freqToMidi(r.freq) - freqToMidi(truth)) : NaN);
    }
    const single = est[0]; est.sort((a, b) => a - b); const cents = est[est.length >> 1];
    const ok = Math.abs(cents) < (noisy ? 2 : 1.5) && Math.abs(single) < (noisy ? 4 : 1.5);
    if (ok) worst = Math.max(worst, Math.abs(cents));
    if (!ok) { fail++; console.log(`FAIL sr=${sr} ${label} ${name}: ${cents.toFixed(1)}¢ (single ${single.toFixed(1)}¢)`); }
  }
}

// ---- Extended real-world scenarios ----
const SR = 48000, N = 8192;
const d = new PitchDetector(N);

// 1. Close-mic clipping / saturation
for (const [name, f, B] of [['E2 guitar', 82.41, 1.2e-4], ['A2 guitar', 110, 1.2e-4], ['G3 guitar', 196, 1.2e-4], ['E4 guitar', 329.63, 1.2e-4], ['A1 bass', 55, 2e-4]]) {
  const truth = f * Math.sqrt(1 + B);
  const soft = tone(f, SR, N, { B, amp: 1.0 }).map((v) => Math.tanh(4 * v));
  const rs = d.detect(soft, SR);
  const cs = centsErr(rs.freq, truth);
  // Heavy saturation shifts zero-crossings to the square-wave effective period (~1-2c sharp on stiff strings)
  check(`soft-clip ${name}`, Math.abs(cs) < 2.5 && rs.confidence >= 0.86, `got ${rs.freq.toFixed(2)} Hz (${cs.toFixed(2)}¢) conf=${rs.confidence.toFixed(2)}`);

  const hard = tone(f, SR, N, { B, amp: 1.8 }).map((v) => Math.max(-1, Math.min(1, v)));
  const rh = d.detect(hard, SR);
  const ch = centsErr(rh.freq, truth);
  check(`hard-clip ${name}`, Math.abs(ch) < 2.5 && rh.clipRatio > 0.05 && rh.confidence >= 0.86, `got ${rh.freq.toFixed(2)} Hz (${ch.toFixed(2)}¢) clip=${rh.clipRatio.toFixed(2)} conf=${rh.confidence.toFixed(2)}`);
}

// 2. 50 Hz & 60 Hz AC mains hum calibration
for (const humHz of [50, 60]) {
  const dc = new PitchDetector(N);
  const ambFrames = [];
  for (let i = 0; i < 16; i++) {
    const f = new Float32Array(N);
    addHum(f, SR, humHz, 0.04);
    for (let j = 0; j < N; j++) f[j] += 0.002 * rnd();
    ambFrames.push(f);
  }
  const cal = dc.calibrateAmbient(ambFrames, SR);
  check(`calibrate ${humHz}Hz detects hum`, cal && cal.humFreqs.some((x) => Math.abs(x - humHz) < 2), `humFreqs=${JSON.stringify(cal && cal.humFreqs)}`);

  // Pure hum after calibration must NOT report a confident pitch
  const pureHum = new Float32Array(N);
  addHum(pureHum, SR, humHz, 0.04);
  for (let j = 0; j < N; j++) pureHum[j] += 0.002 * rnd();
  const rHum = dc.detect(pureHum, SR);
  check(`calibrated pure ${humHz}Hz rejected`, rHum.confidence < 0.7 || rHum.freq === 0, `freq=${rHum.freq.toFixed(2)} conf=${rHum.confidence.toFixed(2)}`);

  // Guitar & bass with hum after calibration
  for (const [name, f, B] of [['E2', 82.41, 1.2e-4], ['A2', 110, 1.2e-4], ['E1', 41.2, 2e-4], ['D3', 146.83, 1.2e-4]]) {
    const s = tone(f, SR, N, { B, amp: 0.15 });
    addHum(s, SR, humHz, 0.04);
    for (let j = 0; j < N; j++) s[j] += 0.002 * rnd();
    const r = dc.detect(s, SR);
    const c = centsErr(r.freq, f * Math.sqrt(1 + B));
    check(`calibrated ${humHz}Hz + ${name}`, Math.abs(c) < 1.5 && r.confidence >= 0.86, `got ${r.freq.toFixed(2)} Hz (${c.toFixed(2)}¢) conf=${r.confidence.toFixed(2)}`);
  }
  dc.clearCalibration();
  check(`clearCalibration resets humFreqs`, dc.humFreqs.length === 0, 'not cleared');
}

// 3. Harsh phone mic HPF (fc = 320 Hz 4th-order) on Bass E1/A1 & Guitar E2
for (const [name, f, B] of [['Bass E1', 41.2, 2e-4], ['Bass A1', 55.0, 2e-4], ['Guitar E2', 82.41, 1.2e-4]]) {
  const harm = [1, 0.8, 0.7, 0.6, 0.5, 0.45, 0.4, 0.35, 0.3, 0.25, 0.2, 0.16, 0.12, 0.1];
  const raw = tone(f, SR, N, { B, amp: 0.4, harm });
  const hp = highpass4th(raw, SR, 320);
  const r = d.detect(hp, SR);
  const c = centsErr(r.freq, f * Math.sqrt(1 + B));
  check(`harsh HPF 320Hz ${name}`, Math.abs(c) < 1.5 && r.confidence >= 0.85, `got ${r.freq.toFixed(2)} Hz (${c.toFixed(2)}¢) coarse=${r.coarse.toFixed(2)} partials=${r.partials} conf=${r.confidence.toFixed(2)}`);
}

// 4. Bluetooth HFP (sr = 16000, bandpass 300-3400 Hz)
{
  const btSr = 16000;
  let btN = 1024; while (btN < btSr * 0.16) btN <<= 1; // 4096
  const dbt = new PitchDetector(btN);
  for (const [name, f, B] of [['E2', 82.41, 1.2e-4], ['A2', 110, 1.2e-4], ['G3', 196, 1.2e-4], ['E4', 329.63, 1.2e-4], ['A4', 440, 0]]) {
    const harm = [1, 0.8, 0.7, 0.6, 0.5, 0.4, 0.35, 0.3, 0.25, 0.2, 0.15, 0.12];
    const s = lowpass4th(highpass4th(tone(f, btSr, btN, { B, amp: 0.35, harm }), btSr, 300), btSr, 3400);
    const r = dbt.detect(s, btSr);
    const c = centsErr(r.freq, f * Math.sqrt(1 + B));
    check(`Bluetooth 16kHz ${name}`, Math.abs(c) < 2.0 && r.confidence >= 0.85, `got ${r.freq.toFixed(2)} Hz (${c.toFixed(2)}¢) partials=${r.partials} conf=${r.confidence.toFixed(2)}`);
  }
}

// 5. Pink/brown room noise (SNR ~10 dB)
for (const [name, f] of [['E2', 82.41], ['A2', 110], ['D3', 146.83], ['G3', 196], ['A4', 440]]) {
  const est = [];
  for (let k = 0; k < 5; k++) {
    const s = tone(f, SR, N, { amp: 0.2 });
    let ps = 0; for (let i = 0; i < N; i++) ps += s[i] * s[i];
    const sigRms = Math.sqrt(ps / N);
    addPinkNoise(s, sigRms / Math.pow(10, 10 / 20));
    const r = d.detect(s, SR);
    est.push(centsErr(r.freq, f));
  }
  est.sort((a, b) => a - b);
  const med = est[est.length >> 1];
  check(`pink noise 10dB ${name}`, Math.abs(med) < 1.5, `median=${med.toFixed(2)}¢ all=${est.map((v) => v.toFixed(1)).join(',')}`);
}

// 6. Sympathetic adjacent string ringing (-10 dB)
for (const [name, f, symp] of [['E2+A2', 82.41, 110], ['A2+D3', 110, 146.83], ['G3+B3', 196, 246.94]]) {
  const a = tone(f, SR, N, { amp: 0.25, B: 1.2e-4 });
  const b = tone(symp, SR, N, { amp: 0.25 * Math.pow(10, -10 / 20), B: 1.2e-4 });
  for (let i = 0; i < N; i++) a[i] += b[i];
  const r = d.detect(a, SR);
  const c = centsErr(r.freq, f * Math.sqrt(1 + 1.2e-4));
  check(`sympathetic ${name}`, Math.abs(c) < 1.5, `got ${r.freq.toFixed(2)} Hz (${c.toFixed(2)}¢)`);
}

// 7. Piano unison beating (3 detuned strings ±1.5¢)
for (const [name, f, B] of [['C3', 130.81, 2e-4], ['A4', 440, 4e-4], ['C6', 1046.5, 2e-3]]) {
  const s = new Float32Array(N);
  for (const det of [-1.5, 0, 1.5]) {
    const fd = f * Math.pow(2, det / 1200);
    const t = tone(fd, SR, N, { B, amp: 0.1 });
    for (let i = 0; i < N; i++) s[i] += t[i];
  }
  const r = d.detect(s, SR);
  const c = centsErr(r.freq, f * Math.sqrt(1 + B));
  check(`piano unison ${name}`, Math.abs(c) < 2.0, `got ${r.freq.toFixed(2)} Hz (${c.toFixed(2)}¢) conf=${r.confidence.toFixed(2)}`);
}

// 8. Octave-down trap (only even partials present -> should jump up to true f0)
{
  // Pass coarse=f0/2 implicitly? Actually feed only even partials of 110 Hz (220, 440, 660, 880...)
  const fTrue = 220;
  const evenOnly = new Float32Array(N);
  for (let n = 1; n <= 6; n++) {
    const a = 0.25 / n;
    for (let i = 0; i < N; i++) evenOnly[i] += a * Math.sin((2 * Math.PI * n * fTrue * i) / SR);
  }
  // Feed a slight 110 Hz sub-ripple that fools naive detectors, or check direct _refine octave check
  const dc2 = new PitchDetector(N);
  const r = dc2.detect(evenOnly, SR);
  check('even-only 220 Hz stays 220 Hz', Math.abs(centsErr(r.freq, 220)) < 1.5, `got ${r.freq.toFixed(2)} Hz`);
  // Explicit octave-down check via _refine with coarse = 110 Hz on a 220 Hz signal
  dc2.x.set(evenOnly);
  const out = { freq: 110, clarity: 0.99, confidence: 0.99, rms: 0.2, coarse: 110, B: 0, partials: 0, peak: 0.4, clipRatio: 0, residualCents: 0, onset: false, octaveFixed: 0 };
  dc2.lastMaxTau = Math.floor(SR / 27);
  dc2._refine(SR, 110, out);
  check('octave-down fix (110->220)', out.octaveFixed === 1 && Math.abs(centsErr(out.freq, 220)) < 1.5, `got ${out.freq.toFixed(2)} Hz octaveFixed=${out.octaveFixed}`);
}

// 9. Octave-up trap (weak fundamental + strong even harmonics, verify stays at true f0)
{
  const fTrue = 110;
  const s = tone(fTrue, SR, N, { h1: 0.08, harm: [1, 1.0, 0.35, 0.9, 0.3, 0.7, 0.2, 0.5] });
  const r = d.detect(s, SR);
  check('octave-up trap A2', Math.abs(centsErr(r.freq, fTrue)) < 1.5, `got ${r.freq.toFixed(2)} Hz coarse=${r.coarse.toFixed(2)} octaveFixed=${r.octaveFixed}`);
}

// 10. Fresh pluck onset in second half of buffer (preceded by silence)
{
  const f = 196;
  const s = new Float32Array(N);
  const t = tone(f, SR, N >> 1, { B: 1.2e-4, amp: 0.3 });
  s.set(t, N >> 1);
  const r = d.detect(s, SR);
  const c = centsErr(r.freq, f * Math.sqrt(1 + 1.2e-4));
  check('fresh onset G3 (after silence)', r.onset === true && Math.abs(c) < 1.5, `onset=${r.onset} got ${r.freq.toFixed(2)} Hz (${c.toFixed(2)}¢)`);
}

// 11. Very high inharmonicity (B = 5e-4) with heavy bass rolloff
{
  const f = 82.41, B = 5e-4;
  const raw = tone(f, SR, N, { B, h1: 0.05, harm: [1, 0.6, 0.7, 0.7, 0.6, 0.5, 0.4, 0.3, 0.25, 0.2, 0.15] });
  const hp = highpass4th(raw, SR, 180);
  const r = d.detect(hp, SR);
  const c = centsErr(r.freq, f * Math.sqrt(1 + B));
  check('high inharmonicity B=5e-4 E2', Math.abs(c) < 1.5, `got ${r.freq.toFixed(2)} Hz (${c.toFixed(2)}¢) coarse=${r.coarse.toFixed(2)} B=${r.B.toExponential(2)}`);
}

// 12. Quiet far-mic (-40 dBFS)
{
  const f = 220;
  const s = tone(f, SR, N, { amp: 0.01 });
  const r = d.detect(s, SR);
  const c = centsErr(r.freq, f);
  check('quiet far-mic -40dBFS A3', Math.abs(c) < 1.0 && r.confidence >= 0.9, `got ${r.freq.toFixed(2)} Hz (${c.toFixed(2)}¢) rms=${r.rms.toFixed(4)} conf=${r.confidence.toFixed(2)}`);
}

// Silence / pure noise must not report a confident pitch
const noise = new Float32Array(N).map(() => 0.05 * rnd());
const rn = d.detect(noise, SR);
check('noise rejected', !(rn.freq && rn.confidence > 0.85), `got ${JSON.stringify(rn)}`);
check('silence returns 0', d.detect(new Float32Array(N), SR).freq === 0, 'non-zero');

// Speed
const buf = tone(82.41, SR, N);
const t = performance.now();
for (let i = 0; i < 300; i++) d.detect(buf, SR);
const ms = (performance.now() - t) / 300;
console.log(`worst passing error ${worst.toFixed(3)}¢, ${ms.toFixed(2)} ms/frame, noise clarity ${rn.clarity.toFixed(2)}`);
console.log(fail ? `${fail} FAILED` : 'ALL PASS');
process.exit(fail ? 1 : 0);
