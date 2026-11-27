// Skimming the long waits of a replay (docs/design/WEB_HUD.md section 8.6). A recorded episode spends much of its time
// waiting for a model: the LLM thinking between two calls, and DM building the menu of a question (it decides every
// candidate motion in turn while the robot stands). The replay plays the middle of such a wait faster, and everything a
// visitor should watch at the speed it happened.
//
// A stretch is skimmed only when all of these hold:
//   * it lies inside one wait: an LLM thinking gap (a call's answer .. the next call) or a menu build (the call
//     `jev_query_options` .. its answer); many short thoughts in a row are never joined into one long one;
//   * the robot stands: its joints and base move less than the thresholds (measured on the bundle's own frames);
//   * no motion runs: DM's edits, re-edits, watch checks, re-decisions and the real-time lane always play at 1x
//     (a motion runs from its plan to its run end, and every such record keeps a 1x window around it);
//   * nothing to read or see lands: the LLM's words (a reading time by their length), an engine or task event, a
//     gate, a scene machine's event, a sudden move of the world (an object jumping, tipping over or falling);
//   * the episode's first seconds have passed (its scene is shown at 1x first), and the episode's own `keep` ranges
//     (episodes/skim.json) do not cover it.
// What is left of a wait must be long enough (`minWaitS`, per kind); its first `leadS` and last `tailS` seconds stay at
// 1x so that what started the wait and what ended it are seen, and only the core between them plays at `k`, eased in
// and out. While the world itself moves (a belt, a swing, an object sliding on the table) the core plays at `kWorld`,
// which a scene family can set lower (the real-time scenes: their world would race along). The clock shown stays the
// recording's own: a skim shortens the watching, not the times the page reports.
//
// Everything here is pure (no DOM): the replay builds the plan once per bundle, the tests import it in node.

import { isObj, num, clamp } from '../util/format.js';

export const SKIM_DEFAULTS = Object.freeze({
  minWaitS: Object.freeze({ llm: 8, dm: 6 }),  // a wait's piece skims only from this long (the LLM's short thoughts never)
  leadS: 1.5,             // the first seconds of a piece at 1x: what started the wait
  tailS: 1.5,             // its last seconds at 1x: the answer arriving
  minCoreS: 2.5,          // a core shorter than this is not worth a change of pace
  introS: 8,              // nothing skims before this: the scene is seen at 1x first
  k: 6,                   // the core's factor while the world stands still
  kMax: 10,               // a long core plays faster, up to this, so that it lasts about `targetCoreS`
  targetCoreS: 4,
  kWorld: 6,              // the core's factor while the world moves (objects, a belt); a scene family may lower it
  kWorldMax: 6,
  rampPerK: 0.35,         // the ease in and out of a core, in recorded seconds per unit of (k + 1): about 0.7 s on screen
  // the robot "moves" above these (the standing balance stays below 0.05 rad/s; a motion runs at 0.5..9 rad/s)
  robotJointRadS: 0.15,
  robotBaseMS: 0.03,
  robotYawRadS: 0.1,
  robotMinFrames: 3,      // a blip shorter than this many frames is no motion
  robotPadS: 0.6,         // a motion keeps 1x this long before and after it
  worldSpeed: 0.01,       // m/s (or rad/s for a hinge): the world moves above this (a resting object reads exactly 0)
  worldFastSpeed: 0.15,   // a sudden move (an object jumping, tipping, falling) above this keeps 1x around it
  worldFastPadS: 1.0,
  keep: Object.freeze([]),  // [[a, b], ...] seconds of the bar that always play at 1x (an episode's own choice)
  skim: Object.freeze([]),  // [[a, b], ...] seconds that skim even if shorter than `minWaitS` (never over a 1x rule)
});

// the scene families with their own pace: the real-time scenes (group C) keep their moving world near 1x (their world
// moves fast all the time, so a fast move is no event there), never skim a still one beyond `k`, and show their world
// for a while before anything skims
const REAL_TIME = { kWorld: 2.5, kWorldMax: 2.5, kMax: 6, worldFastSpeed: Infinity };
export const SCENE_PROFILES = Object.freeze([
  { prefix: 'papers/c1_', profile: { ...REAL_TIME, introS: 30 } },   // a few items ride the belt first
  { prefix: 'papers/c2_', profile: { ...REAL_TIME, introS: 20 } },   // the maze and the ball in it
  { prefix: 'papers/c3_', profile: { ...REAL_TIME, introS: 20 } },   // the balloon drifting down
  { prefix: 'papers/c4_', profile: { ...REAL_TIME, introS: 40 } },   // the first balls launched
  { prefix: 'papers/c5_', profile: { ...REAL_TIME, introS: 20 } },   // the pan and the thing on it
  { prefix: 'papers/c6_', profile: { ...REAL_TIME, introS: 25 } },   // the banana swinging
]);

