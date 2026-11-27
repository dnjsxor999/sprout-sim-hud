// The replay's skim of the long waits (docs/design/WEB_HUD.md section 8.6, web/src/model/skim.js):
//
//   node web/tests/test_skim.mjs
//
// On hand-made rows: which waits there are (the LLM's thinking gaps, DM building a menu), what keeps 1x inside them
// (a running motion, DM's edits, watch checks and re-decisions, the LLM's words, events, the robot moving, the intro,
// an episode's keep ranges), the length rules (short thoughts never skim), the lead and tail at 1x, the factor (a moving
// world is skimmed gently in the real-time scenes), and the clock that integrates the rate. On the shipped bundles
// (web/episodes, when present): every skimmed core is clear of every run, every record of DM's work but a menu's
// candidates, every word and event, and every moving stretch of the robot; the A-2-1 example's menu build is skimmed.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { planSkim, findWaits, skimProfile, skimOverrides, rateAt, spanAt, advance, screenSeconds, mergeIntervals,
  subtractIntervals, runIntervals, frameMotion, qposLayout, SKIM_DEFAULTS } from '../src/model/skim.js';
import { parseFrames, createPlayer } from '../src/transport/replay.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EPISODES = path.join(HERE, '..', 'episodes');

const results = [];
const skipped = [];
function test(name, fn) {
  try {
    fn();
    results.push([true, name]);
  } catch (e) {
    results.push([false, name, e]);
  }
}
function skip(name, why) {
  skipped.push([name, why]);
}

// ---- hand-made rows ---------------------------------------------------------------------------------------------------
let callN = 0;
/** A tool call from `a` to `b` seconds: its start and its answer. */
function call(tool, a, b) {
  const id = `c${++callN}`;
  return [{ kind: 'reasoning/tool_status', state: 'starting', tool_id: tool, call_id: id, at: a },
    { kind: 'lab/tool_result', tool_id: tool, call_id: id, at: b }];
}
const trace = (k, at, extra = {}) => ({ kind: 'research/jev_trace', trace_kind: k, at, ...extra });
/** Rows in time order and their seconds, as the replay hands them to the planner. */
function timeline(...groups) {
  const rows = groups.flat().sort((x, y) => x.at - y.at);
  return { rows, rel: rows.map((r) => r.at) };
}
const P0 = { ...SKIM_DEFAULTS, introS: 0 };
const plan = (tl, duration, profile = P0, frames = null, scene = null) =>
  planSkim({ rows: tl.rows, rel: tl.rel, frames, scene, duration, profile });

// ---- intervals ----------------------------------------------------------------------------------------------------------
test('intervals merge and subtract', () => {
  assert.deepEqual(mergeIntervals([[5, 7], [0, 2], [1, 3], [7, 8]]), [[0, 3], [5, 8]]);
  assert.deepEqual(subtractIntervals([0, 10], [[2, 3], [5, 6]]), [[0, 2], [3, 5], [6, 10]]);
  assert.deepEqual(subtractIntervals([0, 10], [[-1, 11]]), []);
  assert.deepEqual(subtractIntervals([4, 6], [[0, 1], [9, 10]]), [[4, 6]]);
});

// ---- the waits ------------------------------------------------------------------------------------------------------------
test('the waits: a thinking gap from an answer to the next call, a menu build from the question to its answer', () => {
  const tl = timeline({ kind: 'player/system', at: 0 }, call('detect_objects', 2, 2.5), call('jev_query_options', 12, 40),
    call('jev_execute', 52, 53));
  const w = findWaits(tl.rows, tl.rel, 60);
  assert.deepEqual(w.map((x) => [x.kind, x.a, x.b]), [['llm', 0, 2], ['llm', 2.5, 12], ['dm', 12, 40], ['llm', 40, 52],
    ['llm', 53, 60]]);
});

test('a call that is still pending keeps the gap closed (two calls in flight)', () => {
  const tl = timeline({ kind: 'player/system', at: 0 }, call('jev_wait_turn', 1, 30), call('get_robot_state', 5, 6));
  const w = findWaits(tl.rows, tl.rel, 40).filter((x) => x.kind === 'llm');
  assert.deepEqual(w.map((x) => [x.a, x.b]), [[0, 1], [30, 40]]);
});

