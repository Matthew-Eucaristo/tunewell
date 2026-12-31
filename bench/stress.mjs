// Real-world stress benchmark: harsh phone mics, clipping, AC mains hum, pink noise,
// Bluetooth HFP, sympathetic strings, piano beating, very high inharmonicity, quiet far mic.
// Run: cd bench && N=8192 node stress.mjs
import { createRequire } from 'node:module';
import { PitchDetector as Pitchy } from 'pitchy';
import { YIN, Macleod, ACF2PLUS } from 'pitchfinder';
const require = createRequire(import.meta.url);
const Ours = require('../pitch.js');
import { SR, N, rand, gauss, pick, midiHz, inharm, setSeed } from './signals.mjs';

const TRIALS = +(process.env.TRIALS || 80);

function highpass4th(buf, sr, fc) {
  const w0 = (2 * Math.PI * fc) / sr, cos = Math.cos(w0), sin = Math.sin(w0);
  const sec = (x, Q) => {
    const a = sin / (2 * Q), b0 = (1 + cos) / 2, b1 = -(1 + cos), b2 = (1 + cos) / 2;
    const a0 = 1 + a, a1 = -2 * cos, a2 = 1 - a;
    const y = new Float32Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i], yi = (b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      y[i] = yi; x2 = x1; x1 = xi; y2 = y1; y1 = yi;
    }
    return y;
  };
  return sec(sec(buf, 0.5412), 1.3066);
}

function lowpass4th(buf, sr, fc) {
  const w0 = (2 * Math.PI * fc) / sr, cos = Math.cos(w0), sin = Math.sin(w0);
  const sec = (x, Q) => {
    const a = sin / (2 * Q), b0 = (1 - cos) / 2, b1 = 1 - cos, b2 = (1 - cos) / 2;
    const a0 = 1 + a, a1 = -2 * cos, a2 = 1 - a;
    const y = new Float32Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i], yi = (b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      y[i] = yi; x2 = x1; x1 = xi; y2 = y1; y1 = yi;
    }
    return y;
  };
  return sec(sec(buf, 0.5412), 1.3066);
}

function synth(partials, len = N, sr = SR, decay = 2) {
  const x = new Float32Array(len);
  for (const p of partials) {
    if (p.f >= sr / 2 - 150) continue;
    const ph = rand() * 2 * Math.PI, w = (2 * Math.PI * p.f) / sr, d = decay * p.n;
    for (let i = 0; i < len; i++) x[i] += p.a * Math.sin(w * i + ph) * Math.exp((-d * i) / sr);
  }
  return x;
}

function normTo(x, peakTarget) {
  let pk = 0;
  for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > pk) pk = a; }
  const g = peakTarget / (pk || 1);
  for (let i = 0; i < x.length; i++) x[i] *= g;
  return x;
}

function addPink(x, snrDb) {
  let ps = 0; for (let i = 0; i < x.length; i++) ps += x[i] * x[i];
  const targetRms = Math.sqrt((ps / x.length) / Math.pow(10, snrDb / 10));
  let b0 = 0, b1 = 0, b2 = 0, pn = 0;
  const nz = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const w = gauss();
    b0 = 0.997 * b0 + w * 0.029; b1 = 0.985 * b1 + w * 0.032; b2 = 0.950 * b2 + w * 0.048;
    const s = b0 + b1 + b2 + w * 0.01; nz[i] = s; pn += s * s;
  }
  const k = targetRms / Math.sqrt(pn / x.length || 1);
  for (let i = 0; i < x.length; i++) x[i] += k * nz[i];
  return x;
}

function addHum(x, sr, baseHz, amp) {
  const harms = [1, 0.55, 0.3, 0.18];
  for (let h = 0; h < harms.length; h++) {
    const f = baseHz * (h + 1), a = amp * harms[h], ph = rand() * 2 * Math.PI;
    for (let i = 0; i < x.length; i++) x[i] += a * Math.sin((2 * Math.PI * f * i) / sr + ph);
  }
  return x;
}

function cwilso(buf, sampleRate) {
  let size = buf.length, rms = 0;
  for (let i = 0; i < size; i++) rms += buf[i] * buf[i];
  if (Math.sqrt(rms / size) < 0.005) return -1;
  let r1 = 0, r2 = size - 1; const thres = Math.min(0.2, Math.sqrt(rms / size) * 0.5);
  for (let i = 0; i < size / 2; i++) if (Math.abs(buf[i]) < thres) { r1 = i; break; }
  for (let i = 1; i < size / 2; i++) if (Math.abs(buf[size - i]) < thres) { r2 = size - i; break; }
  buf = buf.slice(r1, r2); size = buf.length;
  if (size < 64) return -1;
  const c = new Float64Array(size);
  for (let i = 0; i < size; i++) for (let j = 0; j < size - i; j++) c[i] += buf[j] * buf[j + i];
  let d = 0; while (d + 1 < size && c[d] > c[d + 1]) d++;
  let maxval = -1, maxpos = -1;
  for (let i = d; i < size; i++) if (c[i] > maxval) { maxval = c[i]; maxpos = i; }
  if (maxpos <= 0 || maxpos >= size - 1) return -1;
  let T0 = maxpos; const x1 = c[T0 - 1], x2 = c[T0], x3 = c[T0 + 1];
  const a = (x1 + x3 - 2 * x2) / 2, b = (x3 - x1) / 2;
  if (a) T0 = T0 - b / (2 * a);
  return sampleRate / T0;
}

