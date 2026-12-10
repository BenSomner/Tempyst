// Tempo estimation: spectral-flux onsets + autocorrelation.
//
// 1. Onset strength. A log-compressed STFT at ~200 frames/s; each frame's
//    positive change in energy across all frequency bins (spectral flux). Every
//    kind of hit counts (kick, snare, hats, strums, piano), not only the bass.
// 2. Periodicity. Autocorrelation of the onset curve over the whole segment, so
//    one-off accents and off-beats don't decide the result.
// 3. Tempo. Each candidate BPM is scored on the autocorrelation at 1-4 beat
//    periods plus the half-beat, then weighted by a log-normal preference
//    centred on 120 BPM to settle half/double-time ambiguity. The half-beat
//    term stops dense subdivisions (e.g. double-kick metal) from reading at
//    2/3 of the real tempo: the real beat has notes on its half-beat, the 2/3
//    reading's half-beat falls between them.
// 4. Confidence. How regular the pulse is, times how clearly the winner beats
//    the best tempo that isn't a simple multiple or fraction of it.
//
// Exposes window.TempystTempo:
//   detectBPM(monoData, sampleRate) -> { bpm: Number|null, confidence: 0..1, beatOffset }
//     beatOffset: seconds from the window start to the first beat
//   detectBPMInWindows([{ mono, sampleRate }, ...])
//     -> { bpm, confidence, index }: analyses each window and keeps the one
//        with the clearest pulse, so a beatless intro or breakdown in one
//        window doesn't decide the track.

