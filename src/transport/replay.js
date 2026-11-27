// Replay of a recorded episode bundle (docs/design/WEB_HUD.md sections 7 and 8.4).
//
// A bundle is `episodes/<id>/{episode.json, frames.bin, model.mjb}` written by tools/web/export_episode.py. The rows
// are replayed on the wall clock they were recorded at (a row fires at `t_wall - t0`). Frames are placed on the same
// clock when the bundle says how (`frames.hz` and `frames.t_rel0`: frame i is at `t_rel0 + i / hz`); otherwise the
// player maps its wall clock to sim time through the rows' own (t_wall, t) pairs and finds the frames by their sim
// time. Either way `qpos` is interpolated linearly between frames. Seeking hands the rows up to the target to the app, which rebuilds the HUD state by
// reducing them from scratch (the reducer is pure, so a seek and a straight play end in the same state). The player adds
// one kind of row the recording does not hold: a `hold` at the start of each span in which the playhead waited for the
// decider (the engine writes that span only when the answer lands; `holdRows`), so a replay shows the arm standing.
// The clock skims the long waits (model/skim.js): through the core of a wait the recorded seconds pass faster than the
// screen's, while everything a visitor should watch keeps the recorded pace; the chosen speed multiplies both.

import { isObj, num, clamp } from '../util/format.js';
import { rowActor, learnedIds, holdRows, shutdownRow } from '../model/pipeline.js';
import { planSkim, advance, rateAt, spanAt, SKIM_DEFAULTS } from '../model/skim.js';

// half speed lets a burst of JEV's decisions be followed; the faster ones skim the waiting
export const SPEEDS = [0.5, 1, 2, 4];

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.arrayBuffer();
}

/** `frames.bin`: little-endian float32, `n x (1 + nq)` (the sim time, then qpos); `hz` / `t_rel0` place frame i on
 * the playback clock at `t_rel0 + i / hz` when the bundle gives them. */
export function parseFrames(buffer, nq, n = null, hz = null, tRel0 = 0) {
  const stride = 1 + nq;
  const count = Math.floor(buffer.byteLength / 4 / stride);
  const total = n != null ? Math.min(n, count) : count;
  let data;
  if (LITTLE_ENDIAN) {
    data = new Float32Array(buffer, 0, total * stride);
  } else {
    const view = new DataView(buffer);
    data = new Float32Array(total * stride);
    for (let i = 0; i < data.length; i++) data[i] = view.getFloat32(4 * i, true);
  }
  return { n: total, nq, stride, data, t_first: total ? data[0] : 0, t_last: total ? data[(total - 1) * stride] : 0,
    hz: hz != null && hz > 0 ? hz : null, t_rel0: tRel0 ?? 0 };
}

/**
 * Load a bundle from the URL of its `episode.json`: `{meta, scene, library, rows, frames, modelBytes, errors}`. A
 * missing or unreadable `frames.bin` or `model.mjb` leaves `frames` / `modelBytes` null (with the reason in
 * `errors`): the HUD replays the rows without the 3-D mirror.
 */
export async function loadBundle(url) {
  const base = new URL(url, document.baseURI);
  const res = await fetch(base);
  if (!res.ok) throw new Error(`episode ${base.pathname}: ${res.status} ${res.statusText}`);
  const json = await res.json();
  // the scene dict may sit under `scene` (section 7) or beside a plain scene name
  const scene = isObj(json.scene) ? json.scene : isObj(json.scene_dict) ? json.scene_dict : null;
  const meta = {
    format: json.format ?? null,
    id: json.id ?? null,
    title: json.title ?? null,
    scene: scene?.name ?? (typeof json.scene === 'string' ? json.scene : null) ?? json.scene_name ?? null,
    seed: json.seed ?? null,
    outcome: json.outcome ?? null,
    t0_wall: num(json.t0_wall),
    duration_s: num(json.duration_s),
    notes: Array.isArray(json.notes) ? json.notes.map(String) : [],
    stats: isObj(json.stats) ? json.stats : null,
    url: base.href,
  };
  const rows = (Array.isArray(json.rows) ? json.rows : []).filter(isObj);
  const errors = [];
  let frames = null;
  const fr = isObj(json.frames) ? json.frames : null;
  if (fr && fr.url) {
    const nq = num(fr.nq) ?? num(scene?.nq);
    if (nq == null) errors.push('frames: nq unknown');
    else {
      try {
        frames = parseFrames(await fetchBuffer(new URL(fr.url, base)), nq, num(fr.n), num(fr.hz), num(fr.t_rel0, 0));
      } catch (e) {
        errors.push(`frames: ${e.message}`);
      }
    }
  }
  let modelBytes = null;
  if (json.model_url) {
    try {
      modelBytes = await fetchBuffer(new URL(json.model_url, base));
    } catch (e) {
      errors.push(`model: ${e.message}`);
    }
  }
  // the judge's scorecard of the episode (export_episode.py score_of), or null for a bundle without one
  const score = isObj(json.score) && isObj(json.score.primary) ? json.score : null;
  return { meta, scene, library: Array.isArray(json.library) ? json.library : [], rows, frames, modelBytes, errors, score };
}

