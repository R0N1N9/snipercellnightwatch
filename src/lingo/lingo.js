// Lingo Duel: the valley duel, except that ammunition is earned. Each round starts with one
// round chambered; the reload key opens a prompt in the language you are learning, and every
// correct answer loads a round. Each player picks their own language and level, so a strong
// French learner and an intermediate Spanish learner are both working at their own edge.
//
// What is asked: vocabulary and phrases both ways (pick the meaning / pick the word) and
// fill-the-gap grammar, from the built-in banks or from a lesson list (src/lingo/lesson.js).
// Missed items come back a few questions later and are weighted up in later matches (a small
// Leitner box per item, kept in localStorage).
//
// Tutoring: either player can be the Tutor. The tutor sets the lesson (it's sent to the learner),
// earns rounds on a timer instead of answering, and sees each of the learner's questions and
// answers live in the coach panel, where they can accept a close answer the checker refused.
// At the end of the match both get the same report: score, speed, what to review, and the
// misses in lesson format, ready to paste in as the next lesson.
import FR from './bank-fr.js';
import ES from './bank-es.js';
import { parseLesson, lessonLine, LESSON_LANGS, LESSON_MAX } from './lesson.js';
import { SkyTargets } from './sky.js';

export const LANGS = { fr: FR, es: ES };
export const LEVELS = ['a2', 'b1', 'b2', 'c1'];
export const LEVEL_NAMES = { a2: 'A2 · basics', b1: 'B1 · intermediate', b2: 'B2 · upper intermediate', c1: 'C1 · advanced' };

const RIGHT_T = 0.55; // seconds the confirmation stays up (the time it takes to load the round)
const WRONG_T = 2.6; // lockout after a miss, with the answer on screen
const STREAK_BONUS = 3; // every third correct answer in a row loads an extra round
const BOX_W = [4, 3, 2, 1.2, 0.7, 0.35]; // how often an item comes up, by Leitner box
export const TUTOR_T = 7; // the tutor earns a round this often (seconds of live play)
const SLOW_MS = 6000; // right, but slower than this on average: worth another look
const FEED_N = 6; // answers shown in the coach panel
const MIX_TYPED = 0.35; // Mixed style: the share of questions that ask you to type
const AUTO_N = 8, AUTO_UP = 7, AUTO_DOWN = 4; // auto level: window, step up at, step down at

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };

