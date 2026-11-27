// Boot and wiring of the web HUD (docs/design/WEB_HUD.md sections 3 and 8): pick the mode from the URL, connect the
// transport to the reducer, render the HUD at up to 30 Hz and the viewport every frame, and handle the controls.
//
//   ?ws=ws://127.0.0.1:8766/ws    live: follow a running simulator (sprout-sim run --web)
//   ?episode=<id>                 replay episodes/<id>/episode.json (an id may carry its group folder: basic_tasks/<id>)
//   (nothing)                     live when the page is served by the bridge itself (its /api/scene answers), else the
//                                 first bundle of episodes/index.json, else a quiet empty state
//   ?t=<s> ?speed=0.5|1|2|4 ?autoplay=0   replay start time, speed, start paused
//   ?skim=0|1                     skim the long waits of a replay (otherwise the visitor's last choice, on at first)
//   ?theme=light|dark ?debug=1        theme (otherwise the visitor's last choice, light at first), the error sink
//   ?cam=default|front|side|top ?az=<deg> ?el=<deg> ?dist=<m>   the camera at load (captures); the buttons work as ever
//   ?score=open|closed            the Score block at load (otherwise the visitor's last choice, closed at first)
//
// The 3-D viewport is optional: if its module or the model cannot load, the page says why in the viewport's place and
// the HUD runs on the rows alone.

import { initialState, reduce, tick, taskShape, swingView } from './model/pipeline.js';
import { createPanel } from './hud/panel.js';
import { createMemory } from './hud/memory.js';
import { createFeed } from './hud/feed.js';
import { loadBundle, createPlayer, initialLibrary, SPEEDS } from './transport/replay.js';
import { skimProfile, skimOverrides } from './model/skim.js';
import { connectLive, createLiveMirror, fetchModel, modelUrlFor, DEFAULT_WS } from './transport/live.js';
import { boundName, num, clamp, fmtBytes, fmtClock, refName } from './util/format.js';
import { createRecorder } from './util/recorder.js';
import { scoreTicks, levelText, pickerScore } from './model/score.js';

const HUD_FRAME_MS = 1000 / 30;     // the HUD redraws at most at 30 Hz; the viewport every animation frame
const RAF_STALL_MS = 100;           // no animation frame for this long (a hidden tab, a headless capture): a timer
                                    // keeps the clock and the HUD going
const SEEK_STEP_S = 5;
const SCORE_SEEK_LEAD_S = 1.0;      // a click on a trial of the Score block replays from this long before it was decided
const THEME_KEY = 'sprout-hud-theme';
const SKIM_KEY = 'sprout-hud-skim';     // the skim toggle as the visitor left it ('off'; on at first)
// what the fast-forward badge says the replay is skimming through
const SKIM_WHAT = { llm: 'LLM thinking', dm: 'DM building the menu' };
const SCORE_KEY = 'sprout-hud-score';   // the Score block open or closed, as the visitor left it
const DROP_SETTLE_MS = 300;
const HINT_MS = 2600;               // how long a hint raised by the viewport stays

const params = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const ui = {
  recBtn: $('rec-btn'),
  recLabel: document.querySelector('#rec-btn .rec-label'),
  stage: $('stage'),
  viewport: $('viewport'),
  canvas: $('vp-canvas'),
  note: $('vp-note'),
  hint: $('vp-hint'),
  clock: $('vp-clock'),
  cams: $('cams'),
  empty: $('empty'),
  badge: $('mode-badge'),
  epMeta: $('ep-meta'),
  picker: $('picker'),
  select: $('episode-select'),
  connect: $('connect'),
  connectForm: $('connect-form'),
  wsUrl: $('ws-url'),
  emptyConnect: $('empty-connect'),
  themeBtn: $('theme-btn'),
  memory: $('memory'),
  ff: $('ff'),
};

/** Whether a replay skims its long waits at load: `?skim=0|1`, else the visitor's last choice, else on. */
function skimAtLoad() {
  const q = params.get('skim');
  if (q === '0' || q === '1') return q === '1';
  try {
    return localStorage.getItem(SKIM_KEY) !== 'off';
  } catch {
    return true;
  }
}

function setSkim(on) {
  if (!player) return;
  player.setSkim(on);
  try {
    localStorage.setItem(SKIM_KEY, on ? 'on' : 'off');
  } catch {
    /* private mode: the choice lasts for this page only */
  }
}

// the episodes' own skim settings (episodes/skim.json: a scene family's or an episode's keep ranges, intro, factors);
// a site without the file skims by the defaults
const skimConfig$ = fetch(new URL('episodes/skim.json', location.href))
  .then((res) => (res.ok ? res.json() : null))
  .catch(() => null);

/** The Score block at load: `?score=open|closed`, else the visitor's last choice, else closed (the pipeline's blocks keep
 * their room; the bar's chip shows the number). */