/** The bundle's library as it stood when the episode began: the motions the recording learned come back at their run end. */
export function initialLibrary(bundle) {
  const learned = learnedIds(bundle.rows);
  return (bundle.library || []).filter((it) => isObj(it) && !learned.has(String(it.id)));
}

function upperBound(sorted, x) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The time bar's ticks of rows in playing order, `[{t, who}]`: an episode's end closes it until the next start, and the
 * rows in between that only report the shutdown get none (pipeline.js shutdownRow). In a bundle with a scorecard
 * (`scored`) the scene machines' ticks are left out: the card's own ticks mark the trials, and only up to the playhead
 * (feed.js), where these would tell the whole game in advance. */
function eventTicks(rows, rel, scored = false) {
  const out = [];
  let closed = false;
  rows.forEach((r, i) => {
    if (r.kind === 'task/episode_start') closed = false;
    const who = (closed && shutdownRow(r)) || (scored && r.kind === 'scene/component') ? null : rowActor(r);
    if (who) out.push({ t: rel[i], who });
    if (r.kind === 'task/episode_end') closed = true;
  });
  return out;
}

/**
 * A playback clock over a bundle, at one of `SPEEDS`. `handlers`: `onRows(rows)` (rows that became due, in order),
 * `onSeek(t_rel, rows)` (a seek: the rows up to the target, to rebuild the state from), `onTime(t_rel)`,
 * `onState({playing, speed, skim})`, `onEnd()`. The app calls `step(nowMs)` once per animation frame; it returns the
 * clock, the mirrored `qpos` and the skim at the playhead (`rate`, `span`). `opts.skim`: the skim profile
 * (model/skim.js skimProfile; null plans no skim), `opts.skimOn`: whether the clock skims at the start (default true).
 */
