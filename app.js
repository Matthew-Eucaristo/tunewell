/* Tunewell — cross-platform UI, raw mic capture, room/A4 auto-calibration, strobe & reference tone. */
(function () {
  'use strict';
  const { PitchDetector, freqToMidi, midiToFreq, midiName, parseNote } = window.Pitch;

  const PRESETS = {
    chromatic:   { group: 'Any instrument',      label: 'Chromatic',                strings: [] },
    piano:       { group: 'Any instrument',      label: 'Piano (A0–C8)',            strings: [] },
    guitar:      { group: 'Guitar',              label: 'Guitar · Standard',        strings: ['E2', 'A2', 'D3', 'G3', 'B3', 'E4'] },
    guitarDropD: { group: 'Guitar',              label: 'Guitar · Drop D',          strings: ['D2', 'A2', 'D3', 'G3', 'B3', 'E4'] },
    guitarDropC: { group: 'Guitar',              label: 'Guitar · Drop C',          strings: ['C2', 'G2', 'C3', 'F3', 'A3', 'D4'] },
    guitarDStd:  { group: 'Guitar',              label: 'Guitar · D Standard',      strings: ['D2', 'G2', 'C3', 'F3', 'A3', 'D4'] },
    guitarEb:    { group: 'Guitar',              label: 'Guitar · Half step down',  strings: ['Eb2', 'Ab2', 'Db3', 'Gb3', 'Bb3', 'Eb4'] },
    guitarOpenG: { group: 'Guitar',              label: 'Guitar · Open G',          strings: ['D2', 'G2', 'D3', 'G3', 'B3', 'D4'] },
    guitarOpenD: { group: 'Guitar',              label: 'Guitar · Open D',          strings: ['D2', 'A2', 'D3', 'F#3', 'A3', 'D4'] },
    guitarDADGAD:{ group: 'Guitar',              label: 'Guitar · DADGAD',          strings: ['D2', 'A2', 'D3', 'G3', 'A3', 'D4'] },
    guitar7:     { group: 'Guitar',              label: 'Guitar · 7 string',        strings: ['B1', 'E2', 'A2', 'D3', 'G3', 'B3', 'E4'] },
    bass:        { group: 'Bass',                label: 'Bass · 4 string',          strings: ['E1', 'A1', 'D2', 'G2'] },
    bassDropD:   { group: 'Bass',                label: 'Bass · Drop D',            strings: ['D1', 'A1', 'D2', 'G2'] },
    bass5:       { group: 'Bass',                label: 'Bass · 5 string',          strings: ['B0', 'E1', 'A1', 'D2', 'G2'] },
    violin:      { group: 'Orchestral strings',  label: 'Violin',                   strings: ['G3', 'D4', 'A4', 'E5'] },
    viola:       { group: 'Orchestral strings',  label: 'Viola',                    strings: ['C3', 'G3', 'D4', 'A4'] },
    cello:       { group: 'Orchestral strings',  label: 'Cello',                    strings: ['C2', 'G2', 'D3', 'A3'] },
    doubleBass:  { group: 'Orchestral strings',  label: 'Double bass',              strings: ['E1', 'A1', 'D2', 'G2'] },
    ukulele:     { group: 'Folk',                label: 'Ukulele · GCEA',           strings: ['G4', 'C4', 'E4', 'A4'] },
    ukuleleLowG: { group: 'Folk',                label: 'Ukulele · Low G',          strings: ['G3', 'C4', 'E4', 'A4'] },
    ukuleleBari: { group: 'Folk',                label: 'Ukulele · Baritone',       strings: ['D3', 'G3', 'B3', 'E4'] },
    mandolin:    { group: 'Folk',                label: 'Mandolin',                 strings: ['G3', 'D4', 'A4', 'E5'] },
    banjo:       { group: 'Folk',                label: 'Banjo · Open G',           strings: ['G4', 'D3', 'G3', 'B3', 'D4'] },
  };

  const MIN_CONFIDENCE = 0.86;
  const DETECT_INTERVAL_MS = 28; // ~35 Hz detection saves mobile battery while rendering at 60/120 Hz
  const HOLD_MS = 1500;
  const TRACE_LEN = 240;
  const DONE_HOLD_MS = 600;
  const CLIP_THRESH = 0.015;
  const CLIP_HOLD_MS = 200;
  const CAL_FRAMES_TARGET = 35;
  const A4_MIN = 415, A4_MAX = 466;
  // 1€ filter (Casiez et al. 2012): steady on held notes, zero lag on peg turns.
  const MIN_CUTOFF = 1.0, BETA = 0.05, D_CUTOFF = 1.0;

  const $ = (id) => document.getElementById(id);
  const app = $('app'), noteEl = $('note'), centsEl = $('cents'), hzEl = $('hz'), statusEl = $('status');
  const meterEl = $('meter'), zoneEl = $('zone'), strobeCanvas = $('strobe'), sctx = strobeCanvas.getContext('2d');
  const needle = $('needle'), stringsEl = $('strings'), startBtn = $('start'), resumeBtn = $('resume'), ctaRow = $('ctaRow');
  const msg = $('msg'), diag = $('diag'), presetSel = $('preset'), refVal = $('refVal'), levelEl = $('level'), levelWrap = $('levelWrap');
  const hint = $('hint'), toneModeBtn = $('toneMode'), clearDoneBtn = $('clearDone');
  const capoBadge = $('capoBadge'), calBadge = $('calBadge'), clipBadge = $('clipBadge');
  const micSelect = $('micSelect'), micRate = $('micRate');
  const calRoomBtn = $('calRoomBtn'), calClearBtn = $('calClearBtn'), calState = $('calState'), calNote = $('calNote');
  const calProgWrap = $('calProgWrap'), calProg = $('calProg');
  const matchA4Btn = $('matchA4Btn'), a4ResetBtn = $('a4ResetBtn'), a4Detail = $('a4Detail'), a4Note = $('a4Note');
  const capoVal = $('capoVal'), toolsSummary = $('toolsSummary'), hapticBtn = $('hapticBtn');

  const store = {
    get(k, d) { try { const v = localStorage.getItem('tunewell.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('tunewell.' + k, JSON.stringify(v)); } catch (e) { /* unavailable */ } },
  };

  let presetKey = PRESETS[store.get('preset', 'guitar')] ? store.get('preset', 'guitar') : 'guitar';
  let a4 = Math.min(A4_MAX, Math.max(A4_MIN, Math.round(Number(store.get('a4', 440)) * 10) / 10));
  let tol = [1, 3, 5].includes(store.get('tol', 3)) ? store.get('tol', 3) : 3;
  let meterMode = ['both', 'needle', 'strobe'].includes(store.get('meter', 'both')) ? store.get('meter', 'both') : 'both';
  let accMode = ['auto', 'sharp', 'flat'].includes(store.get('acc', 'auto')) ? store.get('acc', 'auto') : 'auto';
  let themeMode = ['auto', 'light', 'dark'].includes(store.get('theme', 'auto')) ? store.get('theme', 'auto') : 'auto';
  let capo = Math.max(-12, Math.min(12, parseInt(store.get('capo', 0), 10) || 0));
  let deviceId = store.get('micId', '') || '';
  let hapticOn = store.get('haptic', true) !== false;
  let toneMode = false;

  let locked = null;
  let strings = [];       // transposed MIDI numbers
  let labels = [];        // display names matching accMode/preset
  let tunedSet = new Set();
  let lastIdx = -2, lastOk = null;
  let lastHapticIdx = -2, lastHapticAt = 0;

  const prettyName = (s) => s.replace(/-?\d+$/, '').replace('#', '♯').replace('b', '♭');
  const formatA4 = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
  const useFlats = (presetLabel) => {
    if (accMode === 'flat') return true;
    if (accMode === 'sharp') return false;
    return !!(presetLabel && presetLabel.includes('♭'));
  };

  function applyTheme() {
    if (themeMode === 'auto') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', themeMode);
    readColors();
    drawTrace();
    drawStrobe(0);
    document.querySelectorAll('#themeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.theme === themeMode));
  }

  function applyMeterMode() {
    meterEl.dataset.mode = meterMode;
    document.querySelectorAll('#meterSeg button').forEach((b) => b.classList.toggle('on', b.dataset.meter === meterMode));
  }

  function applyTolerance() {
    meterEl.style.setProperty('--zone', tol + '%');
    document.querySelectorAll('#tolSeg button').forEach((b) => b.classList.toggle('on', Number(b.dataset.tol) === tol));
    drawTrace();
  }

  function applyAccMode() {
    document.querySelectorAll('#accSeg button').forEach((b) => b.classList.toggle('on', b.dataset.acc === accMode));
    buildStrings();
  }

  function applyCapo() {
    capoVal.textContent = (capo > 0 ? '+' : '') + capo + ' st';
    if (capo === 0) capoBadge.hidden = true;
    else { capoBadge.hidden = false; capoBadge.textContent = (capo > 0 ? 'Capo +' : 'Shift ') + capo; }
    tunedSet.clear();
    buildStrings();
  }

  function setRef(v, save = true) {
    a4 = Math.min(A4_MAX, Math.max(A4_MIN, Math.round(v * 10) / 10));
    refVal.textContent = 'A4 ' + formatA4(a4);
    a4Detail.textContent = a4.toFixed(1) + ' Hz';
    if (save) store.set('a4', a4);
    document.querySelectorAll('#a4Presets button').forEach((b) => b.classList.toggle('accent', Math.abs(Number(b.dataset.a4) - a4) < 0.05));
    buildStrings();
  }

  function updateToolsSummary() {
    const parts = [];
    if (calResult) parts.push('Cal');
    parts.push('A4 ' + formatA4(a4));
    if (capo !== 0) parts.push((capo > 0 ? '+' : '') + capo + 'st');
    parts.push(meterMode);
    toolsSummary.textContent = parts.join(' · ');
  }

  // ---------- static UI wiring ----------
  const groups = {};
  for (const [k, p] of Object.entries(PRESETS)) {
    if (!groups[p.group]) {
      groups[p.group] = document.createElement('optgroup');
      groups[p.group].label = p.group;
      presetSel.appendChild(groups[p.group]);
    }
    const o = document.createElement('option');
    o.value = k; o.textContent = p.label;
    groups[p.group].appendChild(o);
  }
  presetSel.value = presetKey;
  presetSel.addEventListener('change', () => {
    presetKey = presetSel.value;
    store.set('preset', presetKey);
    locked = null;
    tunedSet.clear();
    stopTone();
    buildStrings();
  });

  $('refDown').addEventListener('click', () => { setRef(Math.floor(a4) - (a4 === Math.floor(a4) ? 1 : 0)); updateToolsSummary(); });
  $('refUp').addEventListener('click', () => { setRef(Math.ceil(a4) + (a4 === Math.ceil(a4) ? 1 : 0)); updateToolsSummary(); });
  a4ResetBtn.addEventListener('click', () => { setRef(440); a4Note.textContent = 'Reset to concert pitch A4 = 440.0 Hz.'; updateToolsSummary(); });
  document.querySelectorAll('#a4Presets button').forEach((b) => b.addEventListener('click', () => {
    setRef(Number(b.dataset.a4));
    a4Note.textContent = 'Reference set to A4 = ' + a4.toFixed(1) + ' Hz.';
    updateToolsSummary();
  }));

  $('capoDown').addEventListener('click', () => { capo = Math.max(-12, capo - 1); store.set('capo', capo); applyCapo(); updateToolsSummary(); });
  $('capoUp').addEventListener('click', () => { capo = Math.min(12, capo + 1); store.set('capo', capo); applyCapo(); updateToolsSummary(); });
  $('capoZero').addEventListener('click', () => { capo = 0; store.set('capo', capo); applyCapo(); updateToolsSummary(); });

  document.querySelectorAll('#meterSeg button').forEach((b) => b.addEventListener('click', () => {
    meterMode = b.dataset.meter; store.set('meter', meterMode); applyMeterMode(); updateToolsSummary();
  }));
  document.querySelectorAll('#tolSeg button').forEach((b) => b.addEventListener('click', () => {
    tol = Number(b.dataset.tol); store.set('tol', tol); applyTolerance();
  }));
  document.querySelectorAll('#accSeg button').forEach((b) => b.addEventListener('click', () => {
    accMode = b.dataset.acc; store.set('acc', accMode); applyAccMode();
  }));
  document.querySelectorAll('#themeSeg button').forEach((b) => b.addEventListener('click', () => {
    themeMode = b.dataset.theme; store.set('theme', themeMode); applyTheme();
  }));

  hapticBtn.classList.toggle('on', hapticOn);
  hapticBtn.setAttribute('aria-pressed', String(hapticOn));
  hapticBtn.addEventListener('click', () => {
    hapticOn = !hapticOn;
    store.set('haptic', hapticOn);
    hapticBtn.classList.toggle('on', hapticOn);
    hapticBtn.setAttribute('aria-pressed', String(hapticOn));
  });

  toneModeBtn.addEventListener('click', () => {
    toneMode = !toneMode;
    toneModeBtn.classList.toggle('on', toneMode);
    toneModeBtn.setAttribute('aria-pressed', String(toneMode));
    if (!toneMode) stopTone();
    updateHint();
  });

  clearDoneBtn.addEventListener('click', () => {
    tunedSet.clear();
    clearDoneBtn.hidden = true;
    buildStrings();
  });

  function noteHTML(midi, label) {
    const info = midiName(midi, useFlats(label));
    const name = label || info.name;
    return name[0] + (name[1] ? '<span class="acc">' + name[1] + '</span>' : '') + '<sub>' + info.octave + '</sub>';
  }

  function updateHint() {
    if (toneMode && strings.length) hint.textContent = 'Tone mode: tap a string to hear its reference pitch.';
    else if (presetKey === 'piano') hint.textContent = 'Play one key at a time and hold it. Stretch tuning is not applied.';
    else if (strings.length) hint.textContent = 'Tap a string to lock it. Auto picks the closest one.';
    else hint.textContent = 'Shows the nearest note for any instrument or voice.';
  }

  function buildStrings() {
    const rawNames = PRESETS[presetKey].strings;
    strings = rawNames.map((n) => parseNote(n) + capo);
    labels = rawNames.map((raw, i) => {
      if (capo === 0 && accMode === 'auto') return prettyName(raw);
      return midiName(strings[i], useFlats(accMode === 'flat' ? '♭' : '')).name;
    });
    lastIdx = -2;
    stringsEl.innerHTML = '';
    stringsEl.style.setProperty('--cols', String(strings.length + 1 >= 8 ? 4 : Math.max(1, strings.length + 1)));
    clearDoneBtn.hidden = tunedSet.size === 0 || !strings.length;
    updateHint();
    if (!strings.length) return;

    const auto = document.createElement('button');
    auto.className = 'auto' + (locked == null ? ' on' : '');
    auto.textContent = 'Auto';
    auto.setAttribute('aria-pressed', String(locked == null));
    auto.addEventListener('click', () => { locked = null; buildStrings(); });
    stringsEl.appendChild(auto);

    strings.forEach((m, i) => {
      const b = document.createElement('button');
      const name = labels[i], octave = midiName(m, useFlats(name)).octave;
      b.innerHTML = '<b>' + name + '<sub>' + octave + '</sub></b><small>' + midiToFreq(m, a4).toFixed(1) + '</small>';
      b.setAttribute('aria-label', (toneMode ? 'Play ' : 'Lock to ') + name + octave);
      b.setAttribute('aria-pressed', String(locked === i));
      if (locked === i) b.classList.add('locked');
      if (tunedSet.has(i)) b.classList.add('done');
      if (playingToneIdx === i) b.classList.add('playing');
      b.addEventListener('click', () => {
        if (toneMode) {
          if (playingToneIdx === i) stopTone();
          else playTone(midiToFreq(m, a4), i);
          return;
        }
        locked = locked === i ? null : i;
        buildStrings();
      });
      stringsEl.appendChild(b);
    });
  }

  // Meter scale ticks (-50..+50)
  (function drawScale() {
    const svg = $('scale');
    svg.setAttribute('viewBox', '0 0 100 84');
    let s = '';
    for (let c = -50; c <= 50; c += 5) {
      const x = 50 + c, major = c % 25 === 0;
      s += '<line class="tick' + (major ? ' major' : '') + '" x1="' + x + '" x2="' + x + '" y1="' + (major ? 56 : 62) + '" y2="74" vector-effect="non-scaling-stroke"/>';
    }
    svg.innerHTML = s;
    const lab = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    lab.setAttribute('style', 'position:absolute;inset:0;width:100%;height:100%;overflow:visible;pointer-events:none');
    lab.innerHTML = [-50, -25, 0, 25, 50].map((c) => {
      const pct = 50 + c, anchor = c === -50 ? 'start' : c === 50 ? 'end' : 'middle';
      return '<text x="' + (pct === 0 ? 1 : pct === 100 ? 99 : pct) + '%" y="15" text-anchor="' + anchor + '">' + (c > 0 ? '+' + c : c) + '</text>';
    }).join('');
    svg.parentNode.appendChild(lab);
  })();

  // ---------- colors, trace & strobe ----------
  const trace = $('trace'), tctx = trace.getContext('2d');
  const traceData = new Float32Array(TRACE_LEN).fill(NaN);
  let colors = {};
  let strobePhase = 0;

  function readColors() {
    const cs = getComputedStyle(document.documentElement);
    colors = {
      line: cs.getPropertyValue('--line').trim(),
      goodSoft: cs.getPropertyValue('--good-soft').trim(),
      good: cs.getPropertyValue('--good').trim(),
      accent: cs.getPropertyValue('--accent').trim(),
      surface: cs.getPropertyValue('--surface').trim(),
    };
  }

  function drawTrace() {
    const dpr = window.devicePixelRatio || 1, w = trace.clientWidth, h = trace.clientHeight;
    if (!w || !h) return;
    if (trace.width !== Math.round(w * dpr) || trace.height !== Math.round(h * dpr)) {
      trace.width = Math.round(w * dpr); trace.height = Math.round(h * dpr);
    }
    tctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    tctx.fillStyle = colors.surface; tctx.fillRect(0, 0, w, h);
    const y = (c) => h / 2 - (Math.max(-50, Math.min(50, c)) / 50) * (h / 2 - 4);
    tctx.fillStyle = colors.goodSoft;
    tctx.fillRect(0, y(tol), w, y(-tol) - y(tol));
    tctx.strokeStyle = colors.line; tctx.lineWidth = 1;
    tctx.beginPath(); tctx.moveTo(0, h / 2); tctx.lineTo(w, h / 2); tctx.stroke();
    tctx.strokeStyle = colors.accent; tctx.lineWidth = 2; tctx.lineJoin = 'round'; tctx.beginPath();
    let pen = false;
    for (let i = 0; i < TRACE_LEN; i++) {
      const v = traceData[i], x = (i / (TRACE_LEN - 1)) * w;
      if (Number.isNaN(v)) { pen = false; continue; }
      if (pen) tctx.lineTo(x, y(v)); else { tctx.moveTo(x, y(v)); pen = true; }
    }
    tctx.stroke();
  }

  const reducedMotion = (() => {
    try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; }
  })();

  function drawStrobe(cents, active, ok) {
    if (meterMode === 'needle') return;
    const dpr = window.devicePixelRatio || 1, w = strobeCanvas.clientWidth, h = strobeCanvas.clientHeight;
    if (!w || !h) return;
    if (strobeCanvas.width !== Math.round(w * dpr) || strobeCanvas.height !== Math.round(h * dpr)) {
      strobeCanvas.width = Math.round(w * dpr); strobeCanvas.height = Math.round(h * dpr);
    }
    sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    sctx.clearRect(0, 0, w, h);
    const period = 36;
    const offset = ((strobePhase % period) + period) % period;
    const barW = period * 0.42;
    sctx.globalAlpha = active ? (ok ? 0.5 : 0.34) : 0.08;
    sctx.fillStyle = ok ? colors.good : colors.accent;
    for (let x = offset - period * 2; x < w + period; x += period) {
      sctx.fillRect(x, 0, barW, h);
    }
    sctx.globalAlpha = 1;
  }

  try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (themeMode === 'auto') applyTheme(); }); } catch (e) { /* old Safari */ }
  window.addEventListener('resize', () => { drawTrace(); drawStrobe(0, false, false); });

  // ---------- reference tone generator ----------
  let toneCtx = null, toneGain = null, toneOscs = [], toneTimer = 0, toneMuteUntil = 0, playingToneIdx = -1;

  function stopTone() {
    clearTimeout(toneTimer); toneTimer = 0;
    if (toneGain && toneCtx) {
      try {
        const now = toneCtx.currentTime;
        toneGain.gain.cancelScheduledValues(now);
        toneGain.gain.setValueAtTime(toneGain.gain.value, now);
        toneGain.gain.linearRampToValueAtTime(0.0001, now + 0.06);
      } catch (e) { /* ignore */ }
    }
    const oldOscs = toneOscs; toneOscs = [];
    setTimeout(() => { oldOscs.forEach((o) => { try { o.stop(); o.disconnect(); } catch (e) {} }); }, 80);
    if (playingToneIdx >= 0) {
      playingToneIdx = -1;
      toneMuteUntil = performance.now() + 200; // room decay tail prevents mic self-feedback
      markPlaying(-1);
    }
  }

  function markPlaying(idx) {
    stringsEl.querySelectorAll('button:not(.auto)').forEach((b, i) => b.classList.toggle('playing', i === idx));
  }

  async function playTone(freq, idx) {
    stopTone();
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!toneCtx) toneCtx = new AC();
    if (toneCtx.state !== 'running') await toneCtx.resume().catch(() => {});
    const now = toneCtx.currentTime;
    const lp = toneCtx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = Math.min(4500, Math.max(900, freq * 4.5));
    const g = toneCtx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.18, now + 0.03);
    g.connect(lp); lp.connect(toneCtx.destination);
    toneGain = g;
    // Warm fundamental + gentle 2nd/3rd harmonics so phone speakers remain audible on bass strings
    const amps = freq < 120 ? [0.45, 0.45, 0.25] : [0.75, 0.22, 0.08];
    toneOscs = amps.map((a, k) => {
      const osc = toneCtx.createOscillator();
      const og = toneCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq * (k + 1);
      og.gain.value = a;
      osc.connect(og); og.connect(g);
      osc.start(now);
      return osc;
    });
    playingToneIdx = idx;
    toneMuteUntil = performance.now() + 4500;
    markPlaying(idx);
    toneTimer = setTimeout(stopTone, 4000);
  }

  // ---------- audio capture & lifecycle ----------
  let ctx = null, stream = null, analyserL = null, analyserR = null, isStereo = false;
  let det = null, bufL = null, bufR = null, buf = null, sr = 48000, raf = 0, wakeLock = null;
  let noiseFloor = 0.002, startedAt = 0, lastDetectAt = 0, lastFrame = 0;
  let hist = [], stableMidi = null, pending = [], dispMidi = null, dispSpeed = 0;
  let lastVoiced = 0, inTuneSince = 0, clipSince = 0, activeChan = 'mono';
  let lastResult = null, calResult = null;
  let calActive = false, calFrames = [];
  let a4MatchActive = false, a4Samples = [];

  function buildAudioConstraints(id) {
    const supported = (navigator.mediaDevices && navigator.mediaDevices.getSupportedConstraints && navigator.mediaDevices.getSupportedConstraints()) || {};
    const c = {};
    if (supported.echoCancellation !== false) c.echoCancellation = false;
    if (supported.noiseSuppression !== false) c.noiseSuppression = false;
    if (supported.autoGainControl !== false) c.autoGainControl = false;
    if (supported.voiceIsolation) c.voiceIsolation = false;
    if (id) c.deviceId = { exact: id };
    return c;
  }

  async function refreshMics() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      const inputs = devs.filter((d) => d.kind === 'audioinput');
      const prev = deviceId;
      micSelect.innerHTML = '';
      const def = document.createElement('option');
      def.value = ''; def.textContent = 'Default microphone';
      micSelect.appendChild(def);
      inputs.forEach((d, i) => {
        const o = document.createElement('option');
        o.value = d.deviceId;
        o.textContent = d.label || ('Microphone ' + (i + 1));
        micSelect.appendChild(o);
      });
      if ([...micSelect.options].some((o) => o.value === prev)) micSelect.value = prev;
      else micSelect.value = '';
    } catch (e) { /* permission or API unavailable */ }
  }

  micSelect.addEventListener('change', async () => {
    deviceId = micSelect.value;
    store.set('micId', deviceId);
    if (stream) {
      await stop(false);
      await start();
    }
  });

  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', refreshMics);
  }

  function updateResumeUI() {
    const needsResume = !!(ctx && stream && ctx.state !== 'running');
    resumeBtn.hidden = !needsResume;
    ctaRow.classList.toggle('single', !needsResume);
    if (needsResume) {
      msg.className = 'msg warn';
      msg.textContent = 'Audio paused by the system. Tap Resume to keep tuning.';
    }
  }

  resumeBtn.addEventListener('click', async () => {
    if (!ctx) return;
    await ctx.resume().catch(() => {});
    updateResumeUI();
    if (ctx.state === 'running') {
      msg.className = 'msg';
      msg.textContent = 'Listening. Play one string at a time and let it ring.';
    }
  });

  async function start() {
    msg.className = 'msg';
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return fail('The microphone only works on secure pages. Open this tuner over https:// (or localhost).');
    }
    startBtn.disabled = true;
    msg.textContent = 'Asking for microphone…';
    try {
      const raw = buildAudioConstraints(deviceId);
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: Object.keys(raw).length ? raw : true });
      } catch (e) {
        if (e.name === 'OverconstrainedError') {
          // Retry without deviceId first while preserving raw flags
          const fallbackRaw = buildAudioConstraints('');
          try { stream = await navigator.mediaDevices.getUserMedia({ audio: Object.keys(fallbackRaw).length ? fallbackRaw : true }); }
          catch (e2) { if (e2.name === 'OverconstrainedError') stream = await navigator.mediaDevices.getUserMedia({ audio: true }); else throw e2; }
        } else throw e;
      }

      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC({ latencyHint: 'interactive' });
      ctx.addEventListener('statechange', updateResumeUI);
      await ctx.resume().catch(() => {});
      sr = ctx.sampleRate;
      // ~170 ms window whatever the device rate: resolves piano A0 (27.5 Hz)
      let N = 1024; while (N < sr * 0.16) N <<= 1;

      const src = ctx.createMediaStreamSource(stream);
      const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 25; hp.Q.value = 0.7;
      src.connect(hp);

      const track = stream.getAudioTracks()[0];
      const settings = (track && track.getSettings && track.getSettings()) || {};
      const chCount = Math.max(settings.channelCount || 1, src.channelCount || 1);
      isStereo = chCount >= 2;

      analyserL = ctx.createAnalyser(); analyserL.fftSize = N; analyserL.smoothingTimeConstant = 0;
      bufL = new Float32Array(N);
      buf = new Float32Array(N);
      if (isStereo) {
        const splitter = ctx.createChannelSplitter(2);
        analyserR = ctx.createAnalyser(); analyserR.fftSize = N; analyserR.smoothingTimeConstant = 0;
        bufR = new Float32Array(N);
        hp.connect(splitter);
        splitter.connect(analyserL, 0);
        splitter.connect(analyserR, 1);
        activeChan = 'L+R';
      } else {
        analyserR = null; bufR = null;
        hp.connect(analyserL);
        activeChan = 'mono';
      }

      if (track) {
        track.addEventListener('ended', () => {
          if (stream) {
            stop(false);
            fail('Microphone disconnected. Tap Start to reconnect.');
          }
        });
      }

      det = new PitchDetector(N, { minFreq: 27, maxFreq: 4500 });
      noiseFloor = 0.002;
      startedAt = performance.now();
      lastDetectAt = 0;
      lastFrame = 0;
      calResult = null;
      calBadge.hidden = true;
      calClearBtn.hidden = true;
      calState.textContent = 'Uncalibrated';
      calNote.textContent = 'Stay quiet for 1.5s to cancel fan noise and 50/60 Hz hum.';

      showDiag(track);
      refreshMics();
      requestWakeLock();
      startBtn.textContent = 'Stop';
      startBtn.classList.add('stop');
      startBtn.disabled = false;
      updateResumeUI();
      if (ctx.state === 'running') {
        msg.textContent = 'Listening. Play one string at a time and let it ring.';
      }
      statusEl.textContent = 'Play a string';
      raf = requestAnimationFrame(loop);
    } catch (e) {
      stop(false);
      if (e.name === 'NotAllowedError' || e.name === 'SecurityError') {
        fail('Microphone access is blocked. Allow it for this site in your browser settings, then tap Start again.');
      } else if (e.name === 'NotFoundError') {
        fail('No microphone found. Plug one in or check your system sound settings.');
      } else {
        fail('Could not start the microphone (' + e.name + '). Close other apps using it and try again.');
      }
    }
  }

  function stop(resetMsg = true) {
    cancelAnimationFrame(raf); raf = 0;
    calActive = false; calFrames = []; calProgWrap.hidden = true;
    a4MatchActive = false; a4Samples = []; matchA4Btn.classList.remove('active'); matchA4Btn.textContent = 'Match A4 from sound';
    if (stream) stream.getTracks().forEach((t) => t.stop());
    if (ctx) ctx.close().catch(() => {});
    if (wakeLock) wakeLock.release().catch(() => {});
    stream = ctx = analyserL = analyserR = wakeLock = null;
    isStereo = false;
    startBtn.textContent = 'Start tuner'; startBtn.classList.remove('stop'); startBtn.disabled = false;
    resumeBtn.hidden = true; ctaRow.classList.add('single');
    levelEl.style.setProperty('--lvl', 0);
    levelWrap.className = 'level';
    clipBadge.hidden = true;
    resetPitch(); render(null, false, performance.now());
    statusEl.textContent = 'Tap Start, then play one string';
    micRate.textContent = '—';
    if (resetMsg) { msg.className = 'msg'; msg.textContent = 'Audio is analysed on this device and never uploaded.'; }
  }

  function fail(text) {
    startBtn.disabled = false;
    msg.textContent = text;
    msg.className = 'msg err';
  }

  function showDiag(track) {
    const s = (track && track.getSettings && track.getSettings()) || {};
    const processing = s.echoCancellation || s.noiseSuppression || s.autoGainControl || s.voiceIsolation;
    const parts = [(sr / 1000).toFixed(1) + ' kHz'];
    micRate.textContent = (sr / 1000).toFixed(1) + ' kHz';
    if (track && track.label) parts.push(track.label);
    if (isStereo) parts.push('ch ' + activeChan);
    if (sr <= 24000) parts.push('narrowband/Bluetooth mic');
    if (processing) parts.push('OS voice processing ON (check Control Center / settings)');
    if (calResult) parts.push('calibrated ' + calResult.noiseDb.toFixed(0) + ' dB');
    diag.textContent = parts.join(' · ');
  }

  async function requestWakeLock() {
    try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* unavailable */ }
  }

  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible' && stream) {
      if (ctx && ctx.state !== 'running') await ctx.resume().catch(() => {});
      updateResumeUI();
      if (!wakeLock) requestWakeLock();
    }
  });

  // ---------- room calibration & A4 pitch match ----------
  calRoomBtn.addEventListener('click', async () => {
    if (calActive) return;
    if (!stream) {
      await start();
      if (!stream) return;
    }
    calActive = true;
    calFrames = [];
    calRoomBtn.disabled = true;
    calRoomBtn.textContent = 'Listening… stay quiet';
    calProgWrap.hidden = false;
    calProg.style.setProperty('--p', 0);
    calNote.textContent = 'Sampling ambient room noise and hum…';
  });

  calClearBtn.addEventListener('click', () => {
    if (det) det.clearCalibration();
    calResult = null;
    calBadge.hidden = true;
    calClearBtn.hidden = true;
    calState.textContent = 'Uncalibrated';
    calNote.textContent = 'Calibration cleared.';
    noiseFloor = 0.002;
    if (stream) showDiag(stream.getAudioTracks()[0]);
    updateToolsSummary();
  });

  matchA4Btn.addEventListener('click', async () => {
    if (a4MatchActive) {
      a4MatchActive = false;
      a4Samples = [];
      matchA4Btn.classList.remove('active');
      matchA4Btn.textContent = 'Match A4 from sound';
      a4Note.textContent = 'Cancelled.';
      return;
    }
    if (!stream) {
      await start();
      if (!stream) return;
    }
    a4MatchActive = true;
    a4Samples = [];
    matchA4Btn.classList.add('active');
    matchA4Btn.textContent = 'Stop listening…';
    a4Note.textContent = 'Play and hold a steady reference note (piano, tuning fork, synth)…';
  });

  function finishCalibration() {
    calActive = false;
    calRoomBtn.disabled = false;
    calRoomBtn.textContent = 'Calibrate room (1.5s)';
    calProgWrap.hidden = true;
    const res = det.calibrateAmbient(calFrames, sr);
    calFrames = [];
    if (!res) { calNote.textContent = 'Not enough audio frames. Try again.'; return; }
    calResult = res;
    noiseFloor = Math.max(0.0005, res.rms);
    calBadge.hidden = false;
    calBadge.textContent = res.humFreqs.length ? 'Cal · ' + res.humFreqs.length + ' hum' : 'Cal';
    calClearBtn.hidden = false;
    calState.textContent = res.noiseDb.toFixed(0) + ' dB';
    calNote.textContent = res.humFreqs.length
      ? 'Calibrated · ' + res.noiseDb.toFixed(0) + ' dB · Filtered ' + res.humFreqs.slice(0, 4).map((f) => Math.round(f) + ' Hz').join(', ')
      : 'Calibrated · ' + res.noiseDb.toFixed(0) + ' dB room floor (no narrowband hum detected).';
    if (stream) showDiag(stream.getAudioTracks()[0]);
    updateToolsSummary();
  }

  // ---------- pitch smoothing & loop ----------
  function resetPitch() {
    hist = []; stableMidi = null; pending = []; dispMidi = null; dispSpeed = 0; inTuneSince = 0;
  }

  function median(a) { const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; }
  const alpha = (cutoff, dt) => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));
  function smooth(target, dt) {
    if (dispMidi == null) { dispMidi = target; dispSpeed = 0; return; }
    dispSpeed += alpha(D_CUTOFF, dt) * ((target - dispMidi) / dt - dispSpeed);
    dispMidi += alpha(MIN_CUTOFF + BETA * Math.abs(dispSpeed) * 100, dt) * (target - dispMidi);
  }

  function captureBuffer() {
    analyserL.getFloatTimeDomainData(bufL);
    if (!isStereo || !analyserR) {
      buf.set(bufL);
      return;
    }
    analyserR.getFloatTimeDomainData(bufR);
    let eL = 0, eR = 0;
    for (let i = 0; i < bufL.length; i += 4) { eL += bufL[i] * bufL[i]; eR += bufR[i] * bufR[i]; }
    const ratioDb = 10 * Math.log10((eL + 1e-12) / (eR + 1e-12));
    if (ratioDb > 18) {
      buf.set(bufL);
      if (activeChan !== 'L') { activeChan = 'L'; if (stream) showDiag(stream.getAudioTracks()[0]); }
    } else if (ratioDb < -18) {
      buf.set(bufR);
      if (activeChan !== 'R') { activeChan = 'R'; if (stream) showDiag(stream.getAudioTracks()[0]); }
    } else {
      for (let i = 0; i < bufL.length; i++) buf[i] = 0.5 * (bufL[i] + bufR[i]);
      if (activeChan !== 'L+R') { activeChan = 'L+R'; if (stream) showDiag(stream.getAudioTracks()[0]); }
    }
  }

  function loop(now) {
    raf = requestAnimationFrame(loop);
    const dt = Math.min(0.1, Math.max(0.001, (now - (lastFrame || now - 16.7)) / 1000));
    lastFrame = now;

    if (!analyserL || !ctx || ctx.state !== 'running') {
      updateResumeUI();
      return;
    }

    // Mute detection during reference tone playback + room decay tail
    const toneMuted = now < toneMuteUntil;

    if (!toneMuted && now - lastDetectAt >= DETECT_INTERVAL_MS) {
      lastDetectAt = now;
      captureBuffer();

      if (calActive) {
        calFrames.push(new Float32Array(buf));
        calProg.style.setProperty('--p', Math.min(1, calFrames.length / CAL_FRAMES_TARGET));
        let sumsq = 0;
        for (let i = 0; i < buf.length; i++) sumsq += buf[i] * buf[i];
        const rms = Math.sqrt(sumsq / buf.length);
        levelEl.style.setProperty('--lvl', Math.min(1, Math.sqrt(rms) * 3));
        if (calFrames.length >= CAL_FRAMES_TARGET) finishCalibration();
        return;
      }

      const r = det.detect(buf, sr);
      lastResult = r;
      const lvl = Math.min(1, Math.sqrt(r.rms) * 3);
      levelEl.style.setProperty('--lvl', lvl);

      // Sustained clipping detector
      if (r.clipRatio > CLIP_THRESH) {
        if (!clipSince) clipSince = now;
      } else {
        clipSince = 0;
      }
      const clipping = !!(clipSince && now - clipSince > CLIP_HOLD_MS);
      clipBadge.hidden = !clipping;
      levelWrap.className = 'level' + (clipping ? ' clip' : r.confidence >= MIN_CONFIDENCE ? ' active' : '');
      if (clipping) {
        msg.className = 'msg warn';
        msg.textContent = 'Too close · mic is clipping. Move slightly back for best accuracy.';
      } else if (msg.classList.contains('warn') && ctx.state === 'running') {
        msg.className = 'msg';
        msg.textContent = 'Listening. Play one string at a time and let it ring.';
      }

      // Adaptive noise floor (faster initial convergence in first 1.5s; respects calibration)
      const adapt = now - startedAt < 1500 ? 0.08 : 0.01;
      if (r.clarity < 0.5 && !calResult) {
        noiseFloor = Math.min(0.03, noiseFloor * (1 - adapt) + r.rms * adapt);
      }
      const gate = calResult ? Math.max(0.0008, calResult.rms * 1.8) : Math.max(0.0012, noiseFloor * 2.5);
      const voiced = r.freq > 0 && r.confidence >= MIN_CONFIDENCE && r.rms > gate;

      if (voiced) {
        // Optional Match A4 auto-calibration mode
        if (a4MatchActive) {
          const midi440 = freqToMidi(r.freq, 440);
          const nearest = Math.round(midi440);
          const implied = r.freq * Math.pow(2, (69 - nearest) / 12);
          if (implied >= A4_MIN && implied <= A4_MAX) {
            if (a4Samples.length && Math.abs(implied - a4Samples[a4Samples.length - 1]) > 1.5) a4Samples = [];
            a4Samples.push(implied);
            a4Note.textContent = 'Reading ' + midiName(nearest, useFlats()).name + midiName(nearest).octave + ' → A4 ≈ ' + implied.toFixed(1) + ' Hz (' + a4Samples.length + '/20)';
            if (a4Samples.length >= 20) {
              const med = median(a4Samples);
              setRef(med);
              updateToolsSummary();
              a4MatchActive = false;
              a4Samples = [];
              matchA4Btn.classList.remove('active');
              matchA4Btn.textContent = 'Match A4 from sound';
              a4Note.textContent = 'Matched A4 = ' + a4.toFixed(1) + ' Hz from ' + midiName(nearest, useFlats()).name + midiName(nearest).octave + '.';
            }
          }
        }

        const m = freqToMidi(r.freq, a4);
        if (stableMidi != null && Math.abs(m - stableMidi) > 0.6) {
          const delta = Math.abs(m - stableMidi);
          const isOctaveJump = Math.abs(delta - 12) < 0.8 || Math.abs(delta - 24) < 0.8;
          const need = isOctaveJump ? 4 : (r.onset ? 2 : 3);
          if (pending.length && Math.abs(m - pending[pending.length - 1]) > 0.5) pending = [];
          pending.push(m);
          if (pending.length >= need) {
            hist = pending.slice(-3);
            pending = [];
            dispMidi = null;
          }
        } else {
          pending = [];
          hist.push(m);
          if (hist.length > 3) hist.shift();
        }
        if (hist.length) {
          stableMidi = median(hist);
          lastVoiced = now;
        }
      }
    }

    // Smooth needle & strobe at full display refresh rate (60/120 Hz)
    if (stableMidi != null && now - lastVoiced < HOLD_MS && !toneMuted) {
      smooth(stableMidi, dt);
    } else if (dispMidi != null && (now - lastVoiced >= HOLD_MS || toneMuted)) {
      resetPitch();
    }

    const shown = dispMidi;
    const fresh = shown != null && !toneMuted && now - lastVoiced < 180;
    const info = shown != null ? centsFor(shown) : null;

    if (info && fresh && !reducedMotion) {
      const rate = Math.max(-280, Math.min(280, info.cents * 6.5));
      strobePhase += rate * dt;
    }

    traceData.copyWithin(0, 1);
    traceData[TRACE_LEN - 1] = fresh && info ? info.cents : NaN;
    render(shown, fresh, now);
    drawTrace();
    drawStrobe(info ? info.cents : 0, fresh, !!(info && Math.abs(info.cents) <= tol));
  }

  function centsFor(midi) {
    if (!strings.length) {
      const t = Math.round(midi);
      return { target: t, cents: (midi - t) * 100, idx: -1, label: null };
    }
    let idx = locked;
    if (idx == null) {
      idx = 0;
      for (let i = 1; i < strings.length; i++) {
        if (Math.abs(midi - strings[i]) < Math.abs(midi - strings[idx])) idx = i;
      }
    }
    return { target: strings[idx], cents: (midi - strings[idx]) * 100, idx, label: labels[idx] };
  }

  function render(midi, fresh, now) {
    if (midi == null) {
      app.className = 'app idle';
      noteEl.textContent = '–'; centsEl.textContent = '±0'; hzEl.textContent = '—';
      needle.style.transform = '';
      if (stream) statusEl.textContent = toneMode ? 'Tap a string for a reference tone' : 'Play a string';
      markString(-1, false);
      return;
    }
    const { target, cents, idx, label } = centsFor(midi);
    const ok = Math.abs(cents) <= tol;
    if (ok && fresh) {
      if (!inTuneSince) inTuneSince = now;
      if (now - inTuneSince >= DONE_HOLD_MS && idx >= 0 && !tunedSet.has(idx)) {
        tunedSet.add(idx);
        clearDoneBtn.hidden = false;
        const btn = stringsEl.querySelectorAll('button:not(.auto)')[idx];
        if (btn) btn.classList.add('done');
        if (hapticOn && navigator.vibrate && (idx !== lastHapticIdx || now - lastHapticAt > 1500)) {
          lastHapticIdx = idx; lastHapticAt = now;
          try { navigator.vibrate(18); } catch (e) {}
        }
      }
    } else {
      inTuneSince = 0;
    }
    const far = Math.abs(cents) > 50;
    app.className = 'app' + (ok ? ' intune' : '') + (far ? ' far' : '') + (fresh ? '' : ' idle');
    noteEl.innerHTML = noteHTML(target, label);

    // Precision readout: 0.1¢ within ±10¢, integer outside
    const absC = Math.abs(cents);
    if (absC < 0.05) centsEl.textContent = '±0.0';
    else if (absC < 10) centsEl.textContent = (cents > 0 ? '+' : '−') + absC.toFixed(1);
    else {
      const c = Math.round(cents);
      centsEl.textContent = (c > 0 ? '+' : '−') + Math.abs(c);
    }

    hzEl.textContent = midiToFreq(midi, a4).toFixed(1);
    needle.style.transform = 'translateX(' + Math.max(-50, Math.min(50, cents)).toFixed(2) + '%)';

    if (ok) {
      statusEl.textContent = inTuneSince && now - inTuneSince >= DONE_HOLD_MS ? 'In tune ✓' : 'Almost there';
    } else if (far && strings.length) {
      const info = midiName(midi, useFlats(label));
      statusEl.textContent = 'Hearing ' + info.name + info.octave + ' · tune ' + (cents < 0 ? 'up' : 'down') + ' to ' + label + midiName(target, useFlats(label)).octave;
    } else {
      statusEl.textContent = cents < 0 ? 'Too low · tune up' : 'Too high · tune down';
    }
    markString(idx, ok);
  }

  function markString(idx, ok) {
    if (idx === lastIdx && ok === lastOk) return;
    lastIdx = idx; lastOk = ok;
    const btns = stringsEl.querySelectorAll('button:not(.auto)');
    btns.forEach((b, i) => {
      b.classList.toggle('target', i === idx);
      b.classList.toggle('ok', i === idx && ok);
    });
  }

  startBtn.addEventListener('click', () => (stream ? stop() : start()));

  // Initialize persisted state
  setRef(a4, false);
  applyMeterMode();
  applyTolerance();
  applyCapo();
  applyTheme();
  updateToolsSummary();
  refreshMics();

  // Register same-origin offline service worker (gracefully ignored on file://)
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
})();