(function () {
  "use strict";

  var TEMPO_MIN = 40;
  var TEMPO_MAX = 240;
  var TEMPO_STEP = 0.05;
  var PRIOR_CENTRE_BPM = 120;
  var PRIOR_WIDTH_OCTAVES = 0.7;
  var HARMONICS = 4;
  var HALF_BEAT_WEIGHT = 1;
  var FFT_SIZE = 1024;
  var FRAMES_PER_SEC = 200;
  var FLUX_LAG = 2;                 // compare each frame with the one 2 hops back (~10 ms)
  var TARGET_RATE = 22050;
  var LOW_BAND_HZ = 150;            // kick/bass band used to place the beat grid
  var MIN_PULSE_STRENGTH = 0.06;    // below this there's no usable beat
  var NOISE_SIGMAS = 5;             // ...and it must clear random noise by this much (noise ~ 1/sqrt(frames))
  var STRONG_PULSE = 0.4;           // pulse strength treated as fully regular
  var RELATED_RATIOS = [1 / 4, 1 / 3, 1 / 2, 2 / 3, 3 / 4, 1, 4 / 3, 3 / 2, 2, 3, 4];
  var RELATED_TOLERANCE = 0.04;

  // ---------- FFT (iterative radix-2, in place) ----------

  var fftCache = {};
  function fftTables(n) {
    if (fftCache[n]) return fftCache[n];
    var bits = Math.round(Math.log2(n));
    var rev = new Uint32Array(n);
    for (var i = 0; i < n; i++) {
      var r = 0;
      for (var b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      rev[i] = r;
    }
    var cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (i = 0; i < n / 2; i++) {
      cos[i] = Math.cos(-2 * Math.PI * i / n);
      sin[i] = Math.sin(-2 * Math.PI * i / n);
    }
    var win = new Float64Array(n);
    for (i = 0; i < n; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
    fftCache[n] = { rev: rev, cos: cos, sin: sin, win: win };
    return fftCache[n];
  }

  function fftInPlace(re, im, t) {
    var n = re.length, i, j, tmp;
    for (i = 0; i < n; i++) {
      j = t.rev[i];
      if (j > i) {
        tmp = re[i]; re[i] = re[j]; re[j] = tmp;
        tmp = im[i]; im[i] = im[j]; im[j] = tmp;
      }
    }
    for (var size = 2; size <= n; size <<= 1) {
      var halfSize = size >> 1, step = n / size;
      for (var start = 0; start < n; start += size) {
        for (var k = 0; k < halfSize; k++) {
          var wr = t.cos[k * step], wi = t.sin[k * step];
          var a = start + k, b = a + halfSize;
          var xr = re[b] * wr - im[b] * wi;
          var xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  }

  // ---------- onset strength ----------

  function decimate(data, sampleRate) {
    var factor = Math.max(1, Math.floor(sampleRate / TARGET_RATE));
    if (factor === 1) return { data: data, rate: sampleRate };
    var len = Math.floor(data.length / factor);
    var out = new Float32Array(len);
    for (var i = 0, j = 0; i < len; i++) {
      var s = 0;
      for (var k = 0; k < factor; k++) s += data[j++];
      out[i] = s / factor;
    }
    return { data: out, rate: sampleRate / factor };
  }

  function spectralFlux(data, rate) {
    var n = FFT_SIZE, half = n / 2;
    var hop = Math.max(1, Math.round(rate / FRAMES_PER_SEC));
    var frames = Math.floor((data.length - n) / hop) + 1;
    if (frames < FLUX_LAG + 8) return null;

    var sumSq = 0;
    for (var i = 0; i < data.length; i++) sumSq += data[i] * data[i];
    var rms = Math.sqrt(sumSq / data.length);
    if (rms < 1e-6) return null;
    var gain = 0.1 / rms;  // level-independent: quiet and loud masters score alike

    var t = fftTables(n);
    var re = new Float64Array(n), im = new Float64Array(n);
    var ring = [];
    for (i = 0; i <= FLUX_LAG; i++) ring.push(new Float32Array(half));
    var flux = new Float32Array(frames);
    var lowFlux = new Float32Array(frames);   // kick/bass band only, for beat placement
    var lowBins = Math.max(2, Math.round(LOW_BAND_HZ * n / rate));

    for (var f = 0; f < frames; f++) {
      var off = f * hop;
      for (i = 0; i < n; i++) { re[i] = data[off + i] * t.win[i] * gain; im[i] = 0; }
      fftInPlace(re, im, t);
      var cur = ring[f % ring.length];
      var old = ring[(f + 1) % ring.length];  // the spectrum FLUX_LAG frames back
      var sum = 0, lowSum = 0;
      for (var b = 1; b < half; b++) {
        var mag = Math.sqrt(re[b] * re[b] + im[b] * im[b]);
        var l = Math.log(1 + 10 * mag);
        if (f >= FLUX_LAG) {
          var d = l - old[b];
          if (d > 0) { sum += d; if (b <= lowBins) lowSum += d; }
        }
        cur[b] = l;
      }
      flux[f] = sum;
      lowFlux[f] = lowSum;
    }
    // A frame's flux peaks when an onset reaches the centre of its window.
    return { onset: flux, lowOnset: lowFlux, fps: rate / hop, frameLatency: (n / 2) / rate };
  }

  // Light smoothing, then remove the slow loudness trend (1 s moving mean) and
  // keep only the rises above it.
  function conditionOnsets(x, fps) {
    var n = x.length, i;
    var kern = [1, 2, 3, 2, 1];
    var sm = new Float64Array(n);
    for (i = 0; i < n; i++) {
      var s = 0, w = 0;
      for (var k = -2; k <= 2; k++) {
        var j = i + k;
        if (j >= 0 && j < n) { s += x[j] * kern[k + 2]; w += kern[k + 2]; }
      }
      sm[i] = s / w;
    }
    var prefix = new Float64Array(n + 1);
    for (i = 0; i < n; i++) prefix[i + 1] = prefix[i] + sm[i];
    var halfWin = Math.max(1, Math.round(fps * 0.5));
    var out = new Float64Array(n);
    for (i = 0; i < n; i++) {
      var lo = Math.max(0, i - halfWin), hi = Math.min(n, i + halfWin + 1);
      var mean = (prefix[hi] - prefix[lo]) / (hi - lo);
      out[i] = Math.max(0, sm[i] - mean);
    }
    return out;
  }

  // ---------- periodicity ----------

  function autocorrelation(x, maxLag) {
    var n = x.length, i, mean = 0;
    for (i = 0; i < n; i++) mean += x[i];
    mean /= n;
    var z = new Float64Array(n);
    for (i = 0; i < n; i++) z[i] = x[i] - mean;
    var acf = new Float64Array(maxLag + 2);
    for (var lag = 0; lag <= maxLag + 1; lag++) {
      var s = 0, m = n - lag;
      for (i = 0; i < m; i++) s += z[i] * z[i + lag];
      acf[lag] = s / m;
    }
    var zero = acf[0];
    if (zero <= 0) return null;
    for (lag = 0; lag < acf.length; lag++) acf[lag] /= zero;
    return acf;
  }

  function prior(bpm, width) {
    var o = Math.log2(bpm / PRIOR_CENTRE_BPM) / width;
    return Math.exp(-0.5 * o * o);
  }

  // Where the beats fall: the offset (seconds from the window start) of the
  // pulse grid at this tempo that lines up with the most onset energy. Used to
  // line up the playback click with the music. Off-beat hi-hats can out-score
  // the beat itself, so the grid and the same grid shifted half a beat are
  // then compared on the kick/bass band, which nearly always lands on the beat.
  function gridSum(x, off, period) {
    var sum = 0;
    for (var t = off; t < x.length; t += period) sum += x[Math.round(t)] || 0;
    return sum;
  }

  function beatPhase(onset, lowOnset, fps, bpm) {
    var period = 60 * fps / bpm;
    var bestOff = 0, bestSum = -1;
    for (var off = 0; off < period; off += 0.25) {
      var sum = gridSum(onset, off, period);
      if (sum > bestSum) { bestSum = sum; bestOff = off; }
    }
    var shifted = (bestOff + period / 2) % period;
    if (gridSum(lowOnset, shifted, period) > gridSum(lowOnset, bestOff, period) * 1.1) bestOff = shifted;
    return bestOff / fps;
  }

  function isRelated(ratio) {
    for (var i = 0; i < RELATED_RATIOS.length; i++) {
      if (Math.abs(ratio / RELATED_RATIOS[i] - 1) < RELATED_TOLERANCE) return true;
    }
    return false;
  }

  // ---------- main ----------

  function analyse(monoData, sampleRate, opts) {
    var priorWidth = (opts && opts.priorWidth) || PRIOR_WIDTH_OCTAVES;
    var dec = decimate(monoData, sampleRate);
    var sf = spectralFlux(dec.data, dec.rate);
    if (!sf) return null;
    var fps = sf.fps;
    var onset = conditionOnsets(sf.onset, fps);

    var maxLag = Math.min(Math.ceil(HARMONICS * 60 * fps / TEMPO_MIN), Math.floor(onset.length / 2));
    if (maxLag < Math.ceil(60 * fps / TEMPO_MAX) + 2) return null;
    var acf = autocorrelation(onset, maxLag);
    if (!acf) return null;

    // Catmull-Rom interpolation: smooth between lags, so peaks aren't
    // snapped to whole frames (which would bias the BPM by ~0.1).
    function acfAt(lag) {
      var i = Math.floor(lag), f = lag - i;
      var p0 = acf[Math.max(0, i - 1)], p1 = acf[i], p2 = acf[i + 1], p3 = acf[Math.min(acf.length - 1, i + 2)];
      return p1 + 0.5 * f * (p2 - p0 + f * (2 * p0 - 5 * p1 + 4 * p2 - p3 + f * (3 * (p1 - p2) + p3 - p0)));
    }

    var count = Math.round((TEMPO_MAX - TEMPO_MIN) / TEMPO_STEP) + 1;
    var raw = new Float64Array(count), score = new Float64Array(count);
    var best = -1;
    for (var c = 0; c < count; c++) {
      var bpm = TEMPO_MIN + c * TEMPO_STEP;
      var tau = 60 * fps / bpm;
      var s = 0, used = 0;
      for (var k = 1; k <= HARMONICS; k++) {
        var lag = k * tau;
        if (lag > maxLag) break;
        s += acfAt(lag);
        used++;
      }
      s += HALF_BEAT_WEIGHT * acfAt(tau / 2);
      raw[c] = used ? Math.max(0, s / (used + HALF_BEAT_WEIGHT)) : 0;
      score[c] = raw[c] * prior(bpm, priorWidth);
      if (best < 0 || score[c] > score[best]) best = c;
    }

    // Sub-step refinement: parabola through the peak of the unweighted score
    // (the preference curve's slope would otherwise pull it towards 120).
    var pos = best;
    if (best > 0 && best < count - 1) {
      var y0 = raw[best - 1], y1 = raw[best], y2 = raw[best + 1];
      var den = y0 - 2 * y1 + y2;
      if (den < 0) pos = best + 0.5 * (y0 - y2) / den;
    }
    var bestBpm = TEMPO_MIN + pos * TEMPO_STEP;
    var beatOffset = beatPhase(onset, conditionOnsets(sf.lowOnset, fps), fps, bestBpm) + sf.frameLatency;

    var strength = raw[best];
    var rival = 0;
    for (c = 0; c < count; c++) {
      if (score[c] <= rival) continue;
      if (!isRelated((TEMPO_MIN + c * TEMPO_STEP) / bestBpm)) rival = score[c];
    }
    var distinct = score[best] > 0 ? Math.max(0, 1 - rival / score[best]) : 0;
    var regular = Math.min(1, strength / STRONG_PULSE);

    function rawAt(b) {
      var c2 = Math.round((b - TEMPO_MIN) / TEMPO_STEP);
      return c2 >= 0 && c2 < count ? raw[c2] : null;
    }

    return {
      bpm: bestBpm,
      frames: onset.length,
      beatOffset: beatOffset,
      rawAt: rawAt,
      strength: strength,
      distinct: distinct,
      confidence: Math.sqrt(regular * distinct)
    };
  }

  function hasPulse(r) {
    return !!r && r.strength >= Math.max(MIN_PULSE_STRENGTH, NOISE_SIGMAS / Math.sqrt(r.frames));
  }

  function detectBPM(monoData, sampleRate) {
    var r = analyse(monoData, sampleRate);
    if (!hasPulse(r)) return { bpm: null, confidence: 0 };
    return { bpm: Math.round(r.bpm * 10) / 10, confidence: r.confidence, beatOffset: r.beatOffset };
  }

  function detectBPMInWindows(windows) {
    var best = null, bestIndex = 0;
    for (var i = 0; i < windows.length; i++) {
      var r = analyse(windows[i].mono, windows[i].sampleRate);
      if (hasPulse(r) && (!best || r.strength > best.strength)) { best = r; bestIndex = i; }
    }
    if (!best) return { bpm: null, confidence: 0, index: 0 };
    return { bpm: Math.round(best.bpm * 10) / 10, confidence: best.confidence, index: bestIndex, beatOffset: best.beatOffset };
  }

  window.TempystTempo = { detectBPM: detectBPM, detectBPMInWindows: detectBPMInWindows, analyse: analyse };
})();