// records that keep a 1x window around them: [seconds before, seconds after]
const TRACE_WINDOW = [1.0, 2.0];
const TRACE_WINDOW_PLAN = [1.5, 1.5];          // a motion about to start: its call and the plan arriving
const TRACE_WINDOW_RUN_END = [1.0, 2.5];
const EVENT_WINDOW = [0.5, 2.5];               // an engine event: accepted, refused, success, fail, a changed scene
const TASK_WINDOW = [1.0, 3.0];
const GATE_WINDOW = [1.0, 3.0];
const SCENE_WINDOW = [0.5, 2.0];
const HOLD_WINDOW = [0.5, 2.0];
const WORDS_WINDOW_BEFORE = 0.5;
const WORDS_READ_CPS = 15;                     // reading speed: characters per second
const WORDS_READ_MIN_S = 2.5;
const WORDS_READ_MAX_S = 8;
// a scene machine's events that come on their own clock (a belt spawning and retiring items, a swing turning, a ball
// crossing maze cells): no reason to keep 1x for them; every other event of a scene machine does
const SCENE_PERIODIC = new Set(['spawn', 'retire', 'turn', 'cell']);
const ROBOT_JOINT = /^(left_|right_|waist_|neck|head)/;
const SUBSTEP_S = 0.02;                        // the clock integrates the rate in steps of this many screen seconds

/** The profile of an episode: the defaults, its scene family's, then its own entry of episodes/skim.json (`own`). */
export function skimProfile(sceneName, own = null) {
  const out = { ...SKIM_DEFAULTS, minWaitS: { ...SKIM_DEFAULTS.minWaitS } };
  const name = String(sceneName ?? '');
  for (const f of SCENE_PROFILES) if (name.startsWith(f.prefix)) Object.assign(out, f.profile);
  if (isObj(own)) {
    for (const [key, v] of Object.entries(own)) {
      if (!(key in SKIM_DEFAULTS)) continue;
      if (key === 'minWaitS' && isObj(v)) Object.assign(out.minWaitS, v);
      else if (key === 'keep' || key === 'skim') out[key] = ranges(v);
      else if (num(v) != null) out[key] = num(v);
    }
  }
  return out;
}

/** The entry of `config` (episodes/skim.json: `{scenes: {<prefix>: {...}}, episodes: {<id>: {...}}}`) for an episode:
 * its scene family's entry under the longest matching prefix, then its own entry on top. */
export function skimOverrides(config, id, sceneName) {
  if (!isObj(config)) return null;
  const out = {};
  const name = String(sceneName ?? '');
  const scenes = isObj(config.scenes) ? Object.entries(config.scenes).filter(([p]) => name.startsWith(p)) : [];
  scenes.sort((a, b) => a[0].length - b[0].length);
  for (const [, v] of scenes) if (isObj(v)) Object.assign(out, v);
  const own = isObj(config.episodes) && id != null ? config.episodes[id] : null;
  if (isObj(own)) Object.assign(out, own);
  return Object.keys(out).length ? out : null;
}

function ranges(v) {
  if (!Array.isArray(v)) return [];
  return v.filter((x) => Array.isArray(x) && x.length >= 2 && num(x[0]) != null && num(x[1]) != null && num(x[1]) > num(x[0]))
    .map((x) => [num(x[0]), num(x[1])]);
}

// ---- intervals --------------------------------------------------------------------------------------------------------
export function mergeIntervals(list) {
  const iv = list.filter((x) => x[1] > x[0]).map((x) => [x[0], x[1]]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [a, b] of iv) {
    if (out.length && a <= out[out.length - 1][1]) out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
    else out.push([a, b]);
  }
  return out;
}

/** `[a, b]` minus the sorted, merged `cuts`: the pieces left, in order. */
export function subtractIntervals([a, b], cuts) {
  const out = [];
  let x = a;
  for (const [c, d] of cuts) {
    if (d <= x) continue;
    if (c >= b) break;
    if (c > x) out.push([x, Math.min(c, b)]);
    x = Math.max(x, d);
    if (x >= b) break;
  }
  if (x < b) out.push([x, b]);
  return out;
}

