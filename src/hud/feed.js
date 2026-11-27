// The bottom bar (docs/design/WEB_HUD.md sections 8.1, 8.5 and 8.6): the replay controls (play / pause, speed, the skim
// toggle, a scrubber with the episode's event ticks coloured by actor and its skimmed waits hatched on the track, the
// time), or a LIVE indicator with the elapsed time; the task's
// progress (its predicates, or a `papers` task's goals with a counter for each component goal), the score chip of an
// episode with a scorecard (its primary number at the playhead, model/score.js) and the outcome; and the event feed, the
// page's full record and its only scrolling element.

import { h, s, setText, setAttr, setClass, setHidden, setStyle } from '../util/dom.js';
import { fmtClock, fmtClockTenths, num, clamp } from '../util/format.js';
import { actorVar, ACTOR_LABEL } from '../util/colors.js';
import { SPEEDS } from '../transport/replay.js';
import { taskPills } from '../model/pipeline.js';
import { scoreView, fmtPrimary } from '../model/score.js';

const STICK_PX = 8;   // the feed follows new lines while the viewer is this close to its bottom
// the speed buttons' faces and keys: half speed is "½×" on the key 0 (there is no "½" key), the others their digit
const SPEED_FACE = { 0.5: '½×' };
const SPEED_KEY = { 0.5: '0' };

const ICON_PLAY = 'M7 4.5v11l9-5.5z';
const ICON_PAUSE = 'M6 4.5h3v11H6zM11 4.5h3v11h-3z';

/**
 * `root`: the bar element. `handlers`: `onToggle()`, `onSeek(t_rel)`, `onSpeed(n)`, `onSkim()` (the skim toggle was
 * clicked), `onScore()` (the score chip was clicked: the panel opens the Score block).
 */