// ---- the plan ---------------------------------------------------------------------------------------------------------------
test('a long menu build skims its core; its first and last 1.5 s play at 1x', () => {
  const tl = timeline(call('jev_query_options', 10, 40), [12, 15, 18, 22].map((t) => trace('decision', t, { context: 'options' })));
  const { spans } = plan(tl, 45);
  assert.equal(spans.length, 1);
  const s = spans[0];
  assert.equal(s.kind, 'dm');
  assert.deepEqual([s.a, s.b, s.ca, s.cb], [10, 40, 11.5, 38.5]);
  assert.ok(s.k >= SKIM_DEFAULTS.k && s.k <= SKIM_DEFAULTS.kMax, String(s.k));
  assert.equal(rateAt(spans, 11), 1);
  assert.equal(rateAt(spans, 39), 1);
  assert.ok(Math.abs(rateAt(spans, 25) - s.k) < 1e-9);
  assert.ok(rateAt(spans, s.ca + s.ramp / 2) > 1 && rateAt(spans, s.ca + s.ramp / 2) < s.k, 'the core eases in');
});

test('the menu\'s candidates may skim, but a re-decision of a command, a re-edit or a watch check never does', () => {
  for (const [k, extra] of [['redecision', { context: 'execute' }], ['reedit', {}], ['watch', {}], ['plan', {}], ['rt', {}]]) {
    const tl = timeline({ kind: 'player/system', at: 0 }, call('detect_objects', 0.5, 1), trace(k, 20, extra), call('jev_execute', 40, 41));
    const { spans } = plan(tl, 45);
    for (const s of spans) assert.ok(s.cb <= 20 - 1 || s.ca >= 20 + 1.5, `${k}: a core ${s.ca}..${s.cb} came near the record at 20 s`);
  }
});

test('nothing skims while a motion runs (its plan .. its run end), even with no record in between', () => {
  const tl = timeline({ kind: 'player/system', at: 0 }, call('detect_objects', 0.5, 1), trace('plan', 5, { motion: 'reach' }),
    trace('run_end', 35, { motion: 'reach' }), call('jev_execute', 50, 51));
  const { spans } = plan(tl, 55);
  for (const s of spans) assert.ok(s.ca >= 35, `a core ${s.ca}..${s.cb} inside the run`);
});

test('the LLM\'s words keep 1x for their reading time; a short thought never skims', () => {
  const words = { kind: 'player/text', text: 'x'.repeat(90), at: 20 };   // 90 characters: 6 s to read
  const tl = timeline({ kind: 'player/system', at: 0 }, call('detect_objects', 0.5, 1), words, call('look_at', 40, 41),
    call('detect_objects', 47, 47.5), call('jev_execute', 54, 55));
  const { spans } = plan(tl, 56);
  for (const s of spans) assert.ok(s.cb <= 19.5 || s.ca >= 26, `a core ${s.ca}..${s.cb} over the words`);
  assert.ok(!spans.some((s) => s.a >= 41), 'the thoughts of 6 s and 6.5 s after 41 s are short: never skimmed');
});

test('the intro, an episode\'s keep ranges and its forced skims', () => {
  const tl = timeline({ kind: 'player/system', at: 0 }, call('jev_execute', 30, 31));
  assert.ok(plan(tl, 32, { ...P0, introS: 12 }).spans.every((s) => s.a >= 12));
  const kept = plan(tl, 32, { ...P0, keep: [[10, 20]] }).spans;
  assert.ok(kept.every((s) => s.cb <= 10 || s.ca >= 20), JSON.stringify(kept));
  const tl2 = timeline({ kind: 'player/system', at: 0 }, call('look_at', 1, 1.2), call('jev_execute', 7.5, 8));
  assert.equal(plan(tl2, 9).spans.length, 0, 'a thought of 6.3 s is short');
  assert.equal(plan(tl2, 9, { ...P0, skim: [[1.2, 7.5]] }).spans.length, 1, 'an episode may skim it all the same');
});