function scoreOpenAtLoad() {
  const q = params.get('score');
  if (q === 'open' || q === 'closed') return q === 'open';
  try {
    return localStorage.getItem(SCORE_KEY) === 'open';
  } catch {
    return false;
  }
}

const panel = createPanel($('panel'), { stage: ui.stage, viewport: ui.viewport, memory: ui.memory, score: {
  open: scoreOpenAtLoad(),
  // a trial's sim time on the time bar, a moment before it was decided (a live run has nothing to seek)
  onSeek: (tSim) => {
    if (!player) return;
    const rel = player.relAt(tSim);
    if (rel != null) player.seek(Math.max(0, rel - SCORE_SEEK_LEAD_S));
  },
  onToggle: (open) => {
    try {
      localStorage.setItem(SCORE_KEY, open ? 'open' : 'closed');
    } catch {
      /* private mode: the choice lasts for this page only */
    }
  },
} });
const memory = createMemory(ui.memory);
const feed = createFeed($('bar'), {
  onToggle: () => player && player.toggle(),
  onSeek: (t) => player && player.seek(t),
  onSpeed: (n) => player && player.setSpeed(n),
  onSkim: () => player && setSkim(!player.skimOn),
  onScore: () => panel.toggleScore(),
});

let state = initialState();
let mode = 'empty';
let player = null;
let bundle = null;
let episodeId = null;          // the replayed bundle's id, which names a recording of the page
let live = null;
let mirror = null;
let t0 = null;
let clock = { t: null, t_wall: null, t_rel: 0 };
let lastHud = 0;
let lastRaf = -Infinity;

// the viewport (another module; optional)
let vp = null;
let vpReady = false;           // a model is loaded and mirrored
let vpError = null;            // why the viewport is unavailable: it stays in the viewport's place
let lastPlanSeq = -1;
let lastProgress = -1;
let lastSwingKey = null;       // what the viewport shows of a swinging target's arc (pipeline.js swingView)
let lastHighlight;
const vpWarned = new Set();

// ---- theme ---------------------------------------------------------------------------------------------------------
function theme() {
  // index.html sets the theme before anything renders: the visitor's choice, else light
  const t = document.documentElement.dataset.theme;
  return t === 'dark' ? 'dark' : 'light';
}

function setTheme(t) {
  document.documentElement.dataset.theme = t;
  try {
    localStorage.setItem(THEME_KEY, t);
  } catch {
    /* private mode: the choice lasts for this page only */
  }
  vpCall('setTheme', t);
}

ui.themeBtn.addEventListener('click', () => setTheme(theme() === 'dark' ? 'light' : 'dark'));

// ---- viewport ------------------------------------------------------------------------------------------------------
function note(text, kind = 'info') {
  // a missing viewport outranks passing notes (loading, connecting): its reason stays until the page reloads
  const msg = text || vpError;
  const p = ui.note.querySelector('p');
  p.textContent = msg || '';
  ui.note.hidden = !msg;
  ui.note.classList.toggle('error', kind === 'error' || (!text && !!vpError));
}

function vpCall(name, ...args) {
  if (!vp || typeof vp[name] !== 'function') return undefined;
  try {
    return vp[name](...args);
  } catch (e) {
    if (!vpWarned.has(name)) {
      vpWarned.add(name);
      console.error(`viewport.${name}:`, e);
    }
    return undefined;
  }
}

/** The camera a capture asks for at load: ?cam= names a preset, ?az= ?el= (degrees, from the robot's heading) and ?dist=
 * (metres) override its values, any subset of them; null without any (the default view, fitted as ever). */
function viewFromUrl() {
  const v = { preset: params.get('cam'), az: num(params.get('az')), el: num(params.get('el')), dist: num(params.get('dist')) };
  return v.preset || v.az != null || v.el != null || v.dist != null ? v : null;
}

async function initViewport() {
  try {
    const mod = await import('./viewport/viewport.js');
    vp = await mod.createViewport(ui.canvas, { theme: theme(), view: viewFromUrl() });
    if (typeof vp.onDragObject === 'function') vp.onDragObject(onDrag);
    return true;
  } catch (e) {
    vp = null;
    vpError = `The 3-D view is unavailable here (${e && e.message ? e.message : e}). The pipeline still plays from its records.`;
    note('');
    console.error('viewport:', e && e.message ? e.message : e);
    return false;
  }
}

// ---- world rows: gates and moved region markers (docs/design/WEB_HUD.md section 4.2) ------------------------------
// The mirror follows qpos, but a gate closing or a region marker the mover teleports is a static geom the simulator
// moves through model.geom_pos: the rows that report it carry the geom's pose and the viewport applies it.
const WORLD_KINDS = new Set(['scene/gate', 'scene/object_motion']);
let liveWorld = [];            // live: the world rows since the last scene message (the dict already holds the older)

/** One row's effect on the viewport's static geoms: an episode start puts them back as the scene dict states them
 * (replay; live gets a fresh scene message instead), a world row moves its geom. */
