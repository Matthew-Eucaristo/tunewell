/*
 * Tunewell pitch detection. Two stages, no dependencies, DOM-free.
 *
 * 1. Coarse: McLeod Pitch Method (normalized autocorrelation via FFT), with
 *    optional matched-window spectral background & hum subtraction learned
 *    from room calibration. Finds the right note even when a small phone or
 *    laptop mic barely captures the fundamental.
 *
 * 2. Refine: inharmonicity-aware partial fit with local spectral noise floors,
 *    octave verification (up and down), onset tail-windowing, and Tukey-biweight
 *    IRLS robustness against clipping intermodulation, sympathetic strings, and
 *    residual hum. Solves (f_n / n)² = a + b·n² and reports partial 1: sqrt(a+b).
 *
 * Works in browsers (window.Pitch) and Node (module.exports).
 */
(function (root) {
  'use strict';

  function nextPow2(n) { let p = 1; while (p < n) p <<= 1; return p; }

  function medianOf(buf, len) {
    if (len <= 0) return 0;
    const s = buf.subarray(0, len);
    s.sort();
    const mid = len >> 1;
    return len & 1 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
  }

  function FFT(M) {
    this.M = M;
    this.cos = new Float64Array(M / 2);
    this.sin = new Float64Array(M / 2);
    for (let i = 0; i < M / 2; i++) {
      this.cos[i] = Math.cos((-2 * Math.PI * i) / M);
      this.sin[i] = Math.sin((-2 * Math.PI * i) / M);
    }
    this.rev = new Uint32Array(M);
    const bits = Math.log2(M);
    for (let i = 0; i < M; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
  }
  FFT.prototype.run = function (re, im) {
    const M = this.M, rev = this.rev, cs = this.cos, sn = this.sin;
    for (let i = 0; i < M; i++) {
      const j = rev[i];
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= M; len <<= 1) {
      const half = len >> 1, step = M / len;
      for (let i = 0; i < M; i += len) {
        for (let k = 0, w = 0; k < half; k++, w += step) {
          const wr = cs[w], wi = sn[w];
          const a = i + k, b = a + half;
          const br = re[b] * wr - im[b] * wi;
          const bi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - br; im[b] = im[a] - bi;
          re[a] += br; im[a] += bi;
        }
      }
    }
  };

  /**
   * @param {number} size  samples per analysis buffer (power of two recommended)
   * @param {{minFreq?:number, maxFreq?:number, k?:number, refine?:boolean}} [opts]
   */
  function PitchDetector(size, opts) {
    opts = opts || {};
    this.N = size;
    this.minFreq = opts.minFreq || 27;
    this.maxFreq = opts.maxFreq || 4500;
    this.k = opts.k || 0.9;
    this.refineOn = opts.refine !== false;
    this.M = nextPow2(size * 2); // zero padding: linear autocorrelation, 2x spectral interpolation
    this.fft = new FFT(this.M);
    this.x = new Float64Array(size);
    this.re = new Float64Array(this.M);
    this.im = new Float64Array(this.M);
    this.nsdf = new Float64Array(size);
    this.logMag = new Float64Array(this.M / 2);
    this.win = new Float64Array(size);
    const c = (size - 1) / 2, s = size / 7; // Gaussian, ~-54 dB at the edges
    for (let i = 0; i < size; i++) this.win[i] = Math.exp(-0.5 * ((i - c) / s) ** 2);
    // Tail-focused Gaussian window for fresh pluck onsets in the second half of the buffer
    this.halfWin = new Float64Array(size);
    const hStart = size >> 1, hLen = size - hStart, hc = hStart + (hLen - 1) / 2, hs = hLen / 7;
    for (let i = hStart; i < size; i++) this.halfWin[i] = Math.exp(-0.5 * ((i - hc) / hs) ** 2);
    this.floorTmp = new Float64Array(1024);
    this.localTmp = new Float64Array(48);
    this.errTmp = new Float64Array(48);
    this.lastMaxTau = 0;
    this.clearCalibration();
  }

  /** Clear any learned ambient room/hum calibration profile. */
  PitchDetector.prototype.clearCalibration = function () {
    this.bgRms = 0;
    this.bgPower = null;
    this.bgLogMag = null;
    this.bgNotchMask = null;
    this.humFreqs = [];
  };

  /**
   * Learn stationary room noise and narrowband hum (e.g. 50/60 Hz mains, AC drone).
   * @param {Array<Float32Array|Float64Array|number[]>} frames  silence/ambient frames of length N
   * @param {number} sampleRate
   * @returns {{rms:number, noiseDb:number, humFreqs:number[], lowBandDb:number, highBandDb:number}|null}
   */
  PitchDetector.prototype.calibrateAmbient = function (frames, sampleRate) {
    const N = this.N, M = this.M, half = M >> 1;
    const valid = [];
    for (let f = 0; f < frames.length; f++) {
      if (frames[f] && frames[f].length === N) valid.push(frames[f]);
    }
    if (!valid.length) return null;

    const F = valid.length;
    const rmsArr = new Float64Array(F);
    const pStore = new Float64Array(F * (half + 1));
    const lStore = new Float64Array(F * half);
    const re = this.re, im = this.im, x = this.x, win = this.win;

    for (let f = 0; f < F; f++) {
      const inp = valid[f];
      let mean = 0;
      for (let i = 0; i < N; i++) mean += inp[i];
      mean /= N;
      let sumsq = 0;
      for (let i = 0; i < N; i++) { const v = inp[i] - mean; x[i] = v; sumsq += v * v; }
      rmsArr[f] = Math.sqrt(sumsq / N);

      // Unwindowed FFT power spectrum (matched to Stage 1 MPM)
      re.fill(0); im.fill(0); re.set(x);
      this.fft.run(re, im);
      const pOff = f * (half + 1);
      for (let k = 0; k <= half; k++) pStore[pOff + k] = re[k] * re[k] + im[k] * im[k];

      // Gaussian-windowed FFT log-magnitude (matched to Stage 2 _refine)
      re.fill(0); im.fill(0);
      for (let i = 0; i < N; i++) re[i] = x[i] * win[i];
      this.fft.run(re, im);
      const lOff = f * half;
      for (let k = 0; k < half; k++) {
        lStore[lOff + k] = 0.5 * Math.log(re[k] * re[k] + im[k] * im[k] + 1e-30);
      }
    }

    const tmp = new Float64Array(F);
    const bgPower = new Float64Array(half + 1);
    const bgLogMag = new Float64Array(half);
    for (let k = 0; k <= half; k++) {
      for (let f = 0; f < F; f++) tmp[f] = pStore[f * (half + 1) + k];
      bgPower[k] = medianOf(tmp, F);
    }
    for (let k = 0; k < half; k++) {
      for (let f = 0; f < F; f++) tmp[f] = lStore[f * half + k];
      bgLogMag[k] = medianOf(tmp, F);
    }

    // Detect stationary narrowband tonal hum peaks (>= +9 dB above local neighborhood median)
    const binHz = sampleRate / M;
    const kMin = Math.max(4, Math.floor(25 / binHz));
    const kMax = Math.min(half - 5, Math.ceil(4000 / binHz));
    const mask = new Uint8Array(half);
    const peaks = [];
    const ltmp = this.localTmp;
    for (let k = kMin; k <= kMax; k++) {
      const v = bgLogMag[k];
      if (v < bgLogMag[k - 1] || v < bgLogMag[k + 1]) continue;
      let cnt = 0;
      for (let j = k - 20; j <= k - 4 && cnt < ltmp.length; j += 2) {
        if (j >= 1) ltmp[cnt++] = bgLogMag[j];
      }
      for (let j = k + 4; j <= k + 20 && cnt < ltmp.length; j += 2) {
        if (j < half) ltmp[cnt++] = bgLogMag[j];
      }
      if (cnt < 6) continue;
      const loc = medianOf(ltmp, cnt);
      const excess = v - loc;
      if (excess >= 1.036 /* ~9 dB in natural log mag */) {
        const a = Math.max(0, k - 2), b = Math.min(half - 1, k + 2);
        for (let m = a; m <= b; m++) mask[m] = 1;
        // Refine peak frequency with parabolic fit
        const la = bgLogMag[k - 1], lc = bgLogMag[k + 1], d = la - 2 * v + lc;
        const p = d !== 0 ? Math.max(-1, Math.min(1, (0.5 * (la - lc)) / d)) : 0;
        peaks.push({ freq: (k + p) * binHz, excess });
      }
    }
    // Keep strongest separated hum peaks (merge within 12 Hz, cap at 12)
    peaks.sort((a, b) => b.excess - a.excess);
    const kept = [];
    for (let i = 0; i < peaks.length && kept.length < 12; i++) {
      let dup = false;
      for (let j = 0; j < kept.length; j++) {
        if (Math.abs(kept[j] - peaks[i].freq) < 12) { dup = true; break; }
      }
      if (!dup) kept.push(Math.round(peaks[i].freq * 10) / 10);
    }
    kept.sort((a, b) => a - b);

    // Band power summary (40–250 Hz vs 1000–4000 Hz)
    const bandDb = (f0, f1) => {
      const a = Math.max(1, Math.floor(f0 / binHz)), b = Math.min(half - 1, Math.ceil(f1 / binHz));
      if (b < a) return -120;
      let sum = 0;
      for (let k = a; k <= b; k++) sum += bgPower[k];
      const avg = sum / ((b - a + 1) * N * M);
      return 10 * Math.log10(Math.max(avg, 1e-14));
    };

    const bgRms = medianOf(rmsArr, F);
    this.bgRms = bgRms;
    this.bgPower = bgPower;
    this.bgLogMag = bgLogMag;
    this.bgNotchMask = mask;
    this.humFreqs = kept;

    return {
      rms: bgRms,
      noiseDb: 20 * Math.log10(Math.max(bgRms, 1e-7)),
      humFreqs: kept.slice(),
      lowBandDb: bandDb(40, 250),
      highBandDb: bandDb(1000, 4000),
    };
  };

  /**
   * @returns {{freq:number, clarity:number, confidence:number, rms:number, coarse:number, B:number, partials:number, peak:number, clipRatio:number, residualCents:number, onset:boolean, octaveFixed:number}}
   */
  PitchDetector.prototype.detect = function (input, sampleRate) {
    const N = this.N, M = this.M, x = this.x, re = this.re, im = this.im, nsdf = this.nsdf;
    const half = M >> 1;
    let mean = 0, peak = 0, clipped = 0;
    for (let i = 0; i < N; i++) {
      const v = input[i];
      mean += v;
      const av = v < 0 ? -v : v;
      if (av > peak) peak = av;
      if (av >= 0.985) clipped++;
    }
    mean /= N;
    const clipRatio = clipped / N;
    const hSplit = N >> 1;
    let sumsq1 = 0, sumsq2 = 0;
    for (let i = 0; i < hSplit; i++) { const v = input[i] - mean; x[i] = v; sumsq1 += v * v; }
    for (let i = hSplit; i < N; i++) { const v = input[i] - mean; x[i] = v; sumsq2 += v * v; }
    const sumsq = sumsq1 + sumsq2;
    const rms = Math.sqrt(sumsq / N);
    const rms1 = Math.sqrt(sumsq1 / hSplit);
    const rms2 = Math.sqrt(sumsq2 / (N - hSplit));
    const onset = rms2 > rms1 * 2.5 && rms2 > 0.002;

    const none = () => ({
      freq: 0, clarity: 0, confidence: 0, rms, coarse: 0, B: 0, partials: 0,
      peak, clipRatio, residualCents: 0, onset, octaveFixed: 0,
    });
    if (sumsq === 0) return none();

    // ---- Stage 1: MPM ----
    re.fill(0); im.fill(0); re.set(x);
    this.fft.run(re, im);
    const bgPower = this.bgPower;
    let denomRatio = 1;
    if (bgPower) {
      const mask = this.bgNotchMask;
      let pSum = 0;
      for (let k = 0; k <= half; k++) {
        const p = re[k] * re[k] + im[k] * im[k];
        const bg = bgPower[k];
        let clean = p;
        // Only subtract when signal is within 12 dB of calibrated noise so loud notes on 50/60 Hz survive
        if (bg > 0 && p < bg * 16) {
          const alpha = (k < half && mask[k]) ? 3.0 : 1.5;
          clean = p - alpha * bg;
          if (clean < 0) clean = 0;
        }
        re[k] = clean; im[k] = 0;
        if (k > 0 && k < half) { re[M - k] = clean; im[M - k] = 0; pSum += 2 * clean; }
        else pSum += clean;
      }
      const sumsqClean = pSum / M;
      if (sumsqClean <= 0.05 * sumsq) return none();
      denomRatio = sumsqClean / sumsq;
    } else {
      for (let i = 0; i < M; i++) { re[i] = re[i] * re[i] + im[i] * im[i]; im[i] = 0; }
    }
    this.fft.run(re, im); // power spectrum is real & even: forward FFT == M * inverse
    const scale = 1 / M;

    const maxTau = Math.min(N >> 1, Math.floor(sampleRate / this.minFreq) + 1);
    const minTau = Math.max(2, Math.floor(sampleRate / this.maxFreq));
    this.lastMaxTau = maxTau;
    let m = 2 * sumsq;
    nsdf[0] = 1;
    for (let tau = 1; tau <= maxTau; tau++) {
      m -= x[tau - 1] * x[tau - 1] + x[N - tau] * x[N - tau];
      const denom = m * denomRatio;
      let val = denom > 1e-12 ? (2 * re[tau] * scale) / denom : 0;
      if (val > 1) val = 1; else if (val < -1) val = -1;
      nsdf[tau] = val;
    }
    const peaks = [];
    let tau = 1;
    while (tau < maxTau && nsdf[tau] > 0) tau++;
    let inLobe = false, best = -1, bestVal = -Infinity;
    for (; tau < maxTau; tau++) {
      const v = nsdf[tau];
      if (v > 0) {
        if (!inLobe) { inLobe = true; best = -1; bestVal = -Infinity; }
        if (v > bestVal) { bestVal = v; best = tau; }
      } else if (inLobe) {
        inLobe = false;
        if (best >= minTau) peaks.push(best);
      }
    }
    if (inLobe && best >= minTau && best < maxTau - 1) peaks.push(best);
    if (!peaks.length) return none();

    // Compare peaks by interpolated height for very short periods (e.g. C8 ~11 samples).
    const interp = (t) => {
      const a = nsdf[t - 1], b = nsdf[t], c = nsdf[t + 1], den = a - 2 * b + c;
      if (den >= 0) return { t, v: b };
      const d = (0.5 * (a - c)) / den;
      return { t: t + d, v: b - 0.25 * (a - c) * d };
    };
    const ip = peaks.map(interp);
    let nmax = 0;
    for (const p of ip) if (p.v > nmax) nmax = p.v;
    let chosenP = ip[0];
    for (const p of ip) { if (p.v >= this.k * nmax) { chosenP = p; break; } }
    const coarse = sampleRate / chosenP.t;
    const clarity = Math.min(1, Math.max(0, chosenP.v));

    const out = {
      freq: coarse, clarity, confidence: clarity, rms, coarse, B: 0, partials: 0,
      peak, clipRatio, residualCents: 0, onset, octaveFixed: 0,
    };
    if (this.refineOn && clarity > 0.5) this._refine(sampleRate, coarse, out);
    return out;
  };

  // ---- Stage 2: partial fit with local floors, octave checks & IRLS ----
  PitchDetector.prototype._refine = function (sr, f0c, out) {
    const N = this.N, M = this.M, re = this.re, im = this.im, x = this.x, L = this.logMag;
    const useHalfWin = out.onset && f0c > 75;
    const win = useHalfWin ? this.halfWin : this.win;
    re.fill(0); im.fill(0);
    for (let i = 0; i < N; i++) re[i] = x[i] * win[i];
    this.fft.run(re, im);

    const binHz = sr / M, half = M >> 1;
    const fTop = Math.min(sr * 0.45, 8000);
    const kTop = Math.min(half - 2, Math.floor(fTop / binHz));
    let peakL = -Infinity;
    const kLo = Math.max(1, Math.floor((0.45 * f0c) / binHz));
    for (let k = 1; k <= kTop; k++) {
      const v = 0.5 * Math.log(re[k] * re[k] + im[k] * im[k] + 1e-30);
      L[k] = v;
      if (k >= kLo && v > peakL) peakL = v;
    }

    // Global median floor as fallback for very narrow neighborhoods
    const step = Math.max(1, Math.floor(kTop / this.floorTmp.length));
    let gCnt = 0;
    for (let k = 1; k <= kTop && gCnt < this.floorTmp.length; k += step) this.floorTmp[gCnt++] = L[k];
    const globalFloorL = medianOf(this.floorTmp, gCnt);
    const peakMinL = peakL - 7.2; // ~-62 dB below loudest partial

    const bgLogMag = (!useHalfWin && this.bgLogMag) ? this.bgLogMag : null;
    const bgNotchMask = (!useHalfWin && this.bgNotchMask) ? this.bgNotchMask : null;
    const localTmp = this.localTmp;
    const errTmp = this.errTmp;
    const clipDown = out.clipRatio > 0.01;

    const localFloor = (k0, k1, f0Try, kb) => {
      const gap = f0Try / binHz;
      if (gap < 20) {
        // Closely spaced low-note partials (e.g. A0/B0): sample the inter-harmonic
        // valleys around kb and take the 25th percentile to avoid Gaussian skirt bleed.
        const lo = Math.max(1, Math.round(kb - Math.max(20, 2.5 * gap)));
        const hi = Math.min(kTop, Math.round(kb + Math.max(20, 2.5 * gap)));
        let cnt = 0;
        for (let k = lo; k <= hi && cnt < localTmp.length; k += 2) {
          if (k >= k0 && k <= k1) continue;
          localTmp[cnt++] = L[k];
        }
        if (cnt < 4) return globalFloorL;
        const s = localTmp.subarray(0, cnt);
        s.sort();
        const q = s[Math.max(0, (cnt >> 2) - 1)];
        return Math.min(q, globalFloorL + 1.5);
      }
      const loOff = Math.max(5, Math.round(0.28 * gap));
      const hiOff = Math.min(44, Math.max(loOff + 6, Math.round(0.72 * gap)));
      const lStart = Math.max(1, kb - hiOff), lEnd = Math.max(1, kb - loOff);
      const rStart = Math.min(kTop, kb + loOff), rEnd = Math.min(kTop, kb + hiOff);
      const lStep = Math.max(1, Math.floor((lEnd - lStart + 1) / 16));
      const rStep = Math.max(1, Math.floor((rEnd - rStart + 1) / 16));
      let cnt = 0;
      for (let k = lStart; k <= lEnd && cnt < 24; k += lStep) localTmp[cnt++] = L[k];
      for (let k = rStart; k <= rEnd && cnt < 48; k += rStep) localTmp[cnt++] = L[k];
      return cnt >= 4 ? medianOf(localTmp, cnt) : globalFloorL;
    };

    const collectPartials = (f0Try) => {
      const ns = [], fs = [], w0s = [], snrs = [], amps = [];
      let f0 = f0Try, B = 0;
      const nMax = Math.min(40, Math.floor(fTop / f0Try));
      const tightLow = f0Try / binHz < 20;
      const minSnr = tightLow ? 1.5 : 2.0;
      let misses = 0, oddCount = 0, evenCount = 0, oddMaxAmp = -Infinity, evenMaxAmp = -Infinity, maxSnr = 0;
      for (let n = 1; n <= nMax; n++) {
        const pred = n * f0 * Math.sqrt(1 + B * n * n);
        if (pred >= fTop) break;
        const span = Math.max(2, (0.12 * f0Try) / binHz);
        const k0 = Math.max(2, Math.round(pred / binHz - span));
        const k1 = Math.min(kTop - 1, Math.round(pred / binHz + span));
        let kb = -1, vb = -Infinity;
        for (let k = k0; k <= k1; k++) if (L[k] > vb) { vb = L[k]; kb = k; }
        if (kb <= k0 || kb >= k1 || vb < peakMinL || L[kb - 1] > vb || L[kb + 1] > vb) {
          if (++misses > 6 && ns.length >= 3) break;
          continue;
        }
        let lf = localFloor(k0, k1, f0Try, kb);
        if (bgLogMag) {
          const bg = bgLogMag[kb];
          if (bg > lf) lf = bg;
          if (bgNotchMask && bgNotchMask[kb] && vb < bg + 1.15 /* +10 dB over calibrated hum */) {
            if (++misses > 6 && ns.length >= 3) break;
            continue;
          }
        }
        const snr = vb - lf;
        if (snr < minSnr) {
          if (++misses > 6 && ns.length >= 3) break;
          continue;
        }
        const la = L[kb - 1], lc = L[kb + 1], d = la - 2 * vb + lc;
        const p = d !== 0 ? (0.5 * (la - lc)) / d : 0;
        if (Math.abs(p) > 1) continue;
        const fn = (kb + p) * binHz, amp = vb - 0.25 * (la - lc) * p;
        const clipFactor = (clipDown && n > 8) ? 0.25 : 1.0;
        ns.push(n); fs.push(fn); amps.push(amp); snrs.push(snr);
        w0s.push(n * n * Math.exp(2 * Math.min(snr, 5.5)) * clipFactor);
        if (snr > maxSnr) maxSnr = snr;
        if (n & 1) { oddCount++; if (amp > oddMaxAmp) oddMaxAmp = amp; }
        else { evenCount++; if (amp > evenMaxAmp) evenMaxAmp = amp; }
        if (ns.length >= 3) {
          const rf = fit(ns, fs, w0s, ns.length >= 4);
          if (rf) { f0 = rf.f0; B = rf.B; }
        } else {
          f0 = fn / n;
        }
      }
      return { ns, fs, w0s, snrs, amps, oddCount, evenCount, oddMaxAmp, evenMaxAmp, maxSnr };
    };

    const solve = (col) => {
      const { ns, fs, w0s, amps } = col;
      if (!ns.length) return null;
      const withB = ns.length >= 4 && ns[ns.length - 1] - ns[0] >= 3;
      if (ns[0] === 1 && ns.length < 4) {
        return { f0: fs[0], a: fs[0] * fs[0], B: 0, inliers: 1, residualCents: 0, nEff: 1 };
      }
      if (ns.length < 2) return null;
      let r = fit(ns, fs, w0s, withB);
      if (!r) return null;
      let ws = w0s;
      // Tukey biweight IRLS (2 iterations) to reject outlier partials from clipping, hum, or sympathetic strings
      if (withB) {
        const wWork = w0s.slice();
        for (let iter = 0; iter < 2; iter++) {
          const fIdeal = Math.sqrt(r.a);
          let ec = 0;
          for (let i = 0; i < ns.length && ec < errTmp.length; i++) {
            const pred = ns[i] * fIdeal * Math.sqrt(1 + r.B * ns[i] * ns[i]);
            errTmp[ec++] = Math.abs(1200 * Math.log2(fs[i] / pred));
          }
          const medAbs = medianOf(errTmp, ec);
          const mad = Math.min(6.0, Math.max(0.5, medAbs * 1.4826));
          const c = 4.685 * mad;
          let surv = 0, firstIn = -1, lastIn = -1;
          for (let i = 0; i < ns.length; i++) {
            const pred = ns[i] * fIdeal * Math.sqrt(1 + r.B * ns[i] * ns[i]);
            const u = (1200 * Math.log2(fs[i] / pred)) / c;
            const tu = Math.abs(u) < 1 ? (1 - u * u) * (1 - u * u) : 0;
            wWork[i] = w0s[i] * tu;
            if (wWork[i] > 0) {
              surv++;
              if (firstIn < 0) firstIn = ns[i];
              lastIn = ns[i];
            }
          }
          if (surv < 3 || lastIn - firstIn < 2) break;
          const rNext = fit(ns, fs, wWork, surv >= 4 && lastIn - firstIn >= 3);
          if (!rNext) break;
          r = rNext;
          ws = wWork;
        }
      }
      const fIdeal = Math.sqrt(r.a);
      let inliers = 0, ec = 0, wAmpSum = 0, wNSum = 0;
      for (let i = 0; i < ns.length; i++) {
        if (ws[i] <= 0) continue;
        inliers++;
        const pred = ns[i] * fIdeal * Math.sqrt(1 + r.B * ns[i] * ns[i]);
        if (ec < errTmp.length) errTmp[ec++] = Math.abs(1200 * Math.log2(fs[i] / pred));
        const ampLin = Math.exp(Math.max(-20, amps[i] - peakL));
        wAmpSum += ampLin;
        wNSum += ampLin * ns[i];
      }
      const residualCents = ec > 0 ? medianOf(errTmp, ec) : 0;
      const nEff = wAmpSum > 0 ? Math.min(12, Math.max(1, wNSum / wAmpSum)) : 1;
      return { f0: r.f0, a: r.a, B: r.B, inliers, residualCents, nEff };
    };

    let col = collectPartials(f0c);
    let r = solve(col);
    let f0Check = f0c;
    let octaveFixed = 0;

    // Subharmonic ghost / sympathetic-string fix:
    // Two strings ringing together (e.g. E2 + soft A2 at -10 dB) make MPM lock onto
    // their common subharmonic (f0/2, f0/3, f0/4, f0/5). When >=82% of the detected
    // partial power lies on multiples of m (and non-multiples are >=6 dB quieter than
    // the strongest multiple), the true played fundamental is m * f0c.
    if (!octaveFixed && col.ns.length >= 3) {
      let eTotal = 0;
      const ePow = new Float64Array(col.ns.length);
      for (let i = 0; i < col.ns.length; i++) {
        const ep = Math.exp(2 * Math.max(-20, col.amps[i] - peakL));
        ePow[i] = ep;
        eTotal += ep;
      }
      if (eTotal > 0) {
        let bestM = 0, bestFrac = 0;
        for (let m = 2; m <= 5; m++) {
          if (m * f0c > this.maxFreq) break;
          let eOn = 0, onCnt = 0, maxOn = -Infinity, maxOff = -Infinity;
          for (let i = 0; i < col.ns.length; i++) {
            const a = col.amps[i];
            if (col.ns[i] % m === 0) { eOn += ePow[i]; onCnt++; if (a > maxOn) maxOn = a; }
            else if (a > maxOff) maxOff = a;
          }
          const frac = eOn / eTotal;
          // m=2 also requires energy to concentrate on multiples of 2 or 3 (3:2 fifth ghost),
          // so real single notes with strong even harmonics & weak fundamental (which keep 5, 7, ...) never jump.
          if (m === 2) {
            let e23 = 0;
            for (let i = 0; i < col.ns.length; i++) {
              if (col.ns[i] % 2 === 0 || col.ns[i] % 3 === 0) e23 += ePow[i];
            }
            if (e23 / eTotal < 0.97) continue;
          }
          const reqFrac = m === 2 ? 0.85 : 0.82;
          const reqGap = m === 2 ? 0.8 : 0.7;
          if (onCnt >= 3 && frac >= reqFrac && maxOff < maxOn - reqGap && frac > bestFrac) {
            bestFrac = frac;
            bestM = m;
          }
        }
        if (bestM > 0) {
          const colSub = collectPartials(bestM * f0c);
          const rSub = solve(colSub);
          if (rSub && rSub.inliers >= 3 && rSub.residualCents <= 3.5) {
            col = colSub; r = rSub; f0Check = bestM * f0c; octaveFixed = bestM - 1;
          }
        }
      }
    }

    // Octave-down fix: if only even partials exist (or odd partials are ~24 dB weaker), true f0 is 2*f0c
    if (!octaveFixed && (col.oddCount === 0 || col.oddMaxAmp < col.evenMaxAmp - 2.8) && col.evenCount >= 2 && 2 * f0c <= this.maxFreq) {
      const colUp = collectPartials(2 * f0c);
      const rUp = solve(colUp);
      if (rUp && rUp.inliers >= 2 && colUp.oddCount >= 1 && rUp.residualCents <= (r ? Math.max(3.5, r.residualCents + 0.5) : 3.5)) {
        col = colUp; r = rUp; f0Check = 2 * f0c; octaveFixed = 1;
      }
    }

    // Octave-up fix: check for missing odd subharmonics (1.5, 2.5, 3.5, 4.5 * f0c) + MPM support
    if (!octaveFixed && f0c * 0.5 >= this.minFreq) {
      const tauHalf = Math.round(sr / (f0c * 0.5));
      if (tauHalf > 1 && tauHalf < this.lastMaxTau && this.nsdf[tauHalf] >= 0.65 * out.clarity) {
        let subHits = 0;
        const span = Math.max(2, (0.08 * f0c) / binHz);
        for (let m = 3; m <= 9; m += 2) {
          const pred = (m * 0.5) * f0c;
          if (pred >= fTop) break;
          const k0 = Math.max(2, Math.round(pred / binHz - span));
          const k1 = Math.min(kTop - 1, Math.round(pred / binHz + span));
          let kb = -1, vb = -Infinity;
          for (let k = k0; k <= k1; k++) if (L[k] > vb) { vb = L[k]; kb = k; }
          if (kb <= k0 || kb >= k1 || L[kb - 1] > vb || L[kb + 1] > vb) continue;
          if (vb < peakL - 2.53 /* -22 dB */) continue;
          const lf = localFloor(k0, k1, f0c * 0.5, kb);
          if (bgNotchMask && bgNotchMask[kb] && vb < bgLogMag[kb] + 1.15) continue;
          if (vb - lf >= 1.85 /* ~+16 dB */) subHits++;
        }
        if (subHits >= 2) {
          const colDn = collectPartials(f0c * 0.5);
          const rDn = solve(colDn);
          if (rDn && rDn.inliers >= 4 && colDn.oddCount >= 2 && rDn.residualCents < 2.5) {
            col = colDn; r = rDn; f0Check = f0c * 0.5; octaveFixed = -1;
          }
        }
      }
    }

    if (!r) return;

    // Trust refinement if it agrees directly with MPM (<=45¢), or matches the inharmonicity-shifted
    // effective period that MPM actually locks onto when the fundamental is heavily attenuated.
    const directErr = Math.abs(1200 * Math.log2(r.f0 / f0Check));
    const fMpmPred = r.f0 * Math.sqrt((1 + r.B * r.nEff * r.nEff) / (1 + r.B));
    const mpmShiftErr = Math.abs(1200 * Math.log2(fMpmPred / f0Check));
    if (directErr > 45 && !(mpmShiftErr <= 35 && r.inliers >= 4 && r.residualCents < 3.0)) return;

    out.freq = r.f0;
    out.B = r.B;
    out.partials = r.inliers;
    out.residualCents = r.residualCents;
    out.octaveFixed = octaveFixed;

    if (r.inliers >= 3 && r.residualCents < 2.5 && out.clarity >= 0.65 && col.maxSnr >= 2.3) {
      const fitConf = Math.min(0.99, 0.72 + 0.04 * Math.min(r.inliers, 6) + (2.5 - r.residualCents) * 0.02);
      if (fitConf > out.confidence) out.confidence = fitConf;
    }
  };

  // Weighted least squares of y = (f_n/n)^2 against u = n^2: y = a + b u, B = b/a.
  // Returned f0 is the first partial, sqrt(a + b): the fundamental a tuner should show.
  function fit(ns, fs, ws, withB) {
    let sw = 0, su = 0, sy = 0, suu = 0, suy = 0;
    for (let i = 0; i < ns.length; i++) {
      const w = ws[i];
      if (!(w > 0)) continue;
      const n = ns[i], u = n * n, y = (fs[i] / n) ** 2;
      sw += w; su += w * u; sy += w * y; suu += w * u * u; suy += w * u * y;
    }
    if (sw <= 0) return null;
    let a = sy / sw, b = 0;
    if (withB) {
      const det = sw * suu - su * su;
      if (det > 0) {
        const bb = (sw * suy - su * sy) / det;
        if (bb > 0) { b = bb; a = (sy - b * su) / sw; }
      }
    }
    if (!(a > 0)) return null;
    return { f0: Math.sqrt(a + b), a, B: Math.min(0.05, b / a) };
  }

  const NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
  const FLAT_NAMES = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];
  function freqToMidi(freq, a4) { return 69 + 12 * Math.log2(freq / (a4 || 440)); }
  function midiToFreq(midi, a4) { return (a4 || 440) * Math.pow(2, (midi - 69) / 12); }
  function midiName(midi, flats) {
    const n = Math.round(midi);
    const tbl = flats ? FLAT_NAMES : NAMES;
    return { name: tbl[((n % 12) + 12) % 12], octave: Math.floor(n / 12) - 1 };
  }
  /** "E2" -> 40, "Eb3"/"E♭3" -> 51 */
  function parseNote(s) {
    const m = /^([A-G])([#♯b♭]?)(-?\d)$/.exec(s);
    if (!m) throw new Error('Bad note ' + s);
    const base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1]];
    const acc = m[2] === '#' || m[2] === '♯' ? 1 : m[2] === 'b' || m[2] === '♭' ? -1 : 0;
    return (parseInt(m[3], 10) + 1) * 12 + base + acc;
  }

  const api = { PitchDetector, freqToMidi, midiToFreq, midiName, parseNote, NAMES, FLAT_NAMES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Pitch = api;
})(typeof self !== 'undefined' ? self : this);