export function createFeed(root, handlers = {}) {
  const playIcon = s('path', { d: ICON_PLAY });
  const play = h('button', { class: 'play', type: 'button', 'aria-label': 'Play', title: 'Play / pause (space)' },
    s('svg', { viewBox: '0 0 20 20', 'aria-hidden': 'true' }, playIcon));
  const speeds = h('div', { class: 'speeds', role: 'group', 'aria-label': 'Playback speed' },
    ...SPEEDS.map((n) => {
      const face = SPEED_FACE[n] ?? `${n}×`;
      return h('button', { type: 'button', 'data-speed': String(n), title: `${face} speed (${SPEED_KEY[n] ?? n})`,
        'aria-label': `${n} times speed` }, face);
    }));
  // the skim toggle: on, the long waits play faster (model/skim.js); it glows while the playhead is in one
  const skimBtn = h('button', { class: 'skim-btn', type: 'button', 'aria-pressed': 'true',
    title: 'Fast-forward the long waits: the LLM thinking, DM building the menu (s)' },
  s('svg', { class: 'skim-glyph', viewBox: '0 0 22 12', 'aria-hidden': 'true' },
    s('path', { d: 'M1 1.2l8.5 4.8L1 10.8z' }), s('path', { d: 'M11.5 1.2l8.5 4.8-8.5 4.8z' })),
  h('span', { class: 'skim-label mono' }, 'skim waits'));
  const ticks = s('svg', { class: 'ticks', viewBox: '0 0 1000 14', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  // the skimmed cores, hatched over the track (where the replay will run faster)
  const skims = h('div', { class: 'skims', 'aria-hidden': 'true' });
  // the scorecard's trials, under the track: clipped at the playhead, so the bar never tells how the game goes on
  const sticks = s('svg', { class: 'sticks', viewBox: '0 0 1000 6', preserveAspectRatio: 'none', 'aria-hidden': 'true',
    hidden: true });
  const played = h('div', { class: 'played' });
  const knob = h('div', { class: 'knob' });
  const tip = h('div', { class: 'tip mono', hidden: true });
  const scrub = h('div', { class: 'scrub', role: 'slider', tabindex: '0', 'aria-label': 'Episode time', 'aria-valuemin': '0' },
    ticks, h('div', { class: 'track' }, played), skims, sticks, knob, tip);
  const liveInd = h('div', { class: 'live-ind', hidden: true },
    h('span', { class: 'live-dot', 'aria-hidden': 'true' }), h('span', { class: 'mono' }, 'LIVE'), h('span', { class: 'live-t mono' }));
  const time = h('span', { class: 'time mono' }, '0:00 / 0:00');
  const preds = h('div', { class: 'preds', 'aria-label': 'Task predicates' });
  // the score chip: the scorecard's primary at the playhead ("balls returned 4/10 balls"), its verdict after the end
  const chip = h('button', { class: 'score-chip', type: 'button', hidden: true, 'aria-label': 'Score: open the record' },
    h('span', { class: 'sc-l' }), h('span', { class: 'sc-v mono' }), h('span', { class: 'sc-m mono', hidden: true }));
  const outcome = h('span', { class: 'pill outcome mono', hidden: true });
  const list = h('ol', { class: 'feed', 'aria-label': 'Event feed' });
  const empty = h('li', { class: 'feed-empty' }, 'No events yet.');
  list.append(empty);
  const jump = h('button', { class: 'feed-jump mono', type: 'button', hidden: true }, '↓ latest');
  root.replaceChildren(
    h('div', { class: 'transport' }, play, speeds, skimBtn, scrub, liveInd, time, h('div', { class: 'spacer' }), chip, preds,
      outcome),
    h('div', { class: 'feed-wrap' }, list, jump));
  chip.addEventListener('click', () => handlers.onScore?.());

  let mode = 'replay';
  let duration = 0;
  let scored = false;     // the bar carries the scorecard's trial ticks
  let predsKey = null;
  let lastN = 0;
  let stick = true;
  let dragging = false;
  let pendingSeek = null;

  play.addEventListener('click', () => handlers.onToggle?.());
  speeds.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-speed]');
    if (b) handlers.onSpeed?.(Number(b.dataset.speed));
  });
  skimBtn.addEventListener('click', () => handlers.onSkim?.());

  // scrubbing: pointer down / move seeks (once per frame), hovering shows the time under the pointer
  const tAt = (clientX) => {
    const r = scrub.getBoundingClientRect();
    return clamp((clientX - r.left) / Math.max(1, r.width), 0, 1) * duration;
  };
  const flushSeek = () => {
    if (pendingSeek != null) handlers.onSeek?.(pendingSeek);
    pendingSeek = null;
  };
  scrub.addEventListener('pointerdown', (e) => {
    if (mode !== 'replay' || !duration) return;
    dragging = true;
    scrub.setPointerCapture(e.pointerId);
    pendingSeek = tAt(e.clientX);
    requestAnimationFrame(flushSeek);
    setClass(scrub, 'dragging', true);
  });
  scrub.addEventListener('pointermove', (e) => {
    if (mode !== 'replay' || !duration) return;
    const t = tAt(e.clientX);
    const r = scrub.getBoundingClientRect();
    setHidden(tip, false);
    tip.style.left = `${clamp(e.clientX - r.left, 0, r.width)}px`;
    setText(tip, fmtClock(t));
    if (dragging) {
      if (pendingSeek == null) requestAnimationFrame(flushSeek);
      pendingSeek = t;
    }
  });
  const end = () => {
    dragging = false;
    setClass(scrub, 'dragging', false);
  };
  scrub.addEventListener('pointerup', end);
  scrub.addEventListener('pointercancel', end);
  scrub.addEventListener('pointerleave', () => setHidden(tip, true));

  list.addEventListener('scroll', () => {
    stick = list.scrollTop + list.clientHeight >= list.scrollHeight - STICK_PX;
    if (stick) setHidden(jump, true);
  }, { passive: true });
  jump.addEventListener('click', () => {
    list.scrollTop = list.scrollHeight;
    stick = true;
    setHidden(jump, true);
  });

  /** One pill of the task's progress: a predicate (`goal_0`, `in_region`) or a component goal's counter, whose label
   * keeps the width of its widest value (`taken 3/3`) so the bar never moves while it counts, and whose fill grows with
   * the count. */
  function pillEl(p) {
    if (p.kind !== 'counter') return h('span', { class: 'pred mono', 'data-pred': p.key, title: `${p.key}: false` }, p.label);
    return h('span', { class: 'pred counter mono', 'data-pred': p.key },
      h('i', { class: 'cf', 'aria-hidden': 'true' }),
      h('span', { class: 'cl', style: { minWidth: `${p.width}ch` } }, p.label));
  }

  /** The pills from the state: built again only when the set changes (a pill keeps its element while its value moves). */
  function renderPills(st) {
    const pills = taskPills(st.episode);
    const key = pills.map((p) => `${p.kind}:${p.key}:${p.width ?? ''}`).join('|');
    if (key !== predsKey) {
      predsKey = key;
      preds.replaceChildren(...pills.map(pillEl));
    }
    pills.forEach((p, i) => {
      const el = preds.children[i];
      if (!el) return;
      setClass(el, 'on', p.on);
      setAttr(el, 'title', p.title);
      if (p.kind === 'counter') {
        setText(el.querySelector('.cl'), p.label);
        setStyle(el.querySelector('.cf'), 'width', `${(100 * p.frac).toFixed(1)}%`);
      }
    });
  }

  /** The score chip at the playhead (model/score.js scoreView: `ctx.t` is the playhead's sim time): the primary's label and
   * its running value, after the end the card's value with its verdict; hidden for an episode without a scorecard. The
   * value keeps the width of its widest form (`10/10 balls`), so the bar does not move while it counts. */
  function renderChip(st, ctx) {
    const v = scoreView(st.episode, ctx.t, { atEnd: ctx.at_end === true });
    setHidden(chip, !v);
    if (!v) return;
    setText(el(chip, '.sc-l'), v.label);
    const value = el(chip, '.sc-v');
    setText(value, v.text);
    const of = num(v.primary.of);
    setStyle(value, 'min-width', of != null ? `${fmtPrimary(of, of, v.primary.unit).length}ch` : null);
    const mark = el(chip, '.sc-m');
    const markText = v.mark ? (v.mark === 'passed' ? '✓' : '✗') : '';
    setHidden(mark, !markText && v.final);
    setText(mark, `${markText}${v.final ? '' : `${markText ? ' ' : ''}(unfinished)`}`);
    setClass(chip, 'ok', v.mark === 'passed');
    setClass(chip, 'fail', v.mark === 'failed');
    setClass(chip, 'ended', v.ended && !!v.card);
    setAttr(chip, 'title', `${v.title}\n(click: the record behind the number)`);
  }

  function lineEl(line, t0, animate = true) {
    const rel = line.t_wall != null && t0 != null ? line.t_wall - t0 : null;
    const li = h('li', { class: `ln${animate ? ' new' : ''}`, 'data-who': line.who, 'data-n': String(line.n) },
      h('time', { class: 'mono' }, rel != null ? fmtClockTenths(rel) : ''),
      h('span', { class: 'who', style: { color: `var(--${line.who}-ink, var(--muted))` } }, ACTOR_LABEL[line.who] || line.who),
      h('span', { class: 'tx' }, line.text));
    if (line.tone) li.dataset.tone = line.tone;
    return li;
  }

  function appendLines(st, ctx, rebuild) {
    const t0 = ctx.t0 ?? st.episode.t0_wall;
    if (rebuild) {
      list.replaceChildren(...st.feed.map((l) => lineEl(l, t0, false)));
      lastN = st.feed.length ? st.feed[st.feed.length - 1].n : 0;
      if (!st.feed.length) list.append(empty);
      list.scrollTop = list.scrollHeight;
      stick = true;
      setHidden(jump, true);
      return;
    }
    if (!st.feed.length || st.feed[st.feed.length - 1].n <= lastN) return;
    if (empty.isConnected) empty.remove();
    const frag = document.createDocumentFragment();
    for (const l of st.feed) if (l.n > lastN) frag.append(lineEl(l, t0));
    list.append(frag);
    lastN = st.feed[st.feed.length - 1].n;
    while (list.childElementCount > st.feed.length) list.firstElementChild.remove();
    if (stick) list.scrollTop = list.scrollHeight;
    else setHidden(jump, false);
  }

  return {
    /** 'replay' (controls and scrubber), 'live' (the LIVE indicator) or 'empty' (nothing to play). */
    setMode(m) {
      mode = m;
      setHidden(play, m !== 'replay');
      setHidden(speeds, m !== 'replay');
      setHidden(skimBtn, m !== 'replay');
      setHidden(scrub, m !== 'replay');
      setHidden(time, m !== 'replay');
      setHidden(liveInd, m !== 'live');
      setClass(root, 'is-live', m === 'live');
      setClass(root, 'is-empty', m === 'empty');
    },
    /** The episode's event ticks `[{t, who}]` and its duration (seconds). */
    setTicks(list2, dur) {
      duration = Math.max(0, num(dur, 0));
      setAttr(scrub, 'aria-valuemax', duration.toFixed(1));
      ticks.replaceChildren(...(list2 || []).map((k) => s('line', {
        x1: (1000 * k.t) / (duration || 1), x2: (1000 * k.t) / (duration || 1), y1: k.who === 'llm' ? 4 : 2, y2: 12,
        class: `tk tk-${k.who}`, stroke: actorVar(k.who), 'vector-effect': 'non-scaling-stroke',
      })));
    },
    /** The scorecard's trial ticks `[{t, ok}]` (model/score.js scoreTicks, seconds of the bar): thin marks under the
     * track, green for a trial that went the player's way, red for one that did not, faint for one that says neither;
     * shown only up to the playhead (setTime). An empty list (a bundle without a card) leaves the bar as it was. */
    setScoreTicks(list2) {
      const items = Array.isArray(list2) ? list2.filter((k) => num(k.t) != null) : [];
      // an SVG element has no `hidden` property: the attribute is what the stylesheet hides
      scored = items.length > 0;
      setAttr(sticks, 'hidden', scored ? null : true);
      setStyle(sticks, 'clip-path', 'inset(0 100% 0 0)');      // nothing shown until the clock says how far
      sticks.replaceChildren(...items.map((k) => s('line', {
        x1: (1000 * k.t) / (duration || 1), x2: (1000 * k.t) / (duration || 1), y1: 0, y2: 6,
        class: `stk ${k.ok === true ? 'ok' : k.ok === false ? 'no' : 'na'}`, 'vector-effect': 'non-scaling-stroke',
      })));
    },
    setPlaying(on) {
      playIcon.setAttribute('d', on ? ICON_PAUSE : ICON_PLAY);
      setAttr(play, 'aria-label', on ? 'Pause' : 'Play');
      setClass(play, 'on', on);
    },
    setSpeed(n) {
      for (const b of speeds.querySelectorAll('button')) setClass(b, 'on', Number(b.dataset.speed) === n);
    },
    /** The skim plan's cores `[{ca, cb}]` (seconds of the bar), hatched over the track while the skim is on. */
    setSkimSpans(spans, dur = duration) {
      const d = num(dur, 0) || 1;
      skims.replaceChildren(...(spans || []).map((x) => h('i', { style: {
        left: `${((100 * clamp(x.ca, 0, d)) / d).toFixed(3)}%`,
        width: `${((100 * (clamp(x.cb, 0, d) - clamp(x.ca, 0, d))) / d).toFixed(3)}%` } })));
      setHidden(skimBtn, mode !== 'replay');
    },
    /** The skim on or off (the toggle's state; the hatching shows only while it is on). */
    setSkim(on) {
      setAttr(skimBtn, 'aria-pressed', on ? 'true' : 'false');
      setClass(skimBtn, 'on', !!on);
      setClass(skims, 'off', !on);
    },
    /** The playhead is in a skimmed core right now (the toggle's glyph runs). */
    setSkimming(on) {
      setClass(skimBtn, 'active', !!on);
    },
    /** The clock: `t_rel` seconds into a replay, or the live elapsed seconds. */
    setTime(tRel) {
      const t = num(tRel, 0);
      if (mode === 'replay') {
        const f = duration ? clamp(t / duration, 0, 1) : 0;
        played.style.width = `${(100 * f).toFixed(2)}%`;
        knob.style.left = `${(100 * f).toFixed(2)}%`;
        // the trials the playhead has passed, and nothing beyond it
        if (scored) setStyle(sticks, 'clip-path', `inset(0 ${(100 - 100 * f).toFixed(2)}% 0 0)`);
        setAttr(scrub, 'aria-valuenow', t.toFixed(1));
        setText(time, `${fmtClock(t)} / ${fmtClock(duration)}`);
      } else if (mode === 'live') {
        setText(el(liveInd, '.live-t'), fmtClock(t));
      }
    },
    render(st, ctx = {}) {
      appendLines(st, ctx, false);
      renderPills(st);
      renderChip(st, ctx);
      const o = st.episode.outcome;
      const status = st.episode.status;
      const showRunning = !o && status && status !== 'idle';
      setHidden(outcome, !o && !showRunning);
      setText(outcome, o ? (o === 'success' ? 'success' : `failed · ${o}`) : showRunning ? status : '');
      setClass(outcome, 'ok', o === 'success');
      setClass(outcome, 'fail', !!o && o !== 'success');
      setAttr(outcome, 'title', st.episode.message || null);
    },
    /** Redraw the whole feed (after a seek or a reconnect). */
    reset(st, ctx = {}) {
      appendLines(st, ctx, true);
    },
  };
}

function el(root, sel) {
  return root.querySelector(sel);
}