const scenarios = {
  'Close-mic hard clip (guitar/bass)': () => {
    const m = pick(33, 72), f0 = midiHz(m), B = 1.6e-4;
    const parts = []; for (let n = 1; n <= 16; n++) parts.push({ n, f: inharm(f0, n, B), a: (0.6 + 0.7 * rand()) / n });
    const x = normTo(synth(parts), 1.8);
    for (let i = 0; i < x.length; i++) x[i] = Math.max(-1, Math.min(1, x[i]));
    return { f0: inharm(f0, 1, B), sig: x, sr: SR };
  },
  'Harsh phone HPF 320Hz (E1–E3)': () => {
    const m = pick(28, 52), f0 = midiHz(m), B = 2e-4;
    const parts = []; for (let n = 1; n <= 18; n++) parts.push({ n, f: inharm(f0, n, B), a: (0.7 + 0.6 * rand()) / Math.pow(n, 0.9) });
    const x = normTo(highpass4th(synth(parts), SR, 320), 0.35);
    addPink(x, 26);
    return { f0: inharm(f0, 1, B), sig: x, sr: SR };
  },
  '50 Hz mains hum (calibrated Tunewell)': () => {
    const m = pick(28, 68), f0 = midiHz(m), B = 1.5e-4;
    const parts = []; for (let n = 1; n <= 16; n++) parts.push({ n, f: inharm(f0, n, B), a: (0.6 + 0.7 * rand()) / n });
    const x = addHum(normTo(synth(parts), 0.25), SR, 50, 0.05);
    for (let i = 0; i < x.length; i++) x[i] += 0.002 * gauss();
    return { f0: inharm(f0, 1, B), sig: x, sr: SR, humCal: 50 };
  },
  'Pink room noise (SNR 10 dB)': () => {
    const m = pick(36, 80), f0 = midiHz(m), B = 1e-4;
    const parts = []; for (let n = 1; n <= 18; n++) parts.push({ n, f: inharm(f0, n, B), a: (0.6 + 0.7 * rand()) / n });
    const x = addPink(normTo(synth(parts), 0.3), 10);
    return { f0: inharm(f0, 1, B), sig: x, sr: SR };
  },
  'Sympathetic adjacent string (-10 dB)': () => {
    const m = pick(40, 72), f0 = midiHz(m), fS = midiHz(m + 5), B = 1.2e-4;
    const p1 = [], p2 = [];
    for (let n = 1; n <= 14; n++) {
      p1.push({ n, f: inharm(f0, n, B), a: (0.6 + 0.6 * rand()) / n });
      p2.push({ n, f: inharm(fS, n, B), a: (0.316 * (0.6 + 0.6 * rand())) / n });
    }
    return { f0: inharm(f0, 1, B), sig: normTo(synth(p1.concat(p2)), 0.35), sr: SR };
  },
  'Piano unison beating (±1.5¢)': () => {
    const m = pick(36, 88), f0 = midiHz(m);
    const logB = m < 60 ? -3.6 + ((m - 21) / 39) * 0.2 : -3.4 + ((m - 60) / 48) * 1.7, B = 10 ** logB;
    const parts = [];
    const maxN = Math.max(2, Math.min(20, Math.floor(6000 / f0)));
    for (const det of [-1.5, 0, 1.5]) {
      const fd = f0 * Math.pow(2, det / 1200);
      for (let n = 1; n <= maxN; n++) parts.push({ n, f: inharm(fd, n, B), a: 0.33 / Math.pow(n, 1.15) });
    }
    return { f0: inharm(f0, 1, B), sig: normTo(synth(parts, N, SR, 1.5), 0.35), sr: SR };
  },
  'Bluetooth HFP 16 kHz (300–3400 Hz)': () => {
    const sr = 16000, len = 4096;
    const m = pick(40, 76), f0 = midiHz(m), B = 1.2e-4;
    const parts = []; for (let n = 1; n <= 16; n++) parts.push({ n, f: inharm(f0, n, B), a: (0.7 + 0.5 * rand()) / Math.pow(n, 0.9) });
    const x = normTo(lowpass4th(highpass4th(synth(parts, len, sr), sr, 300), sr, 3400), 0.35);
    return { f0: inharm(f0, 1, B), sig: x, sr };
  },
  'High inharmonicity (B=5e-4, low-cut)': () => {
    const m = pick(36, 56), f0 = midiHz(m), B = 5e-4;
    const parts = []; for (let n = 1; n <= 16; n++) parts.push({ n, f: inharm(f0, n, B), a: (n === 1 ? 0.15 : 1) / Math.pow(n, 0.95) });
    const x = normTo(highpass4th(synth(parts), SR, 180), 0.35);
    return { f0: inharm(f0, 1, B), sig: x, sr: SR };
  },
  'Quiet far mic (-40 dBFS)': () => {
    const m = pick(40, 80), f0 = midiHz(m), B = 1e-4;
    const parts = []; for (let n = 1; n <= 14; n++) parts.push({ n, f: inharm(f0, n, B), a: (0.6 + 0.6 * rand()) / n });
    const x = normTo(synth(parts), 0.014);
    for (let i = 0; i < x.length; i++) x[i] += 0.0005 * gauss();
    return { f0: inharm(f0, 1, B), sig: x, sr: SR };
  },
};