export function createPlayer(bundle, handlers = {}, opts = {}) {
  const meta = bundle.meta || {};
  // rows in wall order, the holds among them; a row without a wall stamp keeps its place after the row before it
  const rows = [];
  let lastWall = null;
  [...bundle.rows, ...holdRows(bundle.rows)].forEach((r, i) => {
    const tw = num(r.t_wall);
    if (tw != null) lastWall = tw;
    rows.push({ r, i, tw: tw ?? lastWall ?? 0 });
  });
  rows.sort((a, b) => a.tw - b.tw || a.i - b.i);
  const t0 = meta.t0_wall ?? (rows.length ? rows[0].tw : 0);
  const rel = rows.map((x) => x.tw - t0);
  const ordered = rows.map((x) => x.r);

  // wall -> sim time: the rows' (t_wall, t) pairs, kept where the sim time does not go back (an event row carries its
  // own, older stamp); outside the pairs the sim runs at wall speed
  const pairs = [];
  for (let i = 0; i < ordered.length; i++) {
    const t = num(ordered[i].t);
    if (t == null) continue;
    if (!pairs.length || (t >= pairs[pairs.length - 1][1] && rel[i] > pairs[pairs.length - 1][0])) pairs.push([rel[i], t]);
  }
  const frames = bundle.frames && bundle.frames.n > 0 ? bundle.frames : null;
  const qpos = frames ? new Float64Array(frames.nq) : null;
  const framesSpan = frames && pairs.length ? Math.max(0, frames.t_last - pairs[pairs.length - 1][1]) : 0;
  const duration = Math.max(meta.duration_s ?? 0, rel.length ? rel[rel.length - 1] : 0) + (meta.duration_s == null ? framesSpan : 0);

  const skimPlan = opts.skim === null ? { spans: [], busy: [], waits: [] }
    : planSkim({ rows: ordered, rel, frames, scene: bundle.scene, duration, profile: opts.skim ?? SKIM_DEFAULTS });
  const spans = skimPlan.spans;

  let tRel = 0;
  let idx = 0;
  let playing = false;
  let speed = 1;
  let skimOn = opts.skimOn !== false;
  let last = null;
  const timeCbs = [];

  function simAt(t) {
    if (frames && frames.hz) {
      // the frames are on the playback clock: their own sim time is exact
      const x = (t - frames.t_rel0) * frames.hz;
      if (frames.n < 2) return frames.t_first;
      if (x >= 0 && x <= frames.n - 1) {
        const i = Math.min(frames.n - 2, Math.floor(x));
        const f = x - i;
        return frames.data[i * frames.stride] + (frames.data[(i + 1) * frames.stride] - frames.data[i * frames.stride]) * f;
      }
    }
    if (!pairs.length) return frames ? frames.t_first + t : null;
    if (t <= pairs[0][0]) return pairs[0][1] - (pairs[0][0] - t);
    const n = pairs.length;
    if (t >= pairs[n - 1][0]) return pairs[n - 1][1] + (t - pairs[n - 1][0]);
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pairs[mid][0] <= t) lo = mid;
      else hi = mid;
    }
    const [a, ta] = pairs[lo];
    const [b, tb] = pairs[hi];
    return ta + ((tb - ta) * (t - a)) / (b - a);
  }

  /** The playback clock (seconds of the time bar) at which the sim time `tSim` is reached: the inverse of `simAt`, for
   * the scorecard's rows, which carry only their sim time (their ticks, and a seek to just before one). The first
   * moment the sim reaches it; clamped to the bar. */
  function relAt(tSim) {
    const ts = num(tSim);
    if (ts == null) return null;
    const out = (v) => clamp(v, 0, duration);
    if (frames && frames.hz && frames.n >= 2) {
      const { data, stride, n } = frames;
      if (ts >= data[0] && ts <= data[(n - 1) * stride]) {
        // the first frame at or past `ts`, and the one before it
        let lo = 0;
        let hi = n - 1;
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          if (data[mid * stride] < ts) lo = mid;
          else hi = mid;
        }
        const ta = data[lo * stride];
        const tb = data[hi * stride];
        const f = ts <= ta ? 0 : tb > ta ? (ts - ta) / (tb - ta) : 1;
        return out(frames.t_rel0 + (lo + clamp(f, 0, 1)) / frames.hz);
      }
    }
    if (!pairs.length) return frames ? out(ts - frames.t_first) : null;
    const np = pairs.length;
    if (ts <= pairs[0][1]) return out(pairs[0][0] - (pairs[0][1] - ts));
    if (ts >= pairs[np - 1][1]) return out(pairs[np - 1][0] + (ts - pairs[np - 1][1]));
    let lo = 0;
    let hi = np - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pairs[mid][1] < ts) lo = mid;
      else hi = mid;
    }
    const [a, ta] = pairs[lo];
    const [b, tb] = pairs[hi];
    return out(tb > ta ? a + ((b - a) * (ts - ta)) / (tb - ta) : b);
  }

  function frameAt(tSim) {
    if (!frames || tSim == null) return null;
    const { data, stride, n, nq } = frames;
    let i;
    if (tSim <= data[0]) i = 0;
    else if (tSim >= data[(n - 1) * stride]) i = n - 1;
    else {
      let lo = 0;
      let hi = n - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (data[mid * stride] <= tSim) lo = mid;
        else hi = mid;
      }
      const ta = data[lo * stride];
      const tb = data[hi * stride];
      const f = tb > ta ? (tSim - ta) / (tb - ta) : 0;
      const oa = lo * stride + 1;
      const ob = hi * stride + 1;
      for (let k = 0; k < nq; k++) qpos[k] = data[oa + k] + (data[ob + k] - data[oa + k]) * f;
      return qpos;
    }
    const o = i * stride + 1;
    for (let k = 0; k < nq; k++) qpos[k] = data[o + k];
    return qpos;
  }

  /** The frame at the playback clock, for frames placed on it (`hz`). */
  function frameAtRel(t) {
    const { data, stride, n, nq } = frames;
    const x = clamp((t - frames.t_rel0) * frames.hz, 0, n - 1);
    const i = Math.min(Math.max(0, n - 2), Math.floor(x));
    const f = n > 1 ? x - i : 0;
    const oa = i * stride + 1;
    const ob = Math.min(n - 1, i + 1) * stride + 1;
    for (let k = 0; k < nq; k++) qpos[k] = data[oa + k] + (data[ob + k] - data[oa + k]) * f;
    return qpos;
  }

  function emitState() {
    handlers.onState?.({ playing, speed, skim: skimOn });
  }

  const player = {
    t0,
    duration,
    rows: ordered,
    /** Event ticks for the time bar: `[{t, who}]` in seconds from the start (none for the rows that, after an episode's
     * end, only report the shutdown: the reducer leaves them out too). */
    ticks: eventTicks(ordered, rel, !!bundle.score),
    get playing() { return playing; },
    get speed() { return speed; },
    get time() { return tRel; },
    /** The skim plan (`spans`: the cores that play faster, model/skim.js planSkim) and whether the clock skims now. */
    skim: skimPlan,
    get skimOn() { return skimOn; },
    simAt,
    relAt,
    step(nowMs = performance.now()) {
      // animation-frame and timer stamps can interleave by a few ms: the clock never steps back; through a skimmed core
      // the recorded seconds run faster than the screen's (the chosen speed multiplies both)
      if (playing && last != null) {
        const dt = (Math.max(0, nowMs - last) / 1000) * speed;
        tRel = skimOn ? advance(spans, tRel, dt, duration) : Math.min(duration, tRel + dt);
      }
      last = nowMs;
      if (idx < ordered.length && rel[idx] <= tRel) {
        const due = [];
        while (idx < ordered.length && rel[idx] <= tRel) due.push(ordered[idx++]);
        handlers.onRows?.(due);
      }
      if (playing && tRel >= duration) {
        playing = false;
        emitState();
        handlers.onEnd?.();
      }
      const tSim = simAt(tRel);
      for (const cb of timeCbs) cb(tRel);
      handlers.onTime?.(tRel);
      const span = skimOn ? spanAt(spans, tRel) : null;
      return { t_rel: tRel, t_wall: t0 + tRel, t_sim: tSim, qpos: frames && frames.hz ? frameAtRel(tRel) : frameAt(tSim), playing, duration,
        rate: span ? rateAt(spans, tRel) : 1, span };
    },
    play() {
      if (tRel >= duration) player.seek(0);
      playing = true;
      last = null;
      emitState();
    },
    pause() {
      playing = false;
      emitState();
    },
    toggle() {
      if (playing) player.pause();
      else player.play();
    },
    /** The rows handed over so far (by `step` or a seek), in order: what the world looks like at the clock. */
    playedRows() {
      return ordered.slice(0, idx);
    },
    seek(t) {
      tRel = clamp(num(t, 0), 0, duration);
      idx = upperBound(rel, tRel);
      last = null;
      handlers.onSeek?.(tRel, ordered.slice(0, idx));
    },
    setSpeed(n) {
      const v = num(n, 1);
      speed = SPEEDS.includes(v) ? v : 1;
      emitState();
    },
    /** Skim the long waits (true) or play every second at the chosen speed (false). */
    setSkim(on) {
      skimOn = !!on;
      last = null;
      emitState();
    },
    onTime(cb) {
      timeCbs.push(cb);
      return () => {
        const i = timeCbs.indexOf(cb);
        if (i >= 0) timeCbs.splice(i, 1);
      };
    },
  };
  return player;
}