test('the real-time scenes: a moving world is skimmed gently, a still one at the usual pace', () => {
  const p = skimProfile('papers/c1_conveyor_pick');
  assert.equal(p.kWorld, 2.5);
  assert.ok(p.introS >= 20);
  assert.equal(skimProfile('papers/b1_window_crawl').kWorld, SKIM_DEFAULTS.kWorld);
  // a world qpos (an object's free joint) that moves along x at 0.1 m/s, a robot that stands
  const nq = 14;
  const hz = 25;
  const n = 30 * hz;
  const data = new Float32Array(n * (1 + nq));
  for (let i = 0; i < n; i++) {
    data[i * (1 + nq)] = i / hz;
    data[i * (1 + nq) + 1 + 3] = 1;                       // the base quaternion (w)
    data[i * (1 + nq) + 1 + 7] = 0.1 * (i / hz);          // the object's x
  }
  const frames = { data, stride: 1 + nq, n, nq, hz, t_rel0: 0, t_first: 0, t_last: (n - 1) / hz };
  const scene = { joints: { floating_base: 0, cube_freejoint: 7 } };
  const tl = timeline(call('jev_query_options', 2, 28));
  const gentle = plan(tl, 30, { ...p, introS: 0 }, frames, scene).spans;
  assert.equal(gentle.length, 1);
  assert.equal(gentle[0].world, true);
  assert.equal(gentle[0].k, 2.5);
  const still = new Float32Array(data);
  for (let i = 0; i < n; i++) still[i * (1 + nq) + 1 + 7] = 0;
  const fast = plan(tl, 30, { ...p, introS: 0 }, { ...frames, data: still }, scene).spans;
  assert.equal(fast[0].world, false);
  assert.ok(fast[0].k >= SKIM_DEFAULTS.k);
});

test('the robot moving keeps 1x around it (a standing robot does not)', () => {
  const nq = 9;
  const hz = 25;
  const n = 40 * hz;
  const data = new Float32Array(n * (1 + nq));
  for (let i = 0; i < n; i++) {
    const t = i / hz;
    data[i * (1 + nq)] = t;
    data[i * (1 + nq) + 1 + 3] = 1;
    // the right shoulder swings 1 rad/s from 18 s to 21 s; the waist jitters by 0.02 rad/s all along
    data[i * (1 + nq) + 1 + 7] = t >= 18 && t <= 21 ? t - 18 : t > 21 ? 3 : 0;
    data[i * (1 + nq) + 1 + 8] = 0.001 * Math.sin(20 * t);
  }
  const frames = { data, stride: 1 + nq, n, nq, hz, t_rel0: 0, t_first: 0, t_last: (n - 1) / hz };
  const scene = { joints: { floating_base: 0, right_shoulder_pitch_joint: 7, waist_yaw_joint: 8 } };
  const lay = qposLayout(scene, nq);
  assert.deepEqual(lay.robot.sort(), [7, 8]);
  assert.deepEqual(lay.world, []);
  const m = frameMotion(frames, scene);
  assert.equal(m.robot.length, 1);
  assert.ok(Math.abs(m.robot[0][0] - (18 - SKIM_DEFAULTS.robotPadS)) < 0.1 && Math.abs(m.robot[0][1] - (21 + SKIM_DEFAULTS.robotPadS)) < 0.1);
  const tl = timeline({ kind: 'player/system', at: 0 }, call('jev_execute', 39, 39.5));
  const { spans } = plan(tl, 40, P0, frames, scene);
  for (const s of spans) assert.ok(s.cb <= 17.4 || s.ca >= 21.6, `a core ${s.ca}..${s.cb} over the swing`);
  assert.ok(spans.length >= 2);
});

// ---- the clock --------------------------------------------------------------------------------------------------------------
test('the clock integrates the rate: a 27 s core at 6x passes in about 4.5 s plus its eases', () => {
  const tl = timeline(call('jev_query_options', 10, 40), call('jev_wait_turn', 41, 50));
  const { spans } = plan(tl, 50, { ...P0, kMax: 6 });
  assert.equal(spans.length, 1);
  const s = spans[0];
  assert.equal(s.k, 6);
  const screen = screenSeconds(spans, 50);
  const expect = 50 - (s.cb - s.ca) + (s.cb - s.ca) / 6;
  assert.ok(screen > expect && screen < expect + 2 * s.ramp, `${screen} vs ${expect}`);
  // stepping at 60 Hz never crosses a 1x moment at speed: the rate at the core's edges is 1
  let t = 0;
  let maxJump = 0;
  while (t < 50) {
    const nt = advance(spans, t, 1 / 60, 50);
    if (t < s.ca || t >= s.cb) maxJump = Math.max(maxJump, nt - t);
    t = nt;
  }
  assert.ok(maxJump < (1 / 60) * 1.6, String(maxJump));
  assert.equal(spanAt(spans, 5), null);
  assert.equal(spanAt(spans, 25), s);
});