function applyWorld(row, scene) {
  if (!vpReady || !row) return;
  if (row.kind === 'task/episode_start') {
    if (scene) vpCall('restoreWorld', scene);
  } else if (WORLD_KINDS.has(row.kind)) {
    vpCall('applyWorldRow', row);
  }
}

/** The world as it stands at the clock: the scene dict's poses, then the world rows played since it was read. */
function syncWorld() {
  if (!vpReady) return;
  if (mode === 'replay' && player && bundle) {
    vpCall('restoreWorld', bundle.scene);
    for (const r of player.playedRows()) applyWorld(r, bundle.scene);
  } else if (mode === 'live') {
    for (const r of liveWorld) applyWorld(r, null);
  }
}

async function loadModelInto(bytes, scene) {
  note(`Loading the model (${fmtBytes(bytes.byteLength)})…`);
  try {
    await vp.loadModel(bytes);
    vpReady = true;
    if (scene) vpCall('applyScene', scene);
    syncWorld();
    // a view asked for in the URL is the viewport's own framing already: refitting would keep its direction but not its
    // distance
    if (!vpCall('hasOwnView')) vpCall('frameScene');
    vpCall('setTheme', theme());
    note('');
    ui.cams.hidden = false;
    lastPlanSeq = -1;
    lastSwingKey = null;
    lastHighlight = undefined;
  } catch (e) {
    vpReady = false;
    note(`The model did not load: ${e && e.message ? e.message : e}`, 'error');
    console.error('viewport.loadModel:', e);
  }
}

function onDrag({ name, pos, live: dragging }) {
  if (mode !== 'live' || !live || dragging || !name || !Array.isArray(pos)) return;
  const sent = live.send({ type: 'move_object', name, pos: pos.map((v) => +Number(v).toFixed(4)) });
  if (sent) {
    // the viewer's own move goes into the feed, so the reaction that follows (a re-edit, a pause, a turn) reads as one
    reduce(state, { kind: 'viewer', t_wall: mirror && mirror.now() != null ? mirror.now() : null, t: clock.t,
      text: `you moved ${name} to (${pos.slice(0, 2).map((v) => Number(v).toFixed(2)).join(', ')})` });
  }
  setTimeout(() => { lastHighlight = undefined; }, DROP_SETTLE_MS);
}

// the hint line says for a moment why something did not happen, then goes back to its own hint: the viewport raises
// one when a drag cannot apply (a replay has no simulator to move the object), the recorder when the browser refused
let hintTimer = 0;
function flashHint(text) {
  if (!text) return;
  const base = ui.hint.dataset.base ?? ui.hint.textContent;
  ui.hint.dataset.base = base;
  ui.hint.textContent = text;
  ui.hint.hidden = false;
  ui.hint.classList.add('flash');
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => {
    ui.hint.textContent = ui.hint.dataset.base;
    ui.hint.classList.remove('flash');
    if (!ui.hint.textContent) ui.hint.hidden = true;     // the empty page has no hint of its own to go back to
  }, HINT_MS);
}
ui.viewport.addEventListener('viewport-hint', (e) => flashHint(e.detail ? String(e.detail) : ''));

// ---- recording the page (src/util/recorder.js) ------------------------------------------------------------------
// One button: Record asks the browser for this tab; while it records the button reads "Stop 0:12" and a click stops
// it. The file is named after the replayed episode, or 'live'.
const recorder = createRecorder({
  onState: ({ recording, elapsed_s: s }) => {
    ui.recBtn.classList.toggle('recording', recording);
    ui.recBtn.setAttribute('aria-pressed', String(recording));
    ui.recLabel.textContent = recording ? `Stop ${fmtClock(s)}` : 'Record';
  },
  onError: (msg) => flashHint(msg),
});
ui.recBtn.addEventListener('click', () => {
  if (recorder.recording) recorder.stop();
  else recorder.start(mode === 'replay' && episodeId ? episodeId : 'live');
});
// leaving the page ends the capture (the browser keeps no recorder alive without its page)
window.addEventListener('pagehide', () => recorder.stop());

ui.cams.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-cam]');
  if (!b) return;
  if (b.dataset.cam === 'frame') vpCall('frameScene');
  else vpCall('cameraPreset', b.dataset.cam);
});

// ---- the header ----------------------------------------------------------------------------------------------------
function setBadge(text, cls = '') {
  ui.badge.textContent = text;
  ui.badge.className = `mode-badge mono ${cls}`.trim();
}

function setMode(m) {
  mode = m;
  feed.setMode(m);
  ui.stage.classList.toggle('is-empty', m === 'empty');
  ui.empty.hidden = m !== 'empty';
  ui.hint.hidden = m === 'empty';
  if (m === 'replay') {
    setBadge('REPLAY');
    ui.hint.textContent = 'Replay · objects can be moved in a live run';
  } else if (m === 'live') {
    setBadge('CONNECTING', 'waiting');
    ui.hint.textContent = 'Drag an object on the table to move it';
  }
  delete ui.hint.dataset.base;
  if (m === 'empty') {
    setBadge('NO EPISODE');
  }
}