// ---- the waits ----------------------------------------------------------------------------------------------------------
/**
 * The waits of a recording, `[{a, b, kind}]` in seconds of the bar: `llm` from a call's answer (or the session's start)
 * to the next call while no call is pending, `dm` from a `jev_query_options` call to its answer. `rows` in playing
 * order and `rel` their seconds on the bar (the replay's own).
 */
export function findWaits(rows, rel, duration) {
  const waits = [];
  const pending = new Map();       // call_id -> {tool, t}
  let gap = null;                  // the open thinking gap's start
  let started = false;
  const openGap = (t) => {
    if (pending.size === 0 && gap == null) gap = t;
  };
  const closeGap = (t) => {
    if (gap != null && t > gap) waits.push({ a: gap, b: t, kind: 'llm' });
    gap = null;
  };
  rows.forEach((r, i) => {
    const t = rel[i];
    const kind = String(r.kind ?? '');
    if (!started && (kind === 'player/system' || kind === 'player/thinking' || kind === 'player/text')) {
      started = true;
      openGap(t);
    }
    if (kind === 'reasoning/tool_status') {
      const id = r.call_id ?? `${r.tool_id}@${i}`;
      if (r.state === 'starting') {
        started = true;
        closeGap(t);
        pending.set(id, { tool: String(r.tool_id ?? ''), t });
      } else if (r.state === 'error' || r.state === 'canceled') {
        pending.delete(id);
        openGap(t);
      }
    } else if (kind === 'lab/tool_result') {
      const id = r.call_id;
      const call = id != null ? pending.get(id) : null;
      if (call && call.tool === 'jev_query_options' && t > call.t) waits.push({ a: call.t, b: t, kind: 'dm' });
      if (id != null) pending.delete(id);
      else pending.clear();
      openGap(t);
    }
  });
  if (gap != null) closeGap(Math.max(gap, duration));
  return waits;
}

// ---- the 1x windows -----------------------------------------------------------------------------------------------------
/** The 1x window `[before, after]` a record keeps around it, or null. */
export function rowWindow(r) {
  const kind = String(r.kind ?? '');
  switch (kind) {
    case 'research/jev_trace': {
      const k = String(r.trace_kind ?? '');
      // a candidate of the menu being decided folds into the menu: the build itself may skim
      if ((k === 'decision' || k === 'redecision') && r.context === 'options') return null;
      if (k === 'plan') return TRACE_WINDOW_PLAN;
      if (k === 'run_end') return TRACE_WINDOW_RUN_END;
      return TRACE_WINDOW;
    }
    case 'research/jev_event': return EVENT_WINDOW;
    case 'hold': return HOLD_WINDOW;
    case 'scene/gate': return GATE_WINDOW;
    case 'scene/object_motion': return r.state === 'turn' ? null : SCENE_WINDOW;
    case 'scene/component': return SCENE_PERIODIC.has(String(r.event ?? '')) ? null : SCENE_WINDOW;
    case 'player/text': {
      const n = String(r.text ?? '').trim().length;
      return n ? [WORDS_WINDOW_BEFORE, clamp(n / WORDS_READ_CPS, WORDS_READ_MIN_S, WORDS_READ_MAX_S)] : null;
    }
    default:
      return kind.startsWith('task/') ? TASK_WINDOW : null;
  }
}

/** The runs: from a motion's plan to its run end (a run without an end lasts to the episode's end). */
export function runIntervals(rows, rel, duration) {
  const open = new Map();          // motion -> start
  const out = [];
  rows.forEach((r, i) => {
    if (r.kind !== 'research/jev_trace') return;
    const key = String(r.motion ?? r.item ?? 'run');
    if (r.trace_kind === 'plan' && !open.has(key)) open.set(key, rel[i]);
    else if (r.trace_kind === 'run_end') {
      if (open.has(key)) {
        out.push([open.get(key), rel[i]]);
        open.delete(key);
      } else if (r.motion == null) {
        for (const a of open.values()) out.push([a, rel[i]]);
        open.clear();
      }
    }
  });
  for (const a of open.values()) out.push([a, duration]);
  return out;
}

/** The qpos addresses of the robot (`robot`: hinge addresses of its joints, `base`: the floating base's) and of the
 * world (every other address: objects' free joints, a belt's drums, a maze's hinges). */