test('the player skims only while the skim is on; the chosen speed multiplies the rate', () => {
  const rows = [
    { kind: 'player/system', t_wall: 1000, t: 0 },
    { kind: 'reasoning/tool_status', state: 'starting', tool_id: 'jev_query_options', call_id: 'q', t_wall: 1010, t: 10 },
    { kind: 'lab/tool_result', tool_id: 'jev_query_options', call_id: 'q', t_wall: 1040, t: 40 },
    { kind: 'reasoning/tool_status', state: 'starting', tool_id: 'jev_execute', call_id: 'e', t_wall: 1041, t: 41 },
    { kind: 'lab/tool_result', tool_id: 'jev_execute', call_id: 'e', t_wall: 1042, t: 42 },
  ];
  const bundle = { meta: { t0_wall: 1000, duration_s: 45 }, rows, frames: null, scene: null, library: [] };
  const p = createPlayer(bundle, {}, { skim: { ...SKIM_DEFAULTS, introS: 0 } });
  assert.deepEqual(p.skim.spans.map((x) => x.kind), ['llm', 'dm'], 'the first 10 s of thinking and the menu build');
  p.seek(20);
  p.play();
  p.step(0);
  let out = p.step(1000);
  assert.ok(out.t_rel > 25 && out.span && out.rate > 1, JSON.stringify({ t: out.t_rel, rate: out.rate }));
  p.setSkim(false);
  p.seek(20);
  p.play();
  p.step(0);
  out = p.step(1000);
  assert.ok(Math.abs(out.t_rel - 21) < 1e-6 && out.span == null && out.rate === 1);
  p.setSpeed(2);
  p.step(2000);
  assert.ok(Math.abs(p.time - 23) < 1e-6);
  const off = createPlayer(bundle, {}, { skim: null });
  assert.equal(off.skim.spans.length, 0);
});

test('episodes/skim.json: a scene family\'s entry under its prefix, the episode\'s own on top', () => {
  const cfg = { scenes: { 'papers/': { introS: 5 }, 'papers/b1_': { k: 4 } }, episodes: { 'g/x': { k: 3, keep: [[1, 2]] } } };
  assert.deepEqual(skimOverrides(cfg, 'g/y', 'papers/b1_window_crawl'), { introS: 5, k: 4 });
  const own = skimOverrides(cfg, 'g/x', 'papers/b1_window_crawl');
  assert.deepEqual(own, { introS: 5, k: 3, keep: [[1, 2]] });
  const p = skimProfile('papers/b1_window_crawl', own);
  assert.equal(p.k, 3);
  assert.deepEqual(p.keep, [[1, 2]]);
  assert.equal(skimOverrides(null, 'g/x', 'papers/a'), null);
  assert.equal(skimProfile('x', { nonsense: 1 }).nonsense, undefined);
});

// ---- the shipped bundles ------------------------------------------------------------------------------------------------------
function loadBundle(dir) {
  const json = JSON.parse(fs.readFileSync(path.join(dir, 'episode.json'), 'utf8'));
  const fr = json.frames;
  let frames = null;
  if (fr && fr.url && fs.existsSync(path.join(dir, fr.url))) {
    const buf = fs.readFileSync(path.join(dir, fr.url));
    frames = parseFrames(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), fr.nq, fr.n, fr.hz, fr.t_rel0 ?? 0);
  }
  return { json, bundle: { meta: { t0_wall: json.t0_wall, duration_s: json.duration_s }, scene: json.scene, rows: json.rows,
    frames, library: json.library || [] } };
}

/** The moments no core may come near: every record of DM's work but a menu's candidates, every engine / task event and
 * every word (the record's own time), every run, and the robot's moving stretches. */