function headerMeta() {
  const e = state.episode;
  const bits = [];
  if (e.scene) bits.push(e.scene);
  if (e.seed != null) bits.push(`seed ${e.seed}`);
  // the variant the scorecard names (C-4's level of the balls, C-6's swing): a label fixed before the episode began
  const level = levelText(e.score_card);
  if (level) bits.push(level);
  if (mode === 'replay' && bundle && bundle.meta.title && ui.picker.hidden) bits.push(bundle.meta.title);
  const text = bits.join(' · ');
  if (ui.epMeta.textContent !== text) ui.epMeta.textContent = text;
}

function episodeUrl(id) {
  if (/^https?:\/\//.test(id) || id.endsWith('.json')) return new URL(id, location.href).href;
  return new URL(`episodes/${id}/episode.json`, location.href).href;
}

async function sameOriginBridge() {
  if (!/^https?:$/.test(location.protocol)) return null;          // file:// pages have no bridge of their own
  try {
    const res = await fetch(new URL('api/scene', location.href), { cache: 'no-store' });
    if (!res.ok || !(res.headers.get('content-type') || '').includes('json')) return null;
    const scene = await res.json();
    if (!scene || typeof scene !== 'object' || scene.nq == null) return null;
  } catch {
    return null;
  }
  return new URL('ws', location.href).href.replace(/^http/, 'ws');
}

async function loadIndex() {
  try {
    const res = await fetch(new URL('episodes/index.json', location.href));
    if (!res.ok) return [];
    const list = await res.json();
    return Array.isArray(list) ? list.filter((x) => x && x.id) : [];
  } catch {
    return [];
  }
}

// The paper's demo scenes in the paper's own order (docs/design/PAPER_SCENES.md): the picker sorts a group's bundles by it
// and labels them by the paper's code and name instead of the preset path. A scene not listed keeps the index's title.
const PAPER_SCENES = [
  ['papers/a11_teleport_grasp', 'A-1-1', 'Teleport grasp'],
  ['papers/a12_moving_goal', 'A-1-2', 'Moving goal'],
  ['papers/a21_moving_capture', 'A-2-1', 'Moving capture'],
  ['papers/a22_slot_wall', 'A-2-2', 'Slot wall'],
  ['papers/a22_pillar_reach', 'A-2-2', 'Pillar reach'],
  ['papers/a22_wall_reroute', 'A-2-2', 'Wall reroute'],
  ['papers/b1_window_crawl', 'B-1', 'Window crawl'],
  ['papers/b2a_clear_goal', 'B-2a', 'Clear the goal'],
  ['papers/b2b_clear_access', 'B-2b', 'Clear the access'],
  ['papers/b3_pressure_plate', 'B-3', 'Pressure plate'],
  ['papers/b4_gesture_gates', 'B-4', 'Gesture gates'],
  ['papers/c1_conveyor_pick', 'C-1', 'Conveyor pick'],
  ['papers/c2_ball_maze', 'C-2', 'Ball maze'],
  ['papers/c3_balloon_keepup', 'C-3', 'Balloon keep-up'],
  ['papers/c4_paddle_return', 'C-4', 'Paddle return'],
  ['papers/c4_paddle_serve', 'C-4s', 'Paddle return, served'],
  ['papers/c5_pan_toss', 'C-5', 'Pan toss'],
  ['papers/c6_banana_swing', 'C-6', 'Banana swing'],
];
const PAPER_RANK = new Map(PAPER_SCENES.map(([scene], i) => [scene, i]));

function paperScene(x) {
  const scene = typeof x.scene === 'string' ? x.scene : '';
  const i = PAPER_RANK.get(scene);
  return i == null ? null : PAPER_SCENES[i];
}

/** An option of the picker. `withScore`: the score where the bundle carries a scorecard ("8/10 balls returned", from
 * the index rebuilt with it) -- left out of the option being replayed, whose closed picker in the header would
 * otherwise tell the result before the playhead gets there (the chip says it at the end). */
function optionLabel(x, withScore = true) {
  const dur = num(x.duration_s);
  const sc = withScore ? pickerScore(x.score) : '';
  const clock = `${dur != null ? ` · ${fmtClock(dur)}` : ''}${sc ? ` · ${sc}` : ''}`;
  const ps = paperScene(x);
  if (!ps) return `${x.title || x.id}${clock}`;
  const seed = Number.isFinite(Number(x.seed)) ? ` · seed ${x.seed}` : '';
  // a bundle exported with its own title (not the exporter's "<scene>, seed <n>") keeps that title after the scene's name:
  // the same scene and seed recorded on another layout ("one-room start, seed 9002")
  const title = typeof x.title === 'string' ? x.title.trim() : '';
  const own = title && !title.startsWith(`${x.scene}, seed`);
  return own ? `${ps[1]} ${ps[2]} · ${title}${clock}` : `${ps[1]} ${ps[2]}${seed}${clock}`;
}

// Within a group: the paper's scenes in the paper's order, then by seed; other bundles after them in the index's order.
function sortedForPicker(list) {
  const rank = (x) => {
    const i = PAPER_RANK.get(typeof x.scene === 'string' ? x.scene : '');
    return i == null ? PAPER_SCENES.length : i;
  };
  const seed = (x) => (Number.isFinite(Number(x.seed)) ? Number(x.seed) : 0);
  return list
    .map((x, i) => ({ x, i }))
    .sort((a, b) => {
      const ra = rank(a.x);
      const rb = rank(b.x);
      if (ra !== rb) return ra - rb;
      if (ra < PAPER_SCENES.length && seed(a.x) !== seed(b.x)) return seed(a.x) - seed(b.x);   // the paper's scenes: by seed
      return a.i - b.i;                                                                          // the rest: the index's order
    })
    .map(({ x }) => x);
}

// The picker: one option per bundle of episodes/index.json; bundles that sit in a group folder (`"group": "basic_tasks"`,
// id `basic_tasks/<id>`) go under an <optgroup> headed by the folder's name. Groups that hold the paper's demo scenes come
// first, the others in the index's order; inside a group the paper's scene order (see PAPER_SCENES), then the seed.
function fillPicker(list, current) {
  if (!list.length) return;
  const groupOf = (x) => (typeof x.group === 'string' && x.group ? x.group : null);
  const groupNames = [];
  for (const x of list) {
    const g = groupOf(x);
    if (g && !groupNames.includes(g)) groupNames.push(g);
  }
  const hasPaper = (g) => list.some((x) => groupOf(x) === g && paperScene(x));
  groupNames.sort((a, b) => Number(hasPaper(b)) - Number(hasPaper(a)));      // stable: paper groups first, the rest as indexed
  const nodes = [];
  const makeOption = (x) => {
    const o = document.createElement('option');
    o.value = x.id;
    o.textContent = optionLabel(x, x.id !== current);
    if (x.id === current) o.selected = true;
    return o;
  };
  for (const g of groupNames) {
    const og = document.createElement('optgroup');
    og.label = g.replace(/_/g, ' ');
    for (const x of sortedForPicker(list.filter((y) => groupOf(y) === g))) og.appendChild(makeOption(x));
    nodes.push(og);
  }
  for (const x of sortedForPicker(list.filter((y) => !groupOf(y)))) nodes.push(makeOption(x));
  ui.select.replaceChildren(...nodes);
  ui.picker.hidden = false;
  ui.select.addEventListener('change', () => {
    const q = new URLSearchParams(location.search);
    q.delete('ws');
    q.delete('t');
    q.set('episode', ui.select.value);
    location.search = q.toString();
  });
}

function goLive(url) {
  const q = new URLSearchParams(location.search);
  q.delete('episode');
  q.delete('t');
  q.set('ws', url || DEFAULT_WS);
  location.search = q.toString();
}

ui.connectForm.addEventListener('submit', (e) => {
  e.preventDefault();
  goLive(ui.wsUrl.value.trim());
});
ui.emptyConnect.addEventListener('submit', (e) => {
  e.preventDefault();
  goLive(ui.emptyConnect.querySelector('input').value.trim());
});

// ---- replay --------------------------------------------------------------------------------------------------------
/** The bundle's own notes (what the recording lacks, how its frames were timed) behind a small disclosure; a scene that
 * describes itself (the scene dict's `description`: what the robot does and which aids it has, in plain words) comes
 * first, under "about this scene". */
function showNotes(notes, about = null) {
  const box = $('vp-info');
  const list = Array.isArray(notes) ? notes.filter(Boolean) : [];
  const text = typeof about === 'string' && about.trim() ? about.trim() : null;
  box.hidden = !list.length && !text;
  const items = list.map((n) => {
    const li = document.createElement('li');
    li.textContent = String(n);
    return li;
  });
  if (text) {
    const li = document.createElement('li');
    li.className = 'about';
    const lbl = document.createElement('span');
    lbl.className = 'lbl mono';
    lbl.textContent = 'about this scene';
    li.append(lbl, document.createTextNode(text));
    items.unshift(li);
  }
  box.querySelector('ul').replaceChildren(...items);
}

function seed(s, b) {
  reduce(s, { kind: 'library', items: initialLibrary(b) });
  reduce(s, { kind: 'scene', scene: b.scene || b.meta.scene, seed: b.meta.seed });
  // the task's pills from the start: a recording's first status row often comes late (the task writes one on a change);
  // a seek seeds again, so the bundle's shape is read once
  if (!shapes.has(b)) shapes.set(b, taskShape(b.rows));
  const shape = shapes.get(b);
  if (shape) reduce(s, shape);
  // the judge's scorecard of the whole episode: the chip, the Score block and the ticks reveal it up to the playhead
  if (b.score) reduce(s, { kind: 'score', card: b.score });
  return s;
}
const shapes = new WeakMap();

function rebuild() {
  panel.reset(state);
  memory.reset();
  feed.reset(state, ctx());
}

async function startReplay(url, vpReady$) {
  setMode('replay');
  note('Loading the episode…');
  try {
    bundle = await loadBundle(url);
  } catch (e) {
    note(`The episode did not load: ${e.message}`, 'error');
    console.error('replay:', e.message);
    return;
  }
  note('');
  showNotes(bundle.meta.notes, bundle.scene && bundle.scene.description);
  state = seed(initialState(), bundle);
  const skimCfg = await skimConfig$;
  const skim = skimProfile(bundle.meta.scene, skimOverrides(skimCfg, episodeId ?? bundle.meta.id, bundle.meta.scene));
  player = createPlayer(bundle, {
    onRows: (rows) => {
      for (const r of rows) {
        reduce(state, r);
        applyWorld(r, bundle.scene);
      }
    },
    onSeek: (t, rows) => {
      state = seed(initialState(), bundle);
      for (const r of rows) reduce(state, r);
      tick(state, { t: player.simAt(t), t_wall: player.t0 + t });
      rebuild();
      // the gates and markers as the scene starts, then every move up to the target: a seek back undoes the later ones
      if (vpReady) {
        vpCall('restoreWorld', bundle.scene);
        for (const r of rows) applyWorld(r, bundle.scene);
      }
    },
    onState: ({ playing, speed, skim: on }) => {
      feed.setPlaying(playing);
      feed.setSpeed(speed);
      feed.setSkim(on);
    },
  }, { skim, skimOn: skimAtLoad() });
  t0 = player.t0;
  feed.setTicks(player.ticks, player.duration);
  feed.setSkimSpans(player.skim.spans, player.duration);
  feed.setSkim(player.skimOn);
  feed.setScoreTicks(scoreTicks(bundle.score, player.relAt));
  feed.setSpeed(player.speed);
  const speed = num(params.get('speed'));
  if (speed != null && SPEEDS.includes(speed)) player.setSpeed(speed);
  const start = num(params.get('t'));
  if (start != null && start > 0) player.seek(start);
  else rebuild();
  if (params.get('autoplay') !== '0') player.play();
  else feed.setPlaying(false);
  for (const err of bundle.errors) console.warn('replay:', err);

  if (await vpReady$) {
    vpCall('setInteractive', false);
    if (bundle.modelBytes) {
      await loadModelInto(bundle.modelBytes, bundle.scene);
      vpCall('setInteractive', false);          // a replay cannot move objects: dragging shows a hint instead
    } else {
      note('This episode carries no 3-D model, so the world view is off. The pipeline replays from the recorded rows.');
    }
  }
}

// ---- live ----------------------------------------------------------------------------------------------------------
function startLive(url, vpReady$) {
  setMode('live');
  ui.wsUrl.value = url;
  mirror = createLiveMirror();
  let library = null;
  let scene = null;
  let hello = null;
  let modelUrl = null;
  let robot = '';
  note('Connecting to the simulator…');
  live = connectLive(url, {
    onHello: async (msg) => {
      hello = msg;
      if (hello.scene != null) reduce(state, { kind: 'scene', scene: hello.scene, seed: hello.seed });
      const mu = modelUrlFor(url, hello.model_url);
      if (mu === modelUrl) return;
      modelUrl = mu;
      if (!(await vpReady$)) return;
      try {
        await loadModelInto(await fetchModel(mu), scene);
        vpCall('setInteractive', true);
      } catch (e) {
        note(`The model did not load from the simulator: ${e.message}`, 'error');
        console.error('live model:', e.message);
      }
    },
    onScene: (sc) => {
      scene = sc;
      liveWorld = [];                          // the dict holds the gates and markers as they stand now
      reduce(state, { kind: 'scene', scene: sc });
      if (vpReady) vpCall('applyScene', sc);
    },
    onLibrary: (items) => {
      library = items;
      reduce(state, { kind: 'library', items });
    },
    onRows: (rows) => {
      // the bridge replays its history on every connect: the state is rebuilt from it
      state = initialState();
      if (library) reduce(state, { kind: 'library', items: library });
      if (hello) reduce(state, { kind: 'scene', scene: hello.scene, seed: hello.seed });
      if (scene) reduce(state, { kind: 'scene', scene });
      for (const r of rows) reduce(state, r);
      t0 = state.episode.t0_wall;
      rebuild();
      memory.arm();
    },
    onRow: (row) => {
      reduce(state, row);
      if (t0 == null) t0 = state.episode.t0_wall;
      if (row && WORLD_KINDS.has(row.kind)) {
        liveWorld.push(row);
        applyWorld(row, null);
      }
    },
    onState: (msg) => {
      mirror.push(msg);
      const key = `${msg.mode}|${msg.state}`;
      if (key !== robot) {
        robot = key;
        reduce(state, { kind: 'robot', mode: msg.mode, state: msg.state });
      }
    },
    onAck: (msg) => {
      if (msg.what === 'move_object' && !msg.ok) {
        reduce(state, { kind: 'viewer', t_wall: mirror.now(), t: clock.t, text: `the move was refused: ${msg.error || 'unknown reason'}` });
      }
    },
    onStatus: (st, info) => {
      if (st === 'connected') {
        setBadge('LIVE', 'live');
        if (!vpReady && !ui.note.classList.contains('error')) note('');
      } else if (st === 'reconnecting') {
        setBadge('RECONNECTING', 'waiting');
        note(`No simulator at ${url} yet. Retrying in ${Math.round((info && info.delay_ms) / 1000) || 1} s. Start it with sprout-sim run --web.`);
      } else {
        setBadge('CLOSED');
      }
    },
  });
}

// ---- the frame loop ------------------------------------------------------------------------------------------------
function ctx() {
  // `speed` paces the panel's reveal of JEV's steps (a live run plays at 1x)
  // `relAt`: a scorecard row's sim time on the time bar (a replay; a live run shows its rows' times since the start);
  // `at_end`: the replay's playhead at the recording's last moment (an episode cut off before its verdict ends there)
  const replaying = mode === 'replay' && !!player;
  return { t: clock.t, t_wall: clock.t_wall, t0, mode, playing: player ? player.playing : mode === 'live',
    speed: replaying ? player.speed : 1, relAt: replaying ? player.relAt : null,
    at_end: replaying && player.duration > 0 && player.time >= player.duration - 1e-3 };
}

function syncViewport() {
  if (!vpReady) return;
  const j = state.jev;
  if (j.plan_seq !== lastPlanSeq) {
    lastPlanSeq = j.plan_seq;
    lastProgress = -1;
    vpCall('setPlan', j.plan || null);
  }
  const run = state.engine.run;
  const plan = j.plan;
  if (plan && run && !run.ended && run.motion === plan.motion) {
    const entry = num(plan.entry_s, 0);
    const f = clamp((num(run.phase, 0) - entry) / Math.max(1e-6, 1 - entry), 0, 1);
    if (Math.abs(f - lastProgress) > 0.002) {
      lastProgress = f;
      vpCall('setProgress', f);
    }
  }
  // a swinging target's predicted arc and the meeting planned on it, while the run that predicts it goes on
  const sw = swingView(state, clock.t);
  const swKey = sw ? `${j.swing_seq}|${sw.meeting ? 1 : 0}` : 'none';
  if (swKey !== lastSwingKey) {
    lastSwingKey = swKey;
    vpCall('setSwing', sw);
  }
  // the object the current command is bound to, while JEV decides it or the engine runs it
  const c = state.llm.choice;
  const active = j.busy === 'deciding' || (run && !run.ended);
  const target = active && c ? boundName(c.bindings) : null;
  if (target !== lastHighlight) {
    lastHighlight = target;
    vpCall('highlightObject', target ? refName(target) : null);
  }
}

function renderHud() {
  const c = ctx();
  panel.render(state, c);
  memory.render(state, c);
  feed.render(state, c);
  if (mode === 'replay' && player) feed.setTime(clock.t_rel);
  else if (mode === 'live') {
    const start = state.episode.t_start;
    feed.setTime(clock.t != null && start != null ? clock.t - start : clock.t ?? 0);
  }
  headerMeta();
  const clockText = clock.t != null ? `sim ${clock.t.toFixed(1)} s` : '';
  if (ui.clock.textContent !== clockText) ui.clock.textContent = clockText;
  ui.memory.classList.toggle('busy', state.jev.busy === 'menu');
}

/** Advance the clock to `now` (ms): rows that became due are reduced, the time-derived fields ticked, the mirror posed. */
/** The fast-forward badge over the world and the toggle's glow: shown while the playing clock runs through a skimmed
 * core (from the first moment it runs faster than the recording), with the core's factor and what is being waited for. */
let ffKey = null;
function showSkim(out) {
  const span = out && out.playing && out.span && out.rate > 1.05 ? out.span : null;
  const key = span ? `${span.kind}|${Math.round(span.k)}` : null;
  if (key === ffKey) return;
  ffKey = key;
  feed.setSkimming(!!span);
  if (!ui.ff) return;
  ui.ff.classList.toggle('on', !!span);
  if (!span) return;
  ui.ff.dataset.kind = span.kind;
  ui.ff.querySelector('.ff-k').textContent = `${Math.round(span.k)}×`;
  ui.ff.querySelector('.ff-what').textContent = SKIM_WHAT[span.kind] || 'waiting';
}

function pump(now) {
  if (mode === 'replay' && player) {
    const out = player.step(now);
    clock = { t: out.t_sim, t_wall: out.t_wall, t_rel: out.t_rel };
    showSkim(out);
    if (out.qpos && vpReady) vpCall('setState', out.qpos);
  } else if (mode === 'live' && mirror) {
    const smp = mirror.sample(now);
    if (smp) {
      clock = { t: smp.t, t_wall: smp.t_wall, t_rel: 0 };
      if (vpReady) vpCall('setState', smp.qpos);
    }
  }
  tick(state, clock);
  syncViewport();
  if (now - lastHud >= HUD_FRAME_MS) {
    lastHud = now;
    renderHud();
  }
}

function frame() {
  requestAnimationFrame(frame);
  // one clock for both paths: an animation frame's own stamp can run ahead of performance.now() (in a headless
  // capture by far), and mixing the two would make the playback jump
  lastRaf = performance.now();
  pump(lastRaf);
}

// animation frames stop in a hidden tab and come rarely in a headless capture; the playback clock is time-based, so a
// timer can stand in for them (the replay keeps its pace, rows due in the meantime are reduced at once)
setInterval(() => {
  const now = performance.now();
  if (now - lastRaf > RAF_STALL_MS) pump(now);
}, HUD_FRAME_MS);

// ---- keyboard and resizing -----------------------------------------------------------------------------------------
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const tgt = e.target;
  if (tgt && tgt.closest && tgt.closest('input, select, textarea, [contenteditable="true"]')) return;
  switch (e.key) {
    case ' ':
      if (player && !(tgt && tgt.closest && tgt.closest('button, summary'))) {
        e.preventDefault();
        player.toggle();
      }
      break;
    case 'ArrowLeft':
      if (player) {
        e.preventDefault();
        player.seek(player.time - SEEK_STEP_S);
      }
      break;
    case 'ArrowRight':
      if (player) {
        e.preventDefault();
        player.seek(player.time + SEEK_STEP_S);
      }
      break;
    case '0':
      // half speed has no key of its own: 0 stands for ½×
      if (player) player.setSpeed(0.5);
      break;
    case '1':
    case '2':
    case '4':
      if (player) player.setSpeed(Number(e.key));
      break;
    case 'f':
    case 'F':
      vpCall('frameScene');
      break;
    case 't':
    case 'T':
      setTheme(theme() === 'dark' ? 'light' : 'dark');
      break;
    case 's':
    case 'S':
      if (player) setSkim(!player.skimOn);
      break;
    default:
  }
});