const ours48 = new Ours.PitchDetector(N, { minFreq: 27, maxFreq: 4500 });
const oursHum = new Ours.PitchDetector(N, { minFreq: 27, maxFreq: 4500 });
const ambFrames = Array.from({ length: 14 }, () => {
  const f = addHum(new Float32Array(N), SR, 50, 0.05);
  for (let i = 0; i < N; i++) f[i] += 0.002 * gauss();
  return f;
});
oursHum.calibrateAmbient(ambFrames, SR);
const ours16 = new Ours.PitchDetector(4096, { minFreq: 27, maxFreq: 4500 });

const pitchy48 = Pitchy.forFloat32Array(N);
const pitchy16 = Pitchy.forFloat32Array(4096);
const yin48 = YIN({ sampleRate: SR });
const yin16 = YIN({ sampleRate: 16000 });
const mac48 = Macleod({ sampleRate: SR, bufferSize: N });
const mac16 = Macleod({ sampleRate: 16000, bufferSize: 4096 });
const acf48 = ACF2PLUS({ sampleRate: SR });
const acf16 = ACF2PLUS({ sampleRate: 16000 });

const detectors = {
  'Tunewell (ours)': (s, sr, hum) => {
    const det = sr === 16000 ? ours16 : hum ? oursHum : ours48;
    const r = det.detect(s, sr);
    return r.confidence >= 0.86 ? r.freq : 0;
  },
  'pitchy (MPM)': (s, sr) => {
    const [f, c] = (sr === 16000 ? pitchy16 : pitchy48).findPitch(s, sr);
    return c >= 0.9 ? f : 0;
  },
  'pitchfinder YIN': (s, sr) => (sr === 16000 ? yin16 : yin48)(s) || 0,
  'pitchfinder MPM': (s, sr) => {
    const r = (sr === 16000 ? mac16 : mac48)(s);
    return r && r.probability >= 0.9 ? r.freq : 0;
  },
  'pitchfinder ACF2+': (s, sr) => (sr === 16000 ? acf16 : acf48)(s) || 0,
  'cwilso autocorr': (s, sr) => { const f = cwilso(s, sr); return f > 0 && isFinite(f) ? f : 0; },
};

const skipSlow = process.env.FAST === '1';
const f1 = (v) => (isNaN(v) ? '  –  ' : v.toFixed(1).padStart(5));
for (const [cat, gen] of Object.entries(scenarios)) {
  setSeed(4242 + cat.length * 17);
  const sigs = Array.from({ length: TRIALS }, gen);
  console.log(`\n${cat}   (${TRIALS} notes)`);
  console.log('  detector                 correct  wrong  none  median¢  p95¢');
  for (const [name, fn] of Object.entries(detectors)) {
    if (skipSlow && /ACF2|cwilso/.test(name)) continue;
    const errs = []; let miss = 0, gross = 0;
    for (const { f0, sig, sr, humCal } of sigs) {
      const f = fn(sig, sr, !!humCal);
      if (!f || !isFinite(f) || f <= 0) { miss++; continue; }
      const c = 1200 * Math.log2(f / f0);
      if (Math.abs(c) > 50) gross++; else errs.push(Math.abs(c));
    }
    errs.sort((a, b) => a - b);
    const ok = (100 * errs.length) / sigs.length;
    const wr = (100 * gross) / sigs.length;
    const ms = (100 * miss) / sigs.length;
    const med = errs.length ? errs[errs.length >> 1] : NaN;
    const p95 = errs.length ? errs[Math.floor(errs.length * 0.95)] : NaN;
    console.log(`  ${name.padEnd(24)} ${f1(ok)}%  ${f1(wr)}% ${f1(ms)}%  ${f1(med)}  ${f1(p95)}`);
  }
}