export function qposLayout(scene, nq) {
  const joints = isObj(scene) && isObj(scene.joints) ? scene.joints : {};
  const robot = [];
  let base = null;
  for (const [name, adr] of Object.entries(joints)) {
    const a = num(adr);
    if (a == null) continue;
    if (name === 'floating_base') base = a;
    else if (ROBOT_JOINT.test(name)) robot.push(a);
  }
  const taken = new Set(robot);
  if (base != null) for (let k = 0; k < 7; k++) taken.add(base + k);
  const world = [];
  for (let a = 0; a < nq; a++) if (!taken.has(a)) world.push(a);
  return { robot, base, world };
}

function yawOf(w, x, y, z) {
  return Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
}

/**
 * Motion measured on the frames: `{robot: [[a, b], ...], fast: [[a, b], ...], worldAt(a, b)}` -- the robot's moving
 * stretches in seconds of the bar (padded by `robotPadS`), the world's sudden moves (padded by `worldFastPadS`), and
 * whether the world moves anywhere in `[a, b]`. Frames without a playback rate (`hz`) give no stretches and a still world.
 */
export function frameMotion(frames, scene, p = SKIM_DEFAULTS) {
  if (!frames || !(frames.hz > 0) || frames.n < 2) return { robot: [], fast: [], worldAt: () => false, measured: false };
  const { data, stride, n, nq, hz } = frames;
  const t0 = num(frames.t_rel0, 0);
  const { robot, base, world } = qposLayout(scene, nq);
  const moving = new Uint8Array(n);
  const worldMoving = new Uint8Array(n);
  const fast = [];
  for (let i = 1; i < n; i++) {
    const o = i * stride + 1;
    const q = (i - 1) * stride + 1;
    let m = false;
    for (const a of robot) {
      if (Math.abs(data[o + a] - data[q + a]) * hz > p.robotJointRadS) {
        m = true;
        break;
      }
    }
    if (!m && base != null) {
      const dx = data[o + base] - data[q + base];
      const dy = data[o + base + 1] - data[q + base + 1];
      if (Math.hypot(dx, dy) * hz > p.robotBaseMS) m = true;
      else {
        const y1 = yawOf(data[o + base + 3], data[o + base + 4], data[o + base + 5], data[o + base + 6]);
        const y0 = yawOf(data[q + base + 3], data[q + base + 4], data[q + base + 5], data[q + base + 6]);
        let dyaw = y1 - y0;
        if (dyaw > Math.PI) dyaw -= 2 * Math.PI;
        if (dyaw < -Math.PI) dyaw += 2 * Math.PI;
        if (Math.abs(dyaw) * hz > p.robotYawRadS) m = true;
      }
    }
    moving[i] = m ? 1 : 0;
    let w = 0;
    for (const a of world) w = Math.max(w, Math.abs(data[o + a] - data[q + a]) * hz);
    if (w > p.worldSpeed) worldMoving[i] = 1;
    if (w > p.worldFastSpeed) {
      const t = t0 + i / hz;
      if (fast.length && t - p.worldFastPadS <= fast[fast.length - 1][1]) fast[fast.length - 1][1] = t + p.worldFastPadS;
      else fast.push([t - 1 / hz - p.worldFastPadS, t + p.worldFastPadS]);
    }
  }
  const at = (i) => t0 + i / hz;
  const out = [];
  let start = -1;
  for (let i = 1; i <= n; i++) {
    const m = i < n && moving[i];
    if (m && start < 0) start = i;
    else if (!m && start >= 0) {
      if (i - start >= p.robotMinFrames) out.push([at(start - 1) - p.robotPadS, at(i - 1) + p.robotPadS]);
      start = -1;
    }
  }
  // a prefix count of moving frames: the world moves in [a, b] when any frame in it moved
  const csum = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) csum[i + 1] = csum[i] + worldMoving[i];
  const worldAt = (a, b) => {
    const i0 = clamp(Math.floor((a - t0) * hz), 0, n);
    const i1 = clamp(Math.ceil((b - t0) * hz) + 1, 0, n);
    return csum[i1] - csum[i0] > 0;
  };
  return { robot: out, fast, worldAt, measured: true };
}

// ---- the plan -------------------------------------------------------------------------------------------------------------
/**
 * The skim plan of a recording: `{spans, busy, waits}`. A span is `{a, b, ca, cb, k, kind, world, ramp}`: the piece of
 * a wait `[a, b]` (seconds of the bar), its core `[ca, cb]` that plays at `k` (eased over `ramp` seconds at both ends),
 * the wait's `kind` (`llm` or `dm`) and whether the world moved in it. `rows` in playing order with their seconds
 * `rel`; `frames` as parsed by the replay; `p` a profile (skimProfile).
 */
