(function () {
  "use strict";

  var TAURI = window.__TAURI__;
  if (!TAURI || !TAURI.core) {
    document.body.insertAdjacentHTML('afterbegin',
      '<p style="padding:12px 24px;margin:0;background:#c81e4a;color:#fff;font-size:13px;">' +
      'Tempyst’s native bridge isn’t available. Run it as the desktop app.</p>');
    return;
  }
  var invoke = TAURI.core.invoke;
  var listen = TAURI.event.listen;

  var MAX_ANALYSIS_SEC = 60;

  var queue = [];
  var byId = {};
  var processing = false;
  var writingAll = false;

  var listEl = document.getElementById('queue-list');
  var resultsSection = document.getElementById('results-section');
  var progressFill = document.getElementById('progress-fill');
  var progressLabel = document.getElementById('progress-label');
  var writeAllBtn = document.getElementById('btn-write-all');

  var audioCtx = null;
  function getAudioContext() {
    if (!audioCtx) {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      audioCtx = new Ctx();
    }
    return audioCtx;
  }

  // Tempo detection lives in tempo.js (window.TempystTempo).

  // Up to three 60 s windows centred at 30%, 50% and 70% of the track; the
  // detector keeps the one with the clearest beat. Shorter tracks use one
  // window covering the whole file.
  var WINDOW_CENTRES = [0.5, 0.3, 0.7];

  function analysisWindows(audioBuffer) {
    var duration = audioBuffer.duration;
    if (duration <= MAX_ANALYSIS_SEC) return [extractMonoSegment(audioBuffer, 0, duration)];
    return WINDOW_CENTRES.map(function (c) {
      var startSec = Math.max(0, Math.min(duration - MAX_ANALYSIS_SEC, duration * c - MAX_ANALYSIS_SEC / 2));
      return extractMonoSegment(audioBuffer, startSec, MAX_ANALYSIS_SEC);
    });
  }

  function extractMonoSegment(audioBuffer, startSec, lenSec) {
    var sampleRate = audioBuffer.sampleRate;
    var startSample = Math.floor(startSec * sampleRate);
    var endSample = Math.min(audioBuffer.length, Math.floor((startSec + lenSec) * sampleRate));
    var len = Math.max(0, endSample - startSample);
    var numChannels = audioBuffer.numberOfChannels;
    var mono = new Float32Array(len);
    for (var ch = 0; ch < numChannels; ch++) {
      var chData = audioBuffer.getChannelData(ch);
      for (var i = 0; i < len; i++) mono[i] += chData[startSample + i] / numChannels;
    }
    return { mono: mono, sampleRate: sampleRate, startSec: startSec, lenSec: lenSec };
  }

  function buildWaveformPeaks(audioBuffer, buckets) {
    var ch = audioBuffer.getChannelData(0);
    var blockSize = Math.max(1, Math.floor(ch.length / buckets));
    var peaks = new Float32Array(buckets);
    for (var b = 0; b < buckets; b++) {
      var max = 0;
      var start = b * blockSize;
      var end = Math.min(ch.length, start + blockSize);
      for (var i = start; i < end; i++) {
        var v = Math.abs(ch[i]);
        if (v > max) max = v;
      }
      peaks[b] = max;
    }
    return peaks;
  }

  function halfDouble(bpm) {
    return { half: Math.round(bpm / 2 * 10) / 10, double: Math.round(bpm * 2 * 10) / 10 };
  }

  // ---------- formatting ----------

  function formatDuration(sec) {
    if (!isFinite(sec)) return '--:--';
    var m = Math.floor(sec / 60);
    var s = Math.round(sec % 60);
    if (s === 60) { m += 1; s = 0; }
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function formatSize(bytes) {
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function extOf(name) {
    var m = name.match(/\.([a-z0-9]+)$/i);
    return m ? m[1].toUpperCase() : '?';
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function tagValueFor(entry) {
    return Math.round(entry.bpm);
  }

  function tagMatches(entry) {
    if (entry.tagBpm == null || entry.bpm == null) return false;
    return Math.round(parseFloat(entry.tagBpm)) === tagValueFor(entry);
  }

  // ---------- queue + DOM ----------

  var counter = 0;
  function nextId() { counter += 1; return 'f' + counter; }

  function addFilesToQueue(infos) {
    var known = {};
    queue.forEach(function (e) { known[e.path] = true; });
    var fresh = (infos || []).filter(function (f) { return !known[f.path]; });
    if (fresh.length === 0) return;

    resultsSection.hidden = false;

    fresh.forEach(function (info) {
      var id = nextId();
      var entry = {
        id: id,
        path: info.path,
        name: info.name,
        ext: extOf(info.name),
        sizeBytes: info.size,
        status: 'queued',
        duration: null,
        bpm: null,
        confidence: 0,
        manual: false,
        tagBpm: null,
        tagRead: false,
        analysisWindow: null,
        waveformPeaks: null
      };
      queue.push(entry);
      byId[id] = entry;
      buildRow(entry);
    });

    updateProgress();
    runQueue();
  }

  function buildRow(entry) {
    var row = document.createElement('div');
    row.className = 'row';
    row.id = 'row-' + entry.id;
    row.innerHTML =
      '<div class="status-icon"><div class="spinner"></div></div>' +
      '<div class="meta">' +
        '<div class="name-line">' +
          '<span class="filename" title="' + escapeHtml(entry.path) + '">' + escapeHtml(entry.name) + '</span>' +
          '<span class="ext-tag">' + entry.ext + '</span>' +
        '</div>' +
        '<div class="subline"></div>' +
        '<canvas class="wave" width="600" height="34" hidden></canvas>' +
      '</div>' +
      '<div class="result"></div>' +
      '<button class="remove-btn" title="Remove from list" aria-label="Remove ' + escapeHtml(entry.name) + ' from list">' +
        '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg>' +
      '</button>';
    listEl.appendChild(row);

    entry.el = {
      row: row,
      statusIcon: row.querySelector('.status-icon'),
      subline: row.querySelector('.subline'),
      canvas: row.querySelector('canvas'),
      result: row.querySelector('.result')
    };
    entry.statusText = 'Queued';
    renderSubline(entry);

    row.querySelector('.remove-btn').addEventListener('click', function () {
      removeEntry(entry.id);
    });
  }

  function renderSubline(entry) {
    var parts = ['<span class="status-text">' + escapeHtml(entry.statusText) + '</span>'];
    if (entry.duration != null) parts.push('<span>' + formatDuration(entry.duration) + '</span>');
    parts.push('<span>' + formatSize(entry.sizeBytes) + '</span>');
    if (entry.tagRead) {
      if (entry.tagBpm == null) {
        parts.push('<span class="tag-state none">No BPM tag</span>');
      } else {
        var cls = tagMatches(entry) ? 'tag-state match' : 'tag-state';
        parts.push('<span class="' + cls + '">Tag: ' + escapeHtml(entry.tagBpm) + ' BPM</span>');
      }
    }
    entry.el.subline.innerHTML = parts.join('');
  }

  function removeEntry(id) {
    var entry = byId[id];
    if (!entry) return;
    entry.removed = true;
    if (player.entry === entry) stopPlayback();
    if (entry.el && entry.el.row) entry.el.row.remove();
    delete byId[id];
    queue = queue.filter(function (e) { return e.id !== id; });
    disarmRow(entry);
    updateProgress();
    updateWriteAll();
    if (queue.length === 0) resultsSection.hidden = true;
  }

  document.getElementById('btn-clear').addEventListener('click', function () {
    if (writingAll) return;
    stopPlayback();
    playCache = null;
    queue.forEach(function (e) { e.removed = true; disarmRow(e); if (e.el && e.el.row) e.el.row.remove(); });
    queue = [];
    byId = {};
    resultsSection.hidden = true;
    updateProgress();
    updateWriteAll();
  });

  function setStatus(entry, status, text) {
    entry.status = status;
    entry.statusText = text;
    entry.el.row.classList.toggle('error', status === 'error');
    renderSubline(entry);
    var icon = entry.el.statusIcon;
    if (status === 'done') {
      icon.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="color: var(--success);"><path d="M20 6 9 17l-5-5"/></svg>';
    } else if (status === 'error') {
      icon.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="color: var(--critical);"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>';
    } else {
      icon.innerHTML = '<div class="spinner"></div>';
    }
  }

  function showRowError(entry, msg) {
    var existing = entry.el.row.querySelector('.error-msg');
    if (existing) existing.remove();
    if (msg) entry.el.row.insertAdjacentHTML('beforeend', '<div class="error-msg">' + escapeHtml(msg) + '</div>');
  }

  function drawWaveform(entry) {
    var canvas = entry.el.canvas;
    var peaks = entry.waveformPeaks;
    if (!peaks) return;
    canvas.hidden = false;
    var dpr = window.devicePixelRatio || 1;
    var cssWidth = canvas.clientWidth || 600;
    canvas.width = cssWidth * dpr;
    canvas.height = 34 * dpr;
    var ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    var w = cssWidth, h = 34;
    ctx.clearRect(0, 0, w, h);

    var styles = getComputedStyle(document.documentElement);
    var borderColor = styles.getPropertyValue('--border').trim();
    var secondaryColor = styles.getPropertyValue('--secondary').trim();
    var accentColor = styles.getPropertyValue('--accent').trim();

    var n = peaks.length;
    var barW = w / n;

    if (entry.analysisWindow && entry.duration) {
      var x0 = (entry.analysisWindow.startSec / entry.duration) * w;
      var x1 = ((entry.analysisWindow.startSec + entry.analysisWindow.lenSec) / entry.duration) * w;
      ctx.fillStyle = accentColor + '1a';
      ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
    }

    for (var i = 0; i < n; i++) {
      var v = Math.max(0.03, peaks[i]);
      var barH = v * h;
      var x = i * barW;
      var t = (i / n) * entry.duration;
      var inWindow = entry.analysisWindow && entry.duration &&
        t >= entry.analysisWindow.startSec &&
        t <= entry.analysisWindow.startSec + entry.analysisWindow.lenSec;
      ctx.fillStyle = inWindow ? secondaryColor : borderColor;
      ctx.fillRect(x, (h - barH) / 2, Math.max(1, barW - 1), barH);
    }

    if (entry.playPos != null && entry.duration) {
      var px = (entry.playPos / entry.duration) * w;
      ctx.fillStyle = accentColor;
      ctx.fillRect(Math.round(px) - 1, 0, 2, h);
    }
  }

  var ICON_TAG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.3"/></svg>';
  var ICON_CHECK = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg>';

  function renderResult(entry) {
    disarmRow(entry);
    var half = halfDouble(entry.bpm);
    var confPct = Math.round(entry.confidence * 100);
    var tagVal = tagValueFor(entry);
    var matched = tagMatches(entry);
    var canWrite = entry.status === 'done';
    var writeTitle = !canWrite
      ? 'No clear beat was found. Set the BPM by ear (click the number or use ½× / 2×) before writing a tag.'
      : matched
        ? 'The file’s BPM tag already reads ' + tagVal + '. Click to write it again.'
        : hasExistingTag(entry)
          ? 'Replace the file’s existing BPM tag (' + entry.tagBpm + ') with ' + tagVal + '. Asks you to confirm.'
          : 'Write ' + tagVal + ' to this file’s BPM tag' + (tagVal !== entry.bpm ? ' (tags store whole numbers)' : '');

    entry.el.result.innerHTML =
      '<div class="chips">' +
        '<button class="chip" data-set="' + half.half + '" title="Use half-time"><span class="chip-label">&frac12;&times;</span>' + half.half + '</button>' +
        '<button class="chip" data-set="' + half.double + '" title="Use double-time"><span class="chip-label">2&times;</span>' + half.double + '</button>' +
      '</div>' +
      '<div class="bpm-block">' +
        '<div class="bpm-value" tabindex="0" role="button" title="Click to correct by ear">' + entry.bpm + '</div>' +
        '<span class="bpm-unit">BPM</span>' +
        (entry.manual
          ? '<span class="manual-tag">manual</span>'
          : '<div class="confidence" title="Confidence: how regular the beat is and how clearly this tempo stands out from unrelated alternatives. Half- and double-time readings don’t count against it."><span class="confidence-label">conf</span><div class="meter"><div class="meter-fill" style="width:' + confPct + '%;"></div></div>' + confPct + '%</div>') +
      '</div>' +
      '<div class="row-actions">' +
        '<button class="write-btn' + (matched ? ' done' : '') + '" title="' + escapeHtml(writeTitle) + '"' + (canWrite ? '' : ' disabled') + '>' +
          (matched ? ICON_CHECK + ' Tagged' : ICON_TAG + ' Write tag') +
        '</button>' +
        '<div class="row-actions-sub">' +
          '<button class="icon-btn play-btn"></button>' +
          '<button class="icon-btn copy-btn" title="Copy BPM" aria-label="Copy BPM for ' + escapeHtml(entry.name) + '">' +
            '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>' +
          '</button>' +
        '</div>' +
      '</div>';

    var bpmValueEl = entry.el.result.querySelector('.bpm-value');
    bpmValueEl.addEventListener('click', function () { startEditBpm(entry); });
    bpmValueEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); startEditBpm(entry); }
    });

    entry.el.result.querySelectorAll('.chip[data-set]').forEach(function (chip) {
      chip.addEventListener('click', function () {
        entry.bpm = Number(chip.getAttribute('data-set'));
        entry.manual = true;
        confirmManualResult(entry);
        refreshRow(entry);
      });
    });

    entry.el.result.querySelector('.copy-btn').addEventListener('click', function (e) {
      copyBpm(entry, e.currentTarget);
    });

    var playBtn = entry.el.result.querySelector('.play-btn');
    playBtn.addEventListener('click', function () { togglePlay(entry); });
    updatePlayButton(entry);

    var writeBtn = entry.el.result.querySelector('.write-btn');
    writeBtn.addEventListener('click', function () { onWriteClick(entry, writeBtn); });
  }

  function refreshRow(entry) {
    renderSubline(entry);
    renderResult(entry);
    updateWriteAll();
    if (player.entry === entry) scheduleClicks();
  }

  function copyBpm(entry, btn) {
    var text = String(entry.bpm);
    function flash() {
      btn.classList.add('copied');
      setTimeout(function () { btn.classList.remove('copied'); }, 1200);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(flash, function () { fallbackCopy(text, flash); });
    } else {
      fallbackCopy(text, flash);
    }
  }

  function fallbackCopy(text, done) {
    var temp = document.createElement('textarea');
    temp.value = text;
    temp.style.position = 'fixed';
    temp.style.opacity = '0';
    document.body.appendChild(temp);
    temp.select();
    try { document.execCommand('copy'); } catch (e) { /* no-op */ }
    document.body.removeChild(temp);
    done();
  }

  function confirmManualResult(entry) {
    if (entry.status !== 'done') {
      showRowError(entry, null);
      setStatus(entry, 'done', 'Done (set by ear)');
    }
  }

  function startEditBpm(entry) {
    var block = entry.el.result.querySelector('.bpm-block');
    block.querySelector('.bpm-value').outerHTML =
      '<input class="bpm-input" type="number" step="0.1" min="20" max="400" value="' + entry.bpm + '">';
    var input = block.querySelector('.bpm-input');
    input.focus();
    input.select();
    var done = false;
    function commit() {
      if (done) return;
      done = true;
      var v = parseFloat(input.value);
      if (!isNaN(v) && v > 0) {
        entry.bpm = Math.round(v * 10) / 10;
        entry.manual = true;
        confirmManualResult(entry);
      }
      refreshRow(entry);
    }
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
      if (e.key === 'Escape') { done = true; refreshRow(entry); }
    });
  }

  // ---------- playback ----------
  // Plays the highlighted analysis window, optionally with a click on each
  // beat (lined up using the detector's beat offset), so a reading can be
  // checked by ear. The clicks follow the row's current BPM, so ½× / 2× or a
  // typed value can be heard straight away. Only one row plays at a time.

  var ICON_PLAY = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15l13-7.5z"/></svg>';
  var ICON_STOP = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>';
  var CLICK_KEY = 'tempyst-click';

  var player = { entry: null, source: null, clicks: [], t0: 0, raf: 0, loading: false };
  var playCache = null;   // { path, startSec, buffer }: the last played window only
  var clickBuffer = null;
  var clickEnabled = true;
  try { clickEnabled = localStorage.getItem(CLICK_KEY) !== 'off'; } catch (e) { /* default on */ }

  var clickBtn = document.getElementById('btn-click');
  function syncClickButton() { clickBtn.setAttribute('aria-pressed', clickEnabled ? 'true' : 'false'); }
  syncClickButton();
  clickBtn.addEventListener('click', function () {
    clickEnabled = !clickEnabled;
    try { localStorage.setItem(CLICK_KEY, clickEnabled ? 'on' : 'off'); } catch (e) { /* session only */ }
    syncClickButton();
    scheduleClicks();
  });

  // Track / click balance. 50 = both at full volume (unity). Moving towards
  // Click attenuates the track, towards Track attenuates the click, by up to
  // MIX_RANGE_DB, and the far ends mute that side completely. Track and clicks
  // each go through their own gain node, so changes apply during playback.
  var MIX_KEY = 'tempyst-mix';
  var MIX_RANGE_DB = 36;
  var mixValue = 50;
  try {
    var storedMix = parseInt(localStorage.getItem(MIX_KEY), 10);
    if (storedMix >= 0 && storedMix <= 100) mixValue = storedMix;
  } catch (e) { /* default centre */ }

  var buses = null;   // { ctx, track: GainNode, click: GainNode }
  function getBuses() {
    var ctx = getAudioContext();
    if (!buses || buses.ctx !== ctx) {
      buses = { ctx: ctx, track: ctx.createGain(), click: ctx.createGain() };
      buses.track.connect(ctx.destination);
      buses.click.connect(ctx.destination);
      applyMix(true);
    }
    return buses;
  }

  function sideGain(amount) {   // amount 0..1 → 1 .. -MIX_RANGE_DB, muted at 1
    if (amount <= 0) return 1;
    if (amount >= 1) return 0;
    return Math.pow(10, -MIX_RANGE_DB * amount / 20);
  }

  function applyMix(immediate) {
    if (!buses) return;
    var t = (mixValue - 50) / 50;
    var trackG = sideGain(t), clickG = sideGain(-t);
    var now = buses.ctx.currentTime;
    if (immediate) {
      buses.track.gain.value = trackG;
      buses.click.gain.value = clickG;
    } else {   // short glide so dragging the slider doesn't crackle
      buses.track.gain.setTargetAtTime(trackG, now, 0.015);
      buses.click.gain.setTargetAtTime(clickG, now, 0.015);
    }
  }

  var mixInput = document.getElementById('mix-balance');
  mixInput.value = mixValue;
  function setMix(v) {
    mixValue = v;
    mixInput.value = v;
    applyMix(false);
    try { localStorage.setItem(MIX_KEY, String(v)); } catch (e) { /* session only */ }
  }
  mixInput.addEventListener('input', function () { setMix(parseInt(mixInput.value, 10) || 0); });
  mixInput.addEventListener('dblclick', function () { setMix(50); });

  function canPlay(entry) {
    return !!(entry.analysisWindow && entry.duration && (entry.status === 'done' || entry.status === 'error') && entry.bpm != null);
  }

  function updatePlayButton(entry) {
    if (!entry.el || !entry.el.result) return;
    var btn = entry.el.result.querySelector('.play-btn');
    if (!btn) return;
    var active = player.entry === entry;
    btn.disabled = !canPlay(entry);
    btn.classList.toggle('playing', active && !player.loading);
    btn.classList.toggle('loading', active && player.loading);
    btn.innerHTML = active ? ICON_STOP : ICON_PLAY;
    var label = active ? 'Stop playback' : 'Play the highlighted section' + (clickEnabled ? ' with a click on each beat' : '');
    btn.title = label;
    btn.setAttribute('aria-label', label + ' of ' + entry.name);
  }

  function togglePlay(entry) {
    if (player.entry === entry) { stopPlayback(); return; }
    stopPlayback();
    startPlayback(entry);
  }

  // Decode the file again and keep only the analysed window, so at most one
  // minute of audio is held in memory for playback.
  function windowBuffer(entry) {
    var w = entry.analysisWindow;
    if (playCache && playCache.path === entry.path && playCache.startSec === w.startSec) {
      return Promise.resolve(playCache.buffer);
    }
    return invoke('read_audio', { path: entry.path }).then(function (bytes) {
      var buf = bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).buffer;
      return getAudioContext().decodeAudioData(buf);
    }).then(function (full) {
      var sr = full.sampleRate;
      var s0 = Math.floor(w.startSec * sr);
      var len = Math.max(1, Math.min(full.length - s0, Math.floor(w.lenSec * sr)));
      var out = getAudioContext().createBuffer(full.numberOfChannels, len, sr);
      for (var ch = 0; ch < full.numberOfChannels; ch++) {
        out.copyToChannel(full.getChannelData(ch).subarray(s0, s0 + len), ch);
      }
      playCache = { path: entry.path, startSec: w.startSec, buffer: out };
      return out;
    });
  }

  function startPlayback(entry) {
    if (!canPlay(entry)) return;
    player.entry = entry;
    player.loading = true;
    updatePlayButton(entry);
    windowBuffer(entry).then(function (buf) {
      if (player.entry !== entry || entry.removed) return;
      var ctx = getAudioContext();
      if (ctx.state === 'suspended') ctx.resume();
      var src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(getBuses().track);
      player.t0 = ctx.currentTime + 0.06;
      src.start(player.t0);
      src.onended = function () { if (player.source === src) stopPlayback(); };
      player.source = src;
      player.loading = false;
      updatePlayButton(entry);
      scheduleClicks();
      animatePlayhead();
    }, function (err) {
      if (player.entry !== entry) return;
      stopPlayback();
      showRowError(entry, 'Couldn’t play this file: ' + (err && err.message ? err.message : err));
    });
  }

  function stopPlayback() {
    var entry = player.entry;
    if (player.source) { player.source.onended = null; try { player.source.stop(); } catch (e) { /* already stopped */ } }
    clearClicks();
    cancelAnimationFrame(player.raf);
    player.entry = null;
    player.source = null;
    player.loading = false;
    if (entry) {
      entry.playPos = null;
      if (!entry.removed) { drawWaveform(entry); updatePlayButton(entry); }
    }
  }

  function getClickBuffer(ctx) {
    if (clickBuffer && clickBuffer.sampleRate === ctx.sampleRate) return clickBuffer;
    var len = Math.floor(ctx.sampleRate * 0.03);
    clickBuffer = ctx.createBuffer(1, len, ctx.sampleRate);
    var d = clickBuffer.getChannelData(0);
    for (var i = 0; i < len; i++) {
      d[i] = Math.sin(2 * Math.PI * 1600 * i / ctx.sampleRate) * Math.exp(-i / (ctx.sampleRate * 0.006)) * 0.9;
    }
    return clickBuffer;
  }

  function clearClicks() {
    player.clicks.forEach(function (n) { try { n.stop(); } catch (e) { /* not started */ } });
    player.clicks = [];
  }

  // (Re)schedule clicks from the current playback position to the end of the
  // window, on the grid anchored at the detected beat with the row's BPM.
  function scheduleClicks() {
    clearClicks();
    var entry = player.entry;
    if (!clickEnabled || !entry || !player.source || !(entry.bpm > 0)) return;
    var ctx = getAudioContext();
    var lenSec = entry.analysisWindow.lenSec;
    var period = 60 / entry.bpm;
    var first = (entry.beatOffset || 0) % period;
    var pos = Math.max(0, ctx.currentTime - player.t0);
    var buf = getClickBuffer(ctx);
    for (var t = first; t < lenSec; t += period) {
      if (t < pos + 0.03) continue;
      var s = ctx.createBufferSource();
      s.buffer = buf;
      s.connect(getBuses().click);
      s.start(player.t0 + t);
      player.clicks.push(s);
    }
  }

  function animatePlayhead() {
    var entry = player.entry;
    if (!entry || !player.source) return;
    var pos = Math.max(0, getAudioContext().currentTime - player.t0);
    entry.playPos = entry.analysisWindow.startSec + Math.min(pos, entry.analysisWindow.lenSec);
    drawWaveform(entry);
    player.raf = requestAnimationFrame(animatePlayhead);
  }

  // ---------- tag writing ----------
  // Nothing is written without a click on a Write button. Replacing a tag the
  // file already has, and Write all, each need a second click; a click that
  // lands within CONFIRM_MIN_DELAY_MS of the first (a double-click, a held key)
  // is ignored rather than taken as the confirmation.

  var CONFIRM_WINDOW_MS = 4000;
  var CONFIRM_MIN_DELAY_MS = 500;

  function hasExistingTag(entry) {
    return entry.tagBpm != null && String(entry.tagBpm).trim() !== '';
  }

  function needsReplaceConfirm(entry) {
    return hasExistingTag(entry) && !tagMatches(entry);
  }

  function disarmRow(entry) {
    if (entry.armTimer) clearTimeout(entry.armTimer);
    entry.armTimer = null;
    entry.armedAt = 0;
  }

  function onWriteClick(entry, btn) {
    if (entry.status !== 'done' || entry.writing) return;
    if (!needsReplaceConfirm(entry)) { writeTag(entry); return; }
    var now = Date.now();
    if (entry.armedAt) {
      if (now - entry.armedAt < CONFIRM_MIN_DELAY_MS) return;
      disarmRow(entry);
      writeTag(entry);
      return;
    }
    entry.armedAt = now;
    btn.classList.add('confirm');
    btn.innerHTML = ICON_TAG + ' Replace ' + escapeHtml(String(entry.tagBpm).trim()) + ' with ' + tagValueFor(entry) + '?';
    btn.title = 'Click again to replace the existing tag';
    entry.armTimer = setTimeout(function () {
      if (!entry.removed) renderResult(entry); else disarmRow(entry);
    }, CONFIRM_WINDOW_MS);
  }

  function writeTag(entry) {
    if (entry.bpm == null || entry.writing) return Promise.resolve(false);
    entry.writing = true;
    var btn = entry.el.result.querySelector('.write-btn');
    if (btn) { btn.classList.add('busy'); btn.disabled = true; btn.innerHTML = ICON_TAG + ' Writing…'; }
    return invoke('write_bpm', { path: entry.path, bpm: entry.bpm })
      .then(function (written) {
        entry.tagBpm = written;
        entry.tagRead = true;
        showRowError(entry, null);
        return true;
      }, function (err) {
        showRowError(entry, 'Couldn’t write the tag: ' + err);
        return false;
      })
      .then(function (ok) {
        entry.writing = false;
        if (!entry.removed) refreshRow(entry);
        return ok;
      });
  }

  function pendingWrites() {
    return queue.filter(function (e) {
      return e.status === 'done' && e.bpm != null && !tagMatches(e);
    });
  }

  // ---------- CSV export ----------
  // One row per analysed track, in list order, with the BPM as currently set
  // (detected, or corrected with ½× / 2× / typing). Tracks still queued or
  // analysing are left out. Writes only the CSV, never the audio files.

  var exportBtn = document.getElementById('btn-export');
  var EXPORT_LABEL = exportBtn.innerHTML;
  var exportBusy = false;
  var exportResetTimer = null;

  function exportable() {
    return queue.filter(function (e) { return e.status === 'done' || e.status === 'error'; });
  }

  function hasSetBpm(e) {
    return e.bpm != null && (e.status === 'done' || e.manual);
  }

  function updateExport() {
    if (exportBusy) return;
    var n = exportable().length;
    exportBtn.disabled = n === 0;
    var pending = queue.length - n;
    exportBtn.title = n === 0
      ? 'Analyse some tracks first, then save their BPMs to a CSV file.'
      : 'Save the BPM set for ' + n + ' track' + (n === 1 ? '' : 's') + ' to a CSV file' +
        (pending ? ' (' + pending + ' still analysing will be left out)' : '') + '. Doesn’t change any audio files.';
  }

  // Quote every field, and stop spreadsheet apps treating a cell that starts
  // with = + - @ as a formula.
  function csvCell(v, isText) {
    var s = v == null ? '' : String(v);
    if (isText && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  }

  function buildCsv(entries) {
    var header = ['File name', 'Path', 'Format', 'BPM', 'BPM (whole, as tagged)', 'Detected BPM', 'Confidence %', 'Source', 'Existing tag'];
    var lines = [header.map(function (h) { return csvCell(h, true); }).join(',')];
    entries.forEach(function (e) {
      var set = hasSetBpm(e);
      var source = e.manual ? 'Manual' : (set ? 'Detected' : 'Not set');
      lines.push([
        csvCell(e.name, true),
        csvCell(e.path, true),
        csvCell(e.ext, true),
        csvCell(set ? e.bpm.toFixed(1) : ''),
        csvCell(set ? Math.round(e.bpm) : ''),
        csvCell(e.detectedBpm != null ? e.detectedBpm.toFixed(1) : ''),
        csvCell(e.detectedBpm != null ? Math.round(e.confidence * 100) : ''),
        csvCell(source, true),
        csvCell(e.tagBpm, true)
      ].join(','));
    });
    return lines.join('\r\n') + '\r\n';
  }

  function flashExport(text, title) {
    exportBtn.textContent = text;
    if (title) exportBtn.title = title;
    clearTimeout(exportResetTimer);
    exportResetTimer = setTimeout(function () { exportBtn.innerHTML = EXPORT_LABEL; updateExport(); }, 3000);
  }

  exportBtn.addEventListener('click', function () {
    var entries = exportable();
    if (!entries.length || exportBusy) return;
    var d = new Date();
    var stamp = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    exportBusy = true;
    exportBtn.disabled = true;
    invoke('save_csv', { contents: buildCsv(entries), defaultName: 'tempyst-bpm-' + stamp + '.csv' })
      .then(function (savedPath) {
        exportBusy = false;
        exportBtn.disabled = false;
        if (savedPath) flashExport('Saved ' + entries.length + ' track' + (entries.length === 1 ? '' : 's'), 'Saved to ' + savedPath);
        else updateExport();
      }, function (err) {
        exportBusy = false;
        exportBtn.disabled = false;
        flashExport('Export failed', String(err && err.message ? err.message : err));
      });
  });

  var writeAllArmed = null;
  var writeAllArmedAt = 0;
  function updateWriteAll() {
    updateExport();
    if (writingAll) return;
    var n = pendingWrites().length;
    disarmWriteAll();
    writeAllBtn.disabled = n === 0;
    writeAllBtn.textContent = n === 0 ? 'All tagged' : 'Write all tags (' + n + ')';
  }

  function disarmWriteAll() {
    if (writeAllArmed) { clearTimeout(writeAllArmed); writeAllArmed = null; }
    writeAllArmedAt = 0;
    writeAllBtn.classList.remove('confirm');
  }

  writeAllBtn.addEventListener('click', function () {
    var targets = pendingWrites();
    if (!targets.length || writingAll) return;
    if (!writeAllArmed) {
      var replacing = targets.filter(needsReplaceConfirm).length;
      writeAllBtn.classList.add('confirm');
      writeAllBtn.textContent = 'Click again to write ' + targets.length + ' file' + (targets.length === 1 ? '' : 's') +
        (replacing ? ' (replaces ' + replacing + ' existing tag' + (replacing === 1 ? '' : 's') + ')' : '');
      writeAllArmedAt = Date.now();
      writeAllArmed = setTimeout(updateWriteAll, CONFIRM_WINDOW_MS);
      return;
    }
    if (Date.now() - writeAllArmedAt < CONFIRM_MIN_DELAY_MS) return;
    disarmWriteAll();
    writingAll = true;
    writeAllBtn.disabled = true;
    var i = 0, failed = 0;
    (function step() {
      if (i >= targets.length) {
        writingAll = false;
        updateWriteAll();
        if (failed) writeAllBtn.textContent = failed + ' failed — see rows';
        return;
      }
      var entry = targets[i++];
      writeAllBtn.textContent = 'Writing ' + i + ' / ' + targets.length + '…';
      if (entry.removed) { step(); return; }
      writeTag(entry).then(function (ok) { if (!ok) failed++; step(); });
    })();
  });

  // ---------- progress ----------

  function updateProgress() {
    var total = queue.length;
    var done = queue.filter(function (e) { return e.status === 'done' || e.status === 'error'; }).length;
    progressLabel.textContent = done + ' / ' + total + ' analysed';
    progressFill.style.width = total ? Math.round((done / total) * 100) + '%' : '0%';
    updateWriteAll();
  }

  // ---------- processing pipeline ----------

  function runQueue() {
    if (processing) return;
    processing = true;
    processNext();
  }

  function processNext() {
    var entry = queue.find(function (e) { return e.status === 'queued'; });
    if (!entry) { processing = false; return; }
    processEntry(entry).then(function () {
      updateProgress();
      processNext();
    });
  }

  function processEntry(entry) {
    setStatus(entry, 'reading', 'Reading file…');

    var tagPromise = invoke('read_bpm', { path: entry.path }).then(
      function (v) { entry.tagBpm = v; entry.tagRead = true; },
      function () { entry.tagRead = false; }
    );

    return invoke('read_audio', { path: entry.path })
      .then(function (bytes) {
        if (entry.removed) throw { removed: true };
        setStatus(entry, 'decoding', 'Decoding audio…');
        var buf = bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).buffer;
        return getAudioContext().decodeAudioData(buf);
      })
      .then(function (audioBuffer) {
        if (entry.removed) throw { removed: true };
        entry.duration = audioBuffer.duration;
        setStatus(entry, 'analyzing', 'Analysing tempo…');

        entry.waveformPeaks = buildWaveformPeaks(audioBuffer, 220);
        var windows = analysisWindows(audioBuffer);
        entry.analysisWindow = { startSec: windows[0].startSec, lenSec: windows[0].lenSec };
        drawWaveform(entry);

        var result = window.TempystTempo.detectBPMInWindows(windows);
        var used = windows[result.index];
        entry.analysisWindow = { startSec: used.startSec, lenSec: used.lenSec };
        drawWaveform(entry);
        return tagPromise.then(function () { return result; });
      })
      .then(function (result) {
        if (entry.removed) return;
        if (result.bpm === null) {
          entry.bpm = 120;
          entry.confidence = 0;
          entry.manual = false;
          setStatus(entry, 'error', 'No clear beat detected');
          showRowError(entry, 'Not enough rhythmic energy found in this track — set the BPM by ear before writing a tag.');
          renderResult(entry);
          return;
        }
        entry.bpm = result.bpm;
        entry.detectedBpm = result.bpm;
        entry.confidence = result.confidence;
        entry.beatOffset = result.beatOffset;
        setStatus(entry, 'done', 'Done');
        renderResult(entry);
      })
      .catch(function (err) {
        if (entry.removed || (err && err.removed)) return;
        setStatus(entry, 'error', 'Couldn’t decode');
        showRowError(entry, typeof err === 'string'
          ? err
          : 'Couldn’t decode this file — it may be corrupt or use an unsupported codec.');
      });
  }

  // ---------- input wiring ----------

  var dropZone = document.getElementById('drop-zone');
  var dropzoneDetails = document.getElementById('dropzone-details');

  (function initDropzoneToggle() {
    try {
      if (localStorage.getItem('tempyst-dropzone-open') === '1') dropzoneDetails.open = true;
    } catch (e) { /* storage unavailable, stay collapsed */ }
    dropzoneDetails.addEventListener('toggle', function () {
      try { localStorage.setItem('tempyst-dropzone-open', dropzoneDetails.open ? '1' : '0'); } catch (e) { /* ignore */ }
    });
  })();

  function pickFiles() { invoke('pick_files').then(addFilesToQueue); }
  function pickFolder() { invoke('pick_folder').then(addFilesToQueue); }

  document.getElementById('btn-files').addEventListener('click', pickFiles);
  document.getElementById('btn-folder').addEventListener('click', pickFolder);
  dropZone.addEventListener('click', pickFiles);
  dropZone.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickFiles(); }
  });

  // Native drag-drop: Tauri delivers real file-system paths for files and folders dropped anywhere in the window.
  listen('tauri://drag-enter', function () { document.body.classList.add('dragging'); });
  listen('tauri://drag-leave', function () { document.body.classList.remove('dragging'); });
  listen('tauri://drag-drop', function (event) {
    document.body.classList.remove('dragging');
    var paths = (event.payload && event.payload.paths) || [];
    if (paths.length) invoke('scan_paths', { paths: paths }).then(addFilesToQueue);
  });

  // Redraw waveforms on resize / theme change so canvases stay crisp and on-palette.
  var redrawTimer = null;
  function redrawAll() {
    clearTimeout(redrawTimer);
    redrawTimer = setTimeout(function () { queue.forEach(drawWaveform); }, 120);
  }
  window.addEventListener('resize', redrawAll);
  document.addEventListener('tempyst-themechange', redrawAll);
})();