// Typed answers: case, accents and punctuation don't count, and neither does a leading article.
export function norm(s) {
  return String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[’`]/g, "'").replace(/[¿?¡!.,;:]/g, ' ').replace(/\s+/g, ' ').trim();
}
function bare(s, bank) {
  let n = norm(s).replace(/^l'\s*/, '');
  const sp = n.indexOf(' ');
  if (sp > 0 && bank.articles.includes(n.slice(0, sp))) n = n.slice(sp + 1);
  return n;
}
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 1) return 9;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
// 'ok' | 'typo' (one letter off in a longer answer: accepted, spelling shown) | 'no'
// An answer can hold alternatives ("la factura / la cuenta"): any of them counts.
export function checkTyped(input, answer, bank, strict = false) {
  const a = strict ? norm(input) : bare(input, bank);
  if (!a) return 'no';
  let best = 'no';
  for (const alt of String(answer).split(/\s+\/\s+/)) {
    const b = strict ? norm(alt) : bare(alt, bank);
    if (a === b) return 'ok';
    if (b.length >= 6 && editDistance(a, b) <= 1) best = 'typo';
  }
  return best;
}

// The match report, from the learner's answer log (the learner keeps it; the tutor rebuilds the
// same log from the live feed). Right means right first time or accepted by the tutor.
export function buildReport(log) {
  const by = new Map();
  let ok = 0, ms = 0;
  for (const e of log) {
    let x = by.get(e.key);
    if (!x) by.set(e.key, (x = { a: e.a, line: e.line, n: 0, ok: 0, ms: 0, given: [] }));
    const right = e.r !== 'no' || e.acc;
    x.n++;
    x.ms += e.ms;
    if (right) { x.ok++; ok++; } else if (e.g && !x.given.includes(e.g)) x.given.push(e.g);
    ms += e.ms;
  }
  const items = [...by.values()];
  return {
    n: log.length,
    ok,
    avg: log.length ? ms / log.length / 1000 : 0,
    miss: items.filter((x) => x.ok < x.n).sort((p, q) => q.n - q.ok - (p.n - p.ok)),
    slow: items.filter((x) => x.ok === x.n && x.ms / x.n > SLOW_MS).sort((p, q) => q.ms / q.n - p.ms / p.n),
  };
}

function flatten(bank) {
  const out = {};
  for (const lv of LEVELS) {
    const L = bank.levels[lv] || {}, items = [];
    for (const pos of ['n', 'v', 'a', 'p']) for (const [t, en] of L[pos] || []) items.push({ kind: 'v', pos, lv, t, en, key: t });
    for (const [s, a, o, en, note] of [...(L.c || []), ...(L.x || [])]) items.push({ kind: 'c', lv, s, a, o, en, note, key: s });
    out[lv] = items;
  }
  return out;
}

// The word to type, hinted: any article, the first letter, then one dot per letter.
function typeHint(t) {
  const m = /^(l'|[^\s]+\s)(.+)$/.exec(t);
  const [art, rest] = m && (m[1] === "l'" || ['le ', 'la ', 'les ', 'el ', 'los ', 'las ', 'se '].includes(m[1])) ? [m[1], m[2]] : ['', t];
  return art + rest[0] + rest.slice(1).replace(/[^\s'-]/g, '·');
}

export class Lingo {
  constructor(game) {
    this.g = game;
    this.open = false;
    this.state = 'ask'; // 'ask' | 'right' | 'wrong'
    this.t = 0;
    this.lockT = 0;
    this.q = null;
    this.count = 0;
    this.retry = [];
    this.recent = [];
    this.stats = { n: 0, ok: 0, streak: 0, best: 0 };
    this.missed = new Map();
    this.log = []; // every answer this session: { id, key, p, a, g, r, ms, acc, line }
    this.okAlt = new Map(); // key -> answers the tutor accepted (accepted again without asking)
    this.remote = null; // the other player's { l, v, n, ok, st, role, label }
    this.remoteLesson = null; // { text, lang } sent by a tutor
    this.feed = []; // tutor: the learner's answers, as they arrive
    this.now = ''; // tutor: the question the learner is looking at
    this.tutorT = 0;
    this.sentLesson = null;
    this._build();
    this.sky = new SkyTargets(game);
    this.configure(game.settings || {});
  }

  // Language, level, answer style, role and lesson are each player's own (menu, join screen or
  // pause menu). A lesson from a tutor wins over the learner's own choice.
  configure(s) {
    this.s = s;
    const lang = LANGS[s.lgLang] ? s.lgLang : 'es';
    // Auto: the level moves with your accuracy (see _autoLevel), remembered per language.
    const auto = s.lgLevel === 'auto';
    let level = LEVELS.includes(s.lgLevel) ? s.lgLevel : 'b1';
    if (auto) { try { level = localStorage.getItem('draxxed.lingo.auto.' + lang) || 'b1'; } catch {} if (!LEVELS.includes(level)) level = 'b1'; }
    const typed = s.lgStyle === 'type';
    this.mix = s.lgStyle === 'mix'; // some picked, some typed
    this.shootPick = s.lgPick !== 'keys'; // picked answers: shoot the target in the sky (or keys / taps)
    const role = s.lgRole === 'tutor' ? 'tutor' : 'learn';
    this.voice = s.lgVoice !== false; // say each answer aloud in the language being learned
    const sent = s.lgMix === 'sent'; // sentences only: every question is a gap in a sentence
    let lesson = null;
    if (role === 'learn') {
      if (this.remoteLesson && this.remoteLesson.text.trim()) lesson = this.remoteLesson;
      else if (s.lgMix === 'lesson' && String(s.lgLesson || '').trim()) lesson = { text: s.lgLesson, lang: s.lgLessonLang };
    }
    const lessonSig = lesson ? lesson.lang + '|' + lesson.text : '';
    const sig = [lang, auto || level, typed, sent, role, lessonSig].join('#');
    if (role === 'tutor') this._sendLesson();
    if (sig === this.sig) return;
    this.sig = sig;
    this.role = role;
    this.sent = sent;
    this.lang = lang;
    this.level = level;
    this.auto = auto;
    this.recentRight = [];
    this.typed = typed;
    this.bank = LANGS[lang];
    this.items = flatten(this.bank);
    this.lesson = null;
    if (lesson) {
      const ll = LESSON_LANGS[lesson.lang] ? lesson.lang : lang;
      const { items } = parseLesson(lesson.text);
      if (items.length) this.lesson = { items, lang: ll, name: LESSON_LANGS[ll][0], tag: LESSON_LANGS[ll][1], articles: (LANGS[ll] || { articles: [] }).articles, from: lesson === this.remoteLesson ? this.g.oppName : '' };
    }
    this.storeKey = 'draxxed.lingo.' + (this.lesson ? 'L.' + this.lesson.lang : lang);
    try { this.boxes = JSON.parse(localStorage.getItem(this.storeKey)) || {}; } catch { this.boxes = {}; }
    this.retry.length = 0;
    this.recent.length = 0;
    if (this.role === 'tutor') this.close();
    else if (this.open) this._next();
    this._head();
    this._coach();
    this.sendStats();
  }

  get label() {
    if (this.role === 'tutor') return 'Tutor';
    if (this.lesson) return `${this.lesson.name} lesson`;
    return `${this.bank.name} ${this.level.toUpperCase()}${this.auto ? ' (auto)' : ''}`;
  }

  // Auto level: over the last AUTO_N built-in questions, AUTO_UP right moves you up a level and
  // AUTO_DOWN or fewer moves you down. Both players end up at the edge of what they know, so a
  // fluent player and a beginner reload at about the same rate.
  _autoLevel(right) {
    if (!this.auto || this.lesson) return;
    const w = this.recentRight;
    w.push(right);
    if (w.length > AUTO_N) w.shift();
    if (w.length < AUTO_N) return;
    const ok = w.filter(Boolean).length, i = LEVELS.indexOf(this.level);
    const to = ok >= AUTO_UP && i < LEVELS.length - 1 ? i + 1 : ok <= AUTO_DOWN && i > 0 ? i - 1 : i;
    if (to === i) return;
    this.level = LEVELS[to];
    w.length = 0;
    this.retry.length = 0;
    this.recent.length = 0;
    try { localStorage.setItem('draxxed.lingo.auto.' + this.lang, this.level); } catch {}
    this.g.hud.message('', `${to > i ? 'Level up' : 'Easing off'}: ${this.bank.english} ${this.level.toUpperCase()}`, 2);
    this._head();
  }
  get langName() {
    return this.lesson ? this.lesson.name : this.bank.english;
  }

  // ---- Panels ------------------------------------------------------------------
  _build() {
    const el = (this.el = document.createElement('div'));
    el.id = 'lingo';
    el.innerHTML = '<div class="lg-head"><span class="lg-title"></span><span class="lg-streak"></span></div><div class="lg-q"></div><div class="lg-sub"></div><div class="lg-opts"></div>' +
      '<form class="lg-type"><input type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="64" /><button type="submit">⏎</button></form>' +
      '<div class="lg-fb"></div><div class="lg-foot"><span class="lg-keys"></span><button type="button" class="lg-close">✕ BACK TO THE FIGHT</button></div>';
    document.body.appendChild(el);
    const q = (s) => el.querySelector(s);
    this.ui = { title: q('.lg-title'), streak: q('.lg-streak'), q: q('.lg-q'), sub: q('.lg-sub'), opts: q('.lg-opts'), form: q('.lg-type'), input: q('input'), fb: q('.lg-fb'), keys: q('.lg-keys') };
    // Taps and clicks (touch screens, or a free mouse): the keys 1-4 do the same under pointer lock.
    this.ui.opts.addEventListener('pointerdown', (e) => {
      const b = e.target.closest('[data-i]');
      if (!b) return;
      e.preventDefault();
      this._answer(+b.dataset.i);
    });
    q('.lg-close').addEventListener('pointerdown', (e) => { e.preventDefault(); this.close(); });
    this.ui.form.addEventListener('submit', (e) => { e.preventDefault(); this._answerTyped(this.ui.input.value); });
    this.ui.input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Tab' || e.key === 'Escape') { e.preventDefault(); this.close(); }
      // Enter on a right answer goes straight to the next question (no waiting for the reload).
      else if (e.key === 'Enter' && this.state === 'right') { e.preventDefault(); this.t = 0; }
    });

    // The tutor's coach panel: what the learner is looking at, and their last answers.
    const c = (this.coachEl = document.createElement('div'));
    c.id = 'lg-coach';
    c.innerHTML = '<div class="lgc-head"></div><div class="lgc-now"></div><div class="lgc-feed"></div><div class="lgc-foot"></div>';
    document.body.appendChild(c);
    c.addEventListener('pointerdown', (e) => {
      const b = e.target.closest('[data-acc]');
      if (!b) return;
      e.preventDefault();
      this.accept(+b.dataset.acc);
    });

    // Report buttons on the match card (the card is rebuilt as HTML, so listen on the page).
    this._onCopy = (e) => {
      const b = e.target.closest && e.target.closest('[data-lgcopy]');
      if (!b) return;
      const text = b.dataset.lgcopy === 'lesson' ? this.missText : this.reportText;
      copyText(text).then((ok) => { b.textContent = ok ? '✓ Copied' : 'Copy failed: select the text above'; });
    };
    document.addEventListener('click', this._onCopy);
  }

  _head() {
    if (!this.ui) return;
    this.ui.title.textContent = `// TRANSLATE TO RELOAD · ${this.label.toUpperCase()}`;
    const s = this.stats.streak;
    this.ui.streak.textContent = s > 0 ? `STREAK ${s}${(s + 1) % STREAK_BONUS === 0 ? ' · NEXT +1' : ''}` : '';
    const touch = this.g.input.touch && !this.g.input.mouseMode;
    const typed = this.q ? this.q.typed : this.typed;
    this.ui.keys.textContent = typed ? (touch ? 'Tap the box, type, ⏎' : 'Type · Enter · Tab to close') : this.shootPick ? (touch ? 'Shoot your answer in the sky' : 'Shoot your answer in the sky · R to close') : touch ? 'Tap an answer' : '1–4 answer · R or fire to close';
  }

  // ---- Choosing what to ask --------------------------------------------------
  _pick() {
    this.count++;
    if (this.retry.length && this.retry[0].due <= this.count) return this.retry.shift().item;
    const pool = [];
    let total = 0;
    const L = this.lesson;
    const sentOnly = this.sent && !L;
    const add = (list, w) => {
      for (const it of list || []) {
        if (this.recent.includes(it.key) || (this.typed && it.pos === 'p') || (sentOnly && it.kind !== 'c')) continue;
        const box = this.boxes[it.key];
        total += w * BOX_W[box === undefined ? 2 : box];
        pool.push([it, total]);
      }
    };
    if (L) {
      add(L.items, 1);
      // A short list: let recent items come back rather than run dry.
      if (!pool.length) { this.recent.length = 0; add(L.items, 1); }
    } else {
      add(this.items[this.level], 1);
      add(this.items[LEVELS[LEVELS.indexOf(this.level) - 1]], 0.3); // a little review from the level below
    }
    const r = Math.random() * total;
    return (pool.find((p) => p[1] >= r) || pool[pool.length - 1])[0];
  }

  // Wrong options: other items of the same kind from the same list.
  _others(it, side) {
    if (this.lesson) {
      const want = it.kind === 'c' ? (o) => o.key !== it.key && (o.kind === 'c' ? o.a : o.t) !== it.a : (o) => o.kind === 'v' && o.key !== it.key && o[side] !== it[side];
      const pick = (o) => (it.kind === 'c' ? (o.kind === 'c' ? o.a : o.t) : o[side]);
      return [...new Set(shuffle(this.lesson.items.filter(want)).map(pick))].slice(0, 3);
    }
    if (it.kind === 'c') return it.o;
    return shuffle(this.items[it.lv].filter((o) => o.kind === 'v' && o.pos === it.pos && o.key !== it.key && o.en !== it.en)).slice(0, 3).map((o) => o[side]);
  }

  _next() {
    const it = this._pick();
    this.recent.push(it.key);
    const keep = this.lesson ? Math.min(10, Math.floor(this.lesson.items.length / 2)) : 10;
    while (this.recent.length > keep) this.recent.shift();
    let q;
    if (it.kind === 'c') {
      const o = this._others(it);
      q = { it, gap: true, sub: it.en, answer: it.a, options: shuffle([it.a, ...o]), full: it.s.replace('___', it.a), note: it.note, typed: this.typed || o.length < 3 || (this.mix && Math.random() < MIX_TYPED) };
    } else {
      // Recognition (their word, pick the meaning) or production (the meaning, pick their word).
      let produce = this.typed || Math.random() < 0.5;
      let side = produce ? 't' : 'en';
      let o = this._others(it, side);
      const typed = this.typed || o.length < 3 || (this.mix && it.pos !== 'p' && Math.random() < MIX_TYPED);
      if (typed && !produce) { produce = true; side = 't'; o = this._others(it, side); } // typing is always into the language
      q = {
        it,
        typed,
        prompt: produce ? it.en : it.t,
        sub: produce ? (typed ? `Type it in ${this.langName}: ${typeHint(it.t.split(/\s+\/\s+/)[0])}` : `Say it in ${this.langName}`) : 'What does it mean?',
        answer: it[side],
        options: typed ? [] : shuffle([it[side], ...o]),
        full: `${it.t} = ${it.en}`,
      };
    }
    this.q = q;
    this.state = 'ask';
    this.askedAt = performance.now();
    const u = this.ui;
    if (q.gap) {
      const [a, b] = q.it.s.split('___');
      u.q.innerHTML = `${esc(a)}<u>&nbsp;?&nbsp;</u>${esc(b || '')}`;
    } else u.q.textContent = q.prompt;
    u.q.classList.toggle('long', (q.gap ? q.it.s : q.prompt).length > 30);
    u.sub.textContent = q.gap && q.typed ? `${q.sub ? q.sub + ' · ' : ''}type the missing word` : q.sub;
    u.fb.textContent = '';
    u.fb.className = 'lg-fb';
    this.el.classList.remove('right', 'wrong');
    this.el.classList.toggle('typed', q.typed);
    const shoot = !q.typed && this.shootPick;
    this.el.classList.toggle('shoot', shoot);
    if (shoot) this.sky.show(q.options);
    else this.sky.hide();
    const inp = this.g.input;
    if (q.typed) {
      inp.capture = true;
      inp.keys.clear();
      inp.move.x = inp.move.y = 0;
      u.input.value = '';
      u.input.readOnly = false;
      // On a touch screen the keyboard only opens from a tap on the box itself.
      if (!(inp.touch && !inp.mouseMode)) u.input.focus();
    } else {
      inp.capture = false;
      u.input.blur();
      u.opts.innerHTML = q.options.map((o, i) => `<button type="button" data-i="${i}"><kbd>${i + 1}</kbd><span>${esc(o)}</span></button>`).join('');
    }
    this._head();
    // The tutor sees the question as the learner does.
    this._send({ t: 'lgq', p: q.gap ? q.it.s : q.prompt, s: q.sub || '', a: q.answer });
  }

  // The answer, spoken by the device's own voice for the language (right or wrong: you hear
  // how it should sound). Quality depends on the voices the browser has installed.
  _say(text) {
    if (!this.voice) return;
    try {
      const ss = window.speechSynthesis;
      if (!ss) return;
      const tag = this.lesson ? this.lesson.tag : { fr: 'fr-FR', es: 'es-ES' }[this.lang];
      const pre = tag.slice(0, 2).toLowerCase();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = tag;
      const vs = ss.getVoices().filter((v) => v.lang && v.lang.toLowerCase().startsWith(pre));
      const v = vs.find((x) => x.lang.replace('_', '-') === tag) || vs[0];
      if (v) u.voice = v;
      u.rate = 0.92;
      ss.cancel();
      ss.speak(u);
    } catch {}
  }

  // ---- Answers -----------------------------------------------------------------
  _answer(i) {
    if (!this.open || this.state !== 'ask' || !this.q || this.q.typed || i >= this.q.options.length) return;
    const right = this.q.options[i] === this.q.answer;
    if (this.el.classList.contains('shoot')) this.sky.mark(i, this.q.options.indexOf(this.q.answer));
    this.ui.opts.querySelectorAll('[data-i]').forEach((b, k) => {
      if (this.q.options[k] === this.q.answer) b.classList.add('good');
      else if (k === i) b.classList.add('bad');
    });
    this._result(right, false, this.q.options[i]);
  }

  _answerTyped(text) {
    if (!this.open || this.state !== 'ask' || !this.q || !text.trim()) return;
    const bank = this.lesson || this.bank;
    let r = checkTyped(text, this.q.answer, bank, this.q.gap);
    if (r === 'no' && (this.okAlt.get(this.q.it.key) || []).includes(norm(text))) r = 'ok';
    this.ui.input.readOnly = true; // read-only, not disabled: Tab and Escape still close the panel
    this._result(r !== 'no', r === 'typo', text.trim().slice(0, 64));
  }

  _result(right, typo, given) {
    const g = this.g, q = this.q, st = this.stats, key = q.it.key;
    st.n++;
    this._say((q.gap ? q.full : q.it.t).split(/\s+\/\s+/)[0]);
    const box = this.boxes[key] === undefined ? 2 : this.boxes[key];
    const entry = { id: st.n, key, p: q.gap ? q.it.s : q.prompt, a: q.gap ? q.full : q.answer, g: given, r: right ? (typo ? 'typo' : 'ok') : 'no', ms: Math.round(performance.now() - this.askedAt), acc: false, line: this.lesson ? lessonLine(q.it) : q.full, box, typed: q.typed };
    this.log.push(entry);
    if (right) {
      st.ok++;
      st.streak++;
      st.best = Math.max(st.best, st.streak);
      this.boxes[key] = Math.min(5, box + 1);
      const bonus = st.streak % STREAK_BONUS === 0 ? 1 : 0;
      const mult = (q.typed ? 2 : 1) + bonus;
      g.player.lingoLoad(mult);
      g.audio.beep(null, true);
      g.audio.bolt(0.02);
      this.state = 'right';
      this.t = RIGHT_T;
      this.ui.fb.textContent = `${typo ? 'Close enough — ' : ''}${q.full}  ·  +${mult} ${bonus ? 'STREAK BONUS' : mult > 1 ? 'ROUNDS' : 'ROUND'}`;
      this.ui.fb.className = 'lg-fb good';
      this.el.classList.add('right');
    } else {
      st.streak = 0;
      this.boxes[key] = 0;
      this.missed.set(key, q.full);
      // Back again in a few questions, until it sticks.
      this.retry.push({ item: q.it, due: this.count + 3 + ((Math.random() * 3) | 0) });
      g.audio.beep(null, false);
      this.state = 'wrong';
      this.t = this.lockT = WRONG_T;
      this.ui.fb.textContent = q.full + (q.note ? `  ·  ${q.note}` : '') + (this.remote && this.remote.role === 'tutor' && q.typed ? `  ·  ${this.g.oppName} can accept it` : '');
      this.ui.fb.className = 'lg-fb bad';
      this.el.classList.add('wrong');
    }
    this._saveBoxes();
    this._autoLevel(right);
    this._head();
    this.sendStats();
    const { box: _b, typed: _t, ...wire } = entry;
    this._send({ t: 'lga', ...wire });
  }

  _saveBoxes() {
    try { localStorage.setItem(this.storeKey, JSON.stringify(this.boxes)); } catch {}
  }

  // The tutor accepted answer `id`: it counts as right after all, and the same answer is accepted
  // for that item from now on.
  _accepted(id) {
    const e = this.log.find((x) => x.id === id);
    if (!e || e.r !== 'no' || e.acc) return;
    e.acc = true;
    this.stats.ok++;
    this.boxes[e.key] = Math.min(5, e.box + 1);
    this._saveBoxes();
    this.missed.delete(e.key);
    this.retry = this.retry.filter((r) => r.item.key !== e.key);
    if (e.g) this.okAlt.set(e.key, [...(this.okAlt.get(e.key) || []), norm(e.g)]);
    const mult = e.typed ? 2 : 1;
    this.g.player.lingoLoad(mult);
    this.g.audio.beep(null, true);
    this.lockT = 0;
    if (this.open && this.state === 'wrong' && this.q && this.q.it.key === e.key) {
      this.state = 'right';
      this.t = RIGHT_T * 2;
      this.ui.fb.textContent = `✓ ${this.g.oppName} accepted "${e.g}"  ·  +${mult}`;
      this.ui.fb.className = 'lg-fb good';
      this.el.classList.remove('wrong');
      this.el.classList.add('right');
    } else this.g.hud.message('', `✓ ${this.g.oppName} accepted "${e.g}" · +${mult}`, 2);
    this.sendStats();
  }

  // ---- Open / close ----------------------------------------------------------
  canOpen() {
    const g = this.g, P = g.player;
    return this.role !== 'tutor' && P.alive && !g.replay.active && ['insert', 'live', 'wait'].includes(g.phase) && !g.loadoutPanel.open && !g.tools.drone && !(g.tools.feed > 0);
  }

  show() {
    if (this.open) return;
    this.open = true;
    this.el.classList.add('on');
    this.g.input.resetScope();
    // Shooting the answers: out comes the pistol (back to the rifle on close).
    const P = this.g.player;
    this.prevSlot = null;
    if (this.shootPick && P.slot !== 1) { this.prevSlot = P.slot; P.switchTo(1); }
    if (this.lockT > 0 && this.q) { this.state = 'wrong'; this.t = this.lockT; } // still locked out from the last miss
    else this._next();
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.el.classList.remove('on');
    this.sky.hide();
    const P = this.g.player;
    if (this.prevSlot !== null && this.prevSlot !== undefined && P.alive) P.switchTo(this.prevSlot);
    this.prevSlot = null;
    this.g.input.capture = false;
    this.ui.input.blur();
    this._send({ t: 'lgq', p: '' });
  }

  // What the HUD says when the gun is empty.
  emptyHint() {
    const k = this.g.input.touch ? 'RELOAD' : 'R';
    if (this.role === 'tutor') return `Empty — next round in ${Math.ceil(TUTOR_T - this.tutorT)} s`;
    return `Empty — <b>${k}</b> translate to load a round`;
  }

  // Once a frame, before the player reads the input: the panel owns the reload key, 1-4 and fire.
  frame(dt, a) {
    const g = this.g, P = g.player;
    this.lockT = Math.max(0, this.lockT - dt);
    if (this.role === 'tutor') return this._tutorFrame(dt, a);
    if (this.open && !this.canOpen()) this.close();
    if (!this.open) {
      if (a.reload && this.canOpen()) {
        if (P.lingoFull()) g.hud.message('', 'Magazine full', 1);
        else this.show();
      }
      a.reload = false;
      return;
    }
    this.sky.frame(dt);
    const shooting = this.el.classList.contains('shoot');
    if (a.reload || (a.fire && !shooting)) { this.close(); a.reload = a.fire = false; return; }
    if (shooting && a.fire && P.switchT <= 0) {
      // A pistol shot at the plates: sound and flash, no ammo, no bullet.
      g.audio.shotLocal(false, true);
      P.recoil = (P.recoil || 0) + 0.012;
      if (this.state === 'ask') { const i = this.sky.shoot(); if (i >= 0) this._answer(i); }
    } else if (this.state === 'ask' && !this.q.typed && !shooting) {
      for (let i = 0; i < 4; i++) if (g.input.pressed('Digit' + (i + 1)) || g.input.pressed('Numpad' + (i + 1))) { this._answer(i); break; }
    } else if (this.state === 'right' && !this.q.typed && !shooting && [1, 2, 3, 4].some((i) => g.input.pressed('Digit' + i))) this.t = 0; // keep answering: skip the wait
    if (this.state !== 'ask') {
      this.t -= dt;
      if (this.t <= 0) {
        if (this.state === 'right' && P.lingoFull()) { this.close(); g.hud.message('', 'Magazine full', 1); }
        else this._next();
      }
    }
    // Head down in the phrasebook: no shooting, no scope, no weapon swaps.
    a.reload = a.fire = a.fireHeld = a.scope = a.slot1 = a.slot2 = a.swap = a.zoomIn = a.zoomOut = false;
    if (this.q && this.q.typed) a.mx = a.my = 0;
  }

  // The tutor: a round every TUTOR_T seconds of live play, Y accepts the learner's last miss.
  _tutorFrame(dt, a) {
    const g = this.g, P = g.player;
    if (g.phase === 'live' && P.alive && !P.lingoFull()) {
      this.tutorT += dt;
      if (this.tutorT >= TUTOR_T) { this.tutorT = 0; P.lingoLoad(1); }
    }
    if (a.reload) g.hud.message('', P.lingoFull() ? 'Magazine full' : `Tutor: a round every ${TUTOR_T} s · next in ${Math.ceil(TUTOR_T - this.tutorT)} s`, 1.2);
    a.reload = false;
    if (g.input.pressed('KeyY')) {
      const e = [...this.feed].reverse().find((x) => x.r === 'no' && !x.acc);
      if (e) this.accept(e.id);
      else g.hud.message('', 'Nothing to accept', 0.8);
    }
  }

  // Tutor: accept one of the learner's answers.
  accept(id) {
    const e = this.feed.find((x) => x.id === id);
    if (!e || e.r !== 'no' || e.acc) return;
    e.acc = true;
    this._send({ t: 'lgy', id });
    this.g.hud.message('', `Accepted "${e.g}"`, 1.2);
    this._coach();
  }

  // ---- Network ---------------------------------------------------------------
  _send(m) {
    const n = this.g.net;
    if (n && n.open && !n.isBot) n.send(m);
  }

  _sendLesson() {
    if (this.role !== 'tutor' && this.s.lgRole !== 'tutor') return;
    const text = String(this.s.lgLesson || '').slice(0, LESSON_MAX), lang = this.s.lgLessonLang || 'es';
    const sig = lang + '|' + text;
    const n = this.g.net;
    if (sig === this.sentLesson || !(n && n.open && !n.isBot)) return;
    this.sentLesson = sig;
    n.send({ t: 'lgl', text, lang });
  }

  // The other player is connected (their hello arrived): tell them who we are, and the lesson.
  onPeer() {
    this.sentLesson = null;
    this.sendStats();
    this._sendLesson();
  }

  sendStats() {
    const lb = this.role === 'tutor' ? 'Tutor' : this.label;
    this._send({ t: 'lg', l: this.lang, v: this.level, n: this.stats.n, ok: this.stats.ok, st: this.stats.best, role: this.role, lb });
  }

  onRemote(m) {
    if (!(LANGS[m.l] && LEVELS.includes(m.v))) return;
    const was = this.remote && this.remote.role;
    this.remote = { l: m.l, v: m.v, n: m.n | 0, ok: m.ok | 0, st: m.st | 0, role: m.role === 'tutor' ? 'tutor' : 'learn', label: String(m.lb || '').slice(0, 40) };
    if (this.remote.role === 'tutor' && was !== 'tutor' && this.role !== 'tutor') this.g.hud.message('', `${this.g.oppName} is your tutor: they see your answers and can accept a close one`, 3);
    this._coach();
  }

  onMsg(m) {
    if (m.t === 'lgl') {
      const text = String(m.text || '').slice(0, LESSON_MAX);
      this.remoteLesson = text.trim() ? { text, lang: String(m.lang || 'es') } : null;
      this.sig = null;
      this.configure(this.s);
      if (this.lesson && this.role !== 'tutor') this.g.hud.message('', `${this.g.oppName}'s lesson: ${this.lesson.items.length} items in ${this.lesson.name}`, 3);
    } else if (m.t === 'lgy') this._accepted(m.id | 0);
    else if (m.t === 'lga') {
      const e = { id: m.id | 0, key: String(m.key || ''), p: String(m.p || ''), a: String(m.a || ''), g: String(m.g || '').slice(0, 64), r: ['ok', 'typo', 'no'].includes(m.r) ? m.r : 'no', ms: +m.ms || 0, acc: !!m.acc, line: String(m.line || '') };
      this.feed.push(e);
      if (this.feed.length > 400) this.feed.shift();
      if (this.role === 'tutor') this._coach();
    } else if (m.t === 'lgq' && this.role === 'tutor') {
      this.now = m.p ? { p: String(m.p), s: String(m.s || ''), a: String(m.a || '') } : '';
      this._coach();
    }
  }

  // ---- The coach panel (tutor only) -------------------------------------------
  _coach() {
    const c = this.coachEl;
    if (!c) return;
    const on = this.role === 'tutor';
    c.classList.toggle('on', on);
    if (!on) return;
    const r = this.remote, name = esc(this.g.oppName || 'Learner');
    const sc = r ? ` · ${r.ok}/${r.n}` : '';
    c.querySelector('.lgc-head').innerHTML = `// COACH · ${name}${r && r.role === 'learn' ? ' · ' + esc(r.label) : ''}${sc}`;
    const now = this.now;
    c.querySelector('.lgc-now').innerHTML = now ? `<b>NOW</b> ${esc(now.p)}<em>${esc(now.s)}</em><i>→ ${esc(now.a)}</i>` : `<b>NOW</b> <em>${r ? 'not answering' : 'waiting for your learner'}</em>`;
    const touch = this.g.input.touch && !this.g.input.mouseMode;
    const last = [...this.feed].reverse().find((x) => x.r === 'no' && !x.acc);
    c.querySelector('.lgc-feed').innerHTML = this.feed.slice(-FEED_N).reverse().map((e) => {
      const ok = e.r !== 'no' || e.acc;
      const mark = e.acc ? '✓' : e.r === 'ok' ? '✓' : e.r === 'typo' ? '≈' : '✗';
      const btn = !ok ? `<button type="button" data-acc="${e.id}">✓${e === last && !touch ? ' Y' : ''}</button>` : '';
      return `<div class="lgc-row ${ok ? 'ok' : 'no'}"><span class="m">${mark}</span><span class="t">${esc(e.g || '—')}${ok && e.r === 'ok' ? '' : ` <i>→ ${esc(e.a)}</i>`}</span><span class="s">${(e.ms / 1000).toFixed(1)}s</span>${btn}</div>`;
    }).join('');
    const n = this.s ? parseLesson(this.s.lgLesson).items.length : 0;
    c.querySelector('.lgc-foot').textContent = (n ? `Lesson: ${n} items` : 'No lesson set: they get their own level') + (touch ? '' : ' · Y accepts the last miss');
  }

  // ---- Round and match -------------------------------------------------------
  onRound() {
    this.close();
    this.lockT = 0;
    this.tutorT = 0;
    this.sendStats();
  }

  _line(name, label, s) {
    if (label === 'Tutor') return `${esc(name)} · Tutor`;
    return `${esc(name)} · ${esc(label)} · ${s.ok}/${s.n} correct${s.best ? ` · best streak ${s.best}` : ''}`;
  }

  // One line per player for the round card.
  roundHtml() {
    const g = this.g, r = this.remote;
    return `<p class="lg-line">${this._line(g.name, this.label, this.stats)}</p>` + (r ? `<p class="lg-line">${this._line(g.oppName, r.role === 'tutor' ? 'Tutor' : r.label || LANGS[r.l].name, { ok: r.ok, n: r.n, best: r.st })}</p>` : '');
  }

  // The match card: both players' tallies, then the reports. Two learners each see both reports
  // (the other player's is rebuilt from their live feed); a tutor sees the learner's. Copy buttons
  // give the reports as text, and your misses (a tutor: the learner's) in lesson format for the next
  // session; those misses are also kept for "Last misses".
  debriefHtml() {
    const tutor = this.role === 'tutor';
    const date = new Date().toISOString().slice(0, 10);
    const parts = [];
    if (!tutor && this.log.length) parts.push(this._report(this.log, this.g.name, this.label, 'YOUR', date));
    if (this.feed.length && (!this.remote || this.remote.role !== 'tutor')) parts.push(this._report(this.feed, this.g.oppName, (this.remote && this.remote.label) || '', esc(this.g.oppName).toUpperCase() + "'S", date));
    if (!parts.length) return this.roundHtml();
    const mine = parts[0];
    this.missText = mine.missLines.join('\n');
    if (this.missText) try { localStorage.setItem('draxxed.lingo.misses', this.missText); } catch {}
    this.reportText = parts.map((p) => p.text).join('\n');
    return (
      this.roundHtml() +
      parts.map((p) => p.html).join('') +
      `<div class="lg-copy"><button type="button" class="ghost" data-lgcopy="report">Copy report${parts.length > 1 ? 's' : ''}</button>` +
      (mine.missLines.length ? `<button type="button" class="ghost" data-lgcopy="lesson">Copy ${tutor || parts.length === 1 ? '' : 'my '}misses as a lesson</button>` : '') +
      `</div>`
    );
  }

  _report(log, who, label, title, date) {
    const R = buildReport(log);
    const pct = Math.round((R.ok / R.n) * 100);
    const missLines = R.miss.map((x) => x.line).filter(Boolean);
    const text =
      `Lingo Duel · ${who} · ${label} · ${date}\n` +
      `${R.ok}/${R.n} right (${pct}%) · ${R.avg.toFixed(1)} s per answer\n` +
      (R.miss.length ? `\nTo review:\n` + R.miss.map((x) => `- ${x.a}${x.given.length ? ` (answered: ${x.given.join(', ')})` : ''}`).join('\n') + '\n' : '\nNo misses.\n') +
      (R.slow.length ? `\nRight but slow:\n` + R.slow.map((x) => `- ${x.a} (${(x.ms / x.n / 1000).toFixed(1)} s)`).join('\n') + '\n' : '');
    const row = (x, extra) => `<span>${esc(x.a)}${extra}</span>`;
    const html =
      `<div class="lg-review"><b>// ${title} REPORT · ${esc(label).toUpperCase()} · ${R.ok}/${R.n} · ${pct}% · ${R.avg.toFixed(1)} S PER ANSWER</b>` +
      (R.miss.length ? `<b>REVIEW</b>` + R.miss.slice(0, 10).map((x) => row(x, x.given.length ? ` <i>· answered ${esc(x.given.join(', '))}</i>` : '')).join('') : '<span>No misses.</span>') +
      (R.slow.length ? `<b>RIGHT BUT SLOW</b>` + R.slow.slice(0, 5).map((x) => row(x, ` <i>· ${(x.ms / x.n / 1000).toFixed(1)} s</i>`)).join('') : '') +
      `</div>`;
    return { text, html, missLines };
  }
}

// Clipboard, with the old select-and-copy fallback for http:// pages.
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text).then(() => true, () => false);
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return Promise.resolve(ok);
  } catch { return Promise.resolve(false); }
}