if (typeof ResizeObserver === 'function') {
  new ResizeObserver(() => vpCall('resize')).observe(ui.viewport);
  new ResizeObserver(() => {
    panel.relayout();
    memory.relayout();
  }).observe(ui.stage);
} else {
  window.addEventListener('resize', () => {
    vpCall('resize');
    panel.relayout();
    memory.relayout();
  });
}

// ?debug=1 also reports a page wider than the window (the layout must never scroll sideways), naming the widest parts
function checkOverflow() {
  const doc = document.documentElement;
  if (doc.scrollWidth <= doc.clientWidth + 1) return;
  const wide = [...document.querySelectorAll('body *')]
    .filter((x) => x.getBoundingClientRect().right > doc.clientWidth + 1 && !x.closest('.mscroll, .feed, svg'))
    .slice(0, 4)
    .map((x) => `${x.tagName.toLowerCase()}${x.id ? `#${x.id}` : ''}${x.className && typeof x.className === 'string' ? `.${x.className.split(' ')[0]}` : ''}`);
  console.error(`horizontal overflow: the page is ${doc.scrollWidth}px wide in a ${doc.clientWidth}px window (${wide.join(', ')})`);
}
if (params.get('debug') === '1') {
  setTimeout(checkOverflow, 1500);
  window.addEventListener('resize', () => setTimeout(checkOverflow, 300));
}

// ---- boot ----------------------------------------------------------------------------------------------------------
async function boot() {
  requestAnimationFrame(frame);
  const vpReady$ = initViewport();
  const ws = params.get('ws');
  const ep = params.get('episode');
  if (ws) {
    startLive(ws, vpReady$);
    return;
  }
  if (!ep) {
    // served by the bridge itself (sprout-sim run --web): its /api/scene answers, so the page follows that simulator
    // without any parameter; a static copy (GitHub Pages, python -m http.server) has no such route and replays
    const own = await sameOriginBridge();
    if (own) {
      startLive(own, vpReady$);
      return;
    }
  }
  const index = ep ? null : await loadIndex();
  if (ep) {
    episodeId = ep;
    loadIndex().then((list) => fillPicker(list, ep));
    await startReplay(episodeUrl(ep), vpReady$);
    return;
  }
  if (index.length) {
    episodeId = index[0].id;
    fillPicker(index, index[0].id);
    await startReplay(episodeUrl(index[0].id), vpReady$);
    return;
  }
  setMode('empty');
  note('');
}

boot().catch((e) => console.error('boot:', e && e.stack ? e.stack : e));