export function planSkim({ rows, rel, frames = null, scene = null, duration, profile = SKIM_DEFAULTS }) {
  const p = profile;
  const dur = Math.max(0, num(duration, 0));
  const waits = findWaits(rows, rel, dur);
  const busy = [];
  rows.forEach((r, i) => {
    const w = rowWindow(r);
    if (w) busy.push([rel[i] - w[0], rel[i] + w[1]]);
  });
  for (const iv of runIntervals(rows, rel, dur)) busy.push(iv);
  const motion = frameMotion(frames, scene, p);
  for (const iv of motion.robot) busy.push(iv);
  for (const iv of motion.fast) busy.push(iv);
  if (p.introS > 0) busy.push([-1, p.introS]);
  for (const iv of p.keep || []) busy.push(iv);
  const cuts = mergeIntervals(busy);

  const spans = [];
  const add = (a, b, kind, forced) => {
    if (!forced && b - a < (p.minWaitS[kind] ?? Infinity)) return;
    const ca = a + p.leadS;
    const cb = b - p.tailS;
    if (cb - ca < p.minCoreS) return;
    const world = motion.worldAt(ca, cb);
    const k = world
      ? clamp((cb - ca) / p.targetCoreS, p.kWorld, Math.max(p.kWorld, p.kWorldMax))
      : clamp((cb - ca) / p.targetCoreS, p.k, Math.max(p.k, p.kMax));
    if (!(k > 1)) return;
    const ramp = Math.min((cb - ca) / 2, p.rampPerK * (k + 1));
    spans.push({ a, b, ca, cb, k: Math.round(k * 10) / 10, kind, world, ramp });
  };
  for (const w of waits) {
    for (const [a, b] of subtractIntervals([Math.max(0, w.a), Math.min(dur, w.b)], cuts)) add(a, b, w.kind, false);
  }
  // an episode's own skims: inside a wait and outside every 1x rule all the same, only free of the length rule
  for (const [fa, fb] of p.skim || []) {
    for (const w of waits) {
      const a = Math.max(fa, w.a);
      const b = Math.min(fb, w.b);
      if (b <= a) continue;
      for (const [x, y] of subtractIntervals([a, b], cuts)) {
        if (!spans.some((s) => s.a < y && x < s.b)) add(x, y, w.kind, true);
      }
    }
  }
  spans.sort((u, v) => u.a - v.a);
  return { spans, busy: cuts, waits, measured: motion.measured };
}

// ---- playing a plan -------------------------------------------------------------------------------------------------------
function ease(x) {
  return x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x);
}

/** The span whose core holds `t`, or null (`spans` sorted). */
export function spanAt(spans, t) {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = spans[mid];
    if (t < s.ca) hi = mid - 1;
    else if (t >= s.cb) lo = mid + 1;
    else return s;
  }
  return null;
}

/** The playback rate at `t` (1 outside every core): the span's `k`, eased in over its first and out over its last `ramp`
 * seconds. */
export function rateAt(spans, t) {
  const s = spanAt(spans, t);
  if (!s) return 1;
  const edge = Math.min(t - s.ca, s.cb - t);
  const f = s.ramp > 0 ? ease(edge / s.ramp) : 1;
  return 1 + (s.k - 1) * f;
}

/** Advance the clock from `t` by `dtScreen` seconds on screen (already times the chosen speed): the recorded seconds
 * covered, integrating the rate in small steps so that a core's ease is followed and no window is overrun. */
export function advance(spans, t, dtScreen, limit = Infinity) {
  let x = t;
  let left = Math.max(0, dtScreen);
  if (!spans || !spans.length) return Math.min(limit, x + left);
  while (left > 1e-9 && x < limit) {
    const h = Math.min(left, SUBSTEP_S);
    x += h * rateAt(spans, x);
    left -= h;
  }
  return Math.min(limit, x);
}

/** How long the recording `[0, duration]` lasts on screen at 1x with the plan: its seconds through every core divided by
 * the rate (for the reports and the tests). */
export function screenSeconds(spans, duration, dt = 0.01) {
  let x = 0;
  let screen = 0;
  while (x < duration) {
    const r = rateAt(spans, x);
    const h = Math.min(dt * r, duration - x);
    x += h;
    screen += h / r;
  }
  return screen;
}