function protectedMoments(player, json) {
  const rel = player.rows.map((r) => (r.t_wall != null ? r.t_wall - player.t0 : null));
  const points = [];
  player.rows.forEach((r, i) => {
    if (rel[i] == null) return;
    const k = String(r.kind);
    const options = (r.trace_kind === 'decision' || r.trace_kind === 'redecision') && r.context === 'options';
    if ((k === 'research/jev_trace' && !options) || k === 'research/jev_event' || k === 'player/text' || k.startsWith('task/')
      || k === 'hold') points.push([rel[i], k === 'research/jev_trace' ? r.trace_kind : k]);
  });
  const runs = runIntervals(player.rows, rel.map((x) => x ?? 0), player.duration);
  return { points, runs };
}

const indexPath = path.join(EPISODES, 'index.json');
const index = fs.existsSync(indexPath) ? JSON.parse(fs.readFileSync(indexPath, 'utf8')) : [];
const cfgPath = path.join(EPISODES, 'skim.json');
const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : null;
const shipped = index.filter((e) => fs.existsSync(path.join(EPISODES, e.id, 'episode.json'))
  && /^(paper_sweep_4|group_c_v8|basic_tasks|advanced_tasks|interesting|tabletop_random_s3)/.test(e.id));
if (!shipped.length) skip('the shipped bundles', 'no bundle under web/episodes');
let checkedCores = 0;
for (const e of shipped) {
  test(`${e.id}: every skimmed core is clear of DM's work, the words, the events, the runs and the robot's motion`, () => {
    const { json, bundle } = loadBundle(path.join(EPISODES, e.id));
    const scene = json.scene?.name ?? json.scene_name;
    const player = createPlayer(bundle, {}, { skim: skimProfile(scene, skimOverrides(cfg, e.id, scene)) });
    const { spans } = player.skim;
    const { points, runs } = protectedMoments(player, json);
    const robot = frameMotion(bundle.frames, bundle.scene).robot;
    for (const s of spans) {
      checkedCores += 1;
      assert.ok(s.ca >= s.a + SKIM_DEFAULTS.leadS - 1e-9 && s.cb <= s.b - SKIM_DEFAULTS.tailS + 1e-9, 'the lead and the tail');
      for (const [t, what] of points) assert.ok(t < s.ca - 0.4 || t > s.cb + 0.4, `${what} at ${t.toFixed(2)} s inside the core ${s.ca.toFixed(2)}..${s.cb.toFixed(2)}`);
      for (const [a, b] of runs) assert.ok(b <= s.ca || a >= s.cb, `a run ${a.toFixed(1)}..${b.toFixed(1)} overlaps the core ${s.ca.toFixed(1)}..${s.cb.toFixed(1)}`);
      for (const [a, b] of robot) assert.ok(b <= s.ca || a >= s.cb, `the robot moves ${a.toFixed(1)}..${b.toFixed(1)} in the core ${s.ca.toFixed(1)}..${s.cb.toFixed(1)}`);
      if (/^papers\/c\d/.test(scene) && s.world) assert.ok(s.k <= 2.5, `a real-time scene's moving world at ${s.k}x`);
    }
  });
}
const A21 = 'paper_sweep_4/006_papers-a21_moving_capture_s9001_claude';
if (shipped.some((e) => e.id === A21)) {
  test('A-2-1 seed 9001: the 35 s menu build at 0:13-0:48 is skimmed and the capture after it is not', () => {
    const { json, bundle } = loadBundle(path.join(EPISODES, A21));
    const player = createPlayer(bundle, {}, { skim: skimProfile(json.scene.name, skimOverrides(cfg, A21, json.scene.name)) });
    const dm = player.skim.spans.filter((s) => s.kind === 'dm');
    assert.equal(dm.length, 1);
    assert.ok(dm[0].a >= 12 && dm[0].b <= 48 && dm[0].cb - dm[0].ca > 25, JSON.stringify(dm[0]));
    assert.ok(!player.skim.spans.some((s) => s.cb > 50), 'the capture (from 0:50) plays at 1x');
  });
}

// ---- report -------------------------------------------------------------------------------------------------------------
let failed = 0;
for (const [ok, name, err] of results) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) {
    failed += 1;
    console.log(`     ${String(err && err.stack ? err.stack : err).split('\n').slice(0, 6).join('\n     ')}`);
  }
}
for (const [name, why] of skipped) console.log(`skip ${name}: ${why}`);
console.log(`\n${results.length - failed} passed, ${failed} failed${skipped.length ? `, ${skipped.length} skipped` : ''} (${checkedCores} cores of the shipped bundles checked)`);
if (failed) process.exitCode = 1;
