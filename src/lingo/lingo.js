// Lingo Duel: the valley duel, except that ammunition is earned. Each round starts with one
// round chambered; the reload key opens a prompt in the language you are learning, and every
// correct answer loads a round. Each player picks their own language and level, so a strong
// French learner and an intermediate Spanish learner are both working at their own edge.
//
// What is asked: vocabulary and phrases both ways (pick the meaning / pick the word) and
// fill-the-gap grammar. Missed items come back a few questions later and are weighted up in
// later matches (a small Leitner box per item, kept in localStorage).
import FR from './bank-fr.js';
import ES from './bank-es.js';

export const LANGS = { fr: FR, es: ES };
export const LEVELS = ['a2', 'b1', 'b2', 'c1'];
export const LEVEL_NAMES = { a2: 'A2 · basics', b1: 'B1 · intermediate', b2: 'B2 · upper intermediate', c1: 'C1 · advanced' };

const RIGHT_T = 0.55; // seconds the confirmation stays up (the time it takes to load the round)
const WRONG_T = 2.6; // lockout after a miss, with the answer on screen
const STREAK_BONUS = 3; // every third correct answer in a row loads an extra round
const BOX_W = [4, 3, 2, 1.2, 0.7, 0.35]; // how often an item comes up, by Leitner box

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
export function checkTyped(input, answer, bank, strict = false) {
  const a = strict ? norm(input) : bare(input, bank), b = strict ? norm(answer) : bare(answer, bank);
  if (!a) return 'no';
  if (a === b) return 'ok';
  return b.length >= 6 && editDistance(a, b) <= 1 ? 'typo' : 'no';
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
    this.remote = null; // the other player's { l, v, n, ok, st }
    this._build();
    this.configure(game.settings || {});
  }

  // Language, level and answer style are each player's own (menu, join screen or pause menu).
  configure(s) {
    const lang = LANGS[s.lgLang] ? s.lgLang : 'es';
    const level = LEVELS.includes(s.lgLevel) ? s.lgLevel : 'b1';
    const typed = s.lgStyle === 'type';
    this.voice = s.lgVoice !== false; // say each answer aloud in the language being learned
    const sent = s.lgMix === 'sent'; // sentences only: every question is a gap in a sentence
    if (lang === this.lang && level === this.level && typed === this.typed && sent === this.sent) return;
    this.sent = sent;
    this.lang = lang;
    this.level = level;
    this.typed = typed;
    this.bank = LANGS[lang];
    this.items = flatten(this.bank);
    try { this.boxes = JSON.parse(localStorage.getItem('draxxed.lingo.' + lang)) || {}; } catch { this.boxes = {}; }
    this.retry.length = 0;
    this.recent.length = 0;
    if (this.open) this._next();
    this._head();
    this.sendStats();
  }

  get label() {
    return `${this.bank.name} ${this.level.toUpperCase()}`;
  }

  // ---- Panel -----------------------------------------------------------------
  _build() {
    const el = (this.el = document.createElement('div'));
    el.id = 'lingo';
    el.innerHTML = '<div class="lg-head"><span class="lg-title"></span><span class="lg-streak"></span></div><div class="lg-q"></div><div class="lg-sub"></div><div class="lg-opts"></div>' +
      '<form class="lg-type"><input type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="48" /><button type="submit">⏎</button></form>' +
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
    });
  }

  _head() {
    if (!this.ui) return;
    this.ui.title.textContent = `// TRANSLATE TO RELOAD · ${this.label.toUpperCase()}`;
    const s = this.stats.streak;
    this.ui.streak.textContent = s > 0 ? `STREAK ${s}${(s + 1) % STREAK_BONUS === 0 ? ' · NEXT +1' : ''}` : '';
    const touch = this.g.input.touch && !this.g.input.mouseMode;
    this.ui.keys.textContent = this.typed ? (touch ? 'Tap the box, type, ⏎' : 'Type · Enter · Tab to close') : touch ? 'Tap an answer' : '1–4 answer · R or fire to close';
  }

  // ---- Choosing what to ask --------------------------------------------------
  _pick() {
    this.count++;
    if (this.retry.length && this.retry[0].due <= this.count) return this.retry.shift().item;
    const below = LEVELS[LEVELS.indexOf(this.level) - 1];
    const pool = [];
    let total = 0;
    const add = (list, w) => {
      for (const it of list || []) {
        if (this.recent.includes(it.key) || (this.typed && it.pos === 'p') || (this.sent && it.kind !== 'c')) continue;
        const box = this.boxes[it.key];
        total += w * BOX_W[box === undefined ? 2 : box];
        pool.push([it, total]);
      }
    };
    add(this.items[this.level], 1);
    add(this.items[below], 0.3); // a little review from the level below
    const r = Math.random() * total;
    return (pool.find((p) => p[1] >= r) || pool[pool.length - 1])[0];
  }

  _next() {
    const it = this._pick();
    this.recent.push(it.key);
    if (this.recent.length > 10) this.recent.shift();
    const bank = this.bank;
    let q;
    if (it.kind === 'c') {
      q = { it, gap: true, sub: it.en, answer: it.a, options: shuffle([it.a, ...it.o]), full: it.s.replace('___', it.a), note: it.note };
    } else {
      // Recognition (their word, pick the meaning) or production (the meaning, pick their word).
      const produce = this.typed || Math.random() < 0.5;
      const side = produce ? 't' : 'en';
      const others = shuffle(this.items[it.lv].filter((o) => o.kind === 'v' && o.pos === it.pos && o.key !== it.key && o.en !== it.en)).slice(0, 3);
      q = {
        it,
        prompt: produce ? it.en : it.t,
        sub: produce ? (this.typed ? `Type it in ${bank.english}: ${typeHint(it.t)}` : `Say it in ${bank.english}`) : 'What does it mean?',
        answer: it[side],
        options: shuffle([it[side], ...others.map((o) => o[side])]),
        full: `${it.t} = ${it.en}`,
      };
    }
    this.q = q;
    this.state = 'ask';
    const u = this.ui;
    if (q.gap) {
      const [a, b] = q.it.s.split('___');
      u.q.innerHTML = `${esc(a)}<u>&nbsp;?&nbsp;</u>${esc(b || '')}`;
    } else u.q.textContent = q.prompt;
    u.q.classList.toggle('long', (q.gap ? q.it.s : q.prompt).length > 30);
    u.sub.textContent = q.gap && this.typed ? `${q.sub} · type the missing word` : q.sub;
    u.fb.textContent = '';
    u.fb.className = 'lg-fb';
    this.el.classList.remove('right', 'wrong');
    this.el.classList.toggle('typed', this.typed);
    if (this.typed) {
      u.input.value = '';
      u.input.disabled = false;
      // On a touch screen the keyboard only opens from a tap on the box itself.
      if (!(this.g.input.touch && !this.g.input.mouseMode)) u.input.focus();
    } else u.opts.innerHTML = q.options.map((o, i) => `<button type="button" data-i="${i}"><kbd>${i + 1}</kbd><span>${esc(o)}</span></button>`).join('');
    this._head();
  }

  // The answer, spoken by the device's own French or Spanish voice (right or wrong: you hear
  // how it should sound). Quality depends on the voices the browser has installed.
  _say(text) {
    if (!this.voice) return;
    try {
      const ss = window.speechSynthesis;
      if (!ss) return;
      const tag = { fr: 'fr-FR', es: 'es-ES' }[this.lang];
      const u = new SpeechSynthesisUtterance(text);
      u.lang = tag;
      const vs = ss.getVoices().filter((v) => v.lang && v.lang.toLowerCase().startsWith(this.lang));
      const v = vs.find((x) => x.lang.replace('_', '-') === tag) || vs[0];
      if (v) u.voice = v;
      u.rate = 0.92;
      ss.cancel();
      ss.speak(u);
    } catch {}
  }

  // ---- Answers -----------------------------------------------------------------
  _answer(i) {
    if (!this.open || this.state !== 'ask' || !this.q || i >= this.q.options.length) return;
    const right = this.q.options[i] === this.q.answer;
    this.ui.opts.querySelectorAll('[data-i]').forEach((b, k) => {
      if (this.q.options[k] === this.q.answer) b.classList.add('good');
      else if (k === i) b.classList.add('bad');
    });
    this._result(right, false);
  }

  _answerTyped(text) {
    if (!this.open || this.state !== 'ask' || !this.q || !text.trim()) return;
    const r = checkTyped(text, this.q.answer, this.bank, this.q.gap);
    this.ui.input.disabled = true;
    this._result(r !== 'no', r === 'typo');
  }

  _result(right, typo) {
    const g = this.g, q = this.q, st = this.stats, key = q.it.key;
    st.n++;
    this._say(q.gap ? q.full : q.it.t);
    const box = this.boxes[key] === undefined ? 2 : this.boxes[key];
    if (right) {
      st.ok++;
      st.streak++;
      st.best = Math.max(st.best, st.streak);
      this.boxes[key] = Math.min(5, box + 1);
      const bonus = st.streak % STREAK_BONUS === 0 ? 1 : 0;
      const mult = (this.typed ? 2 : 1) + bonus;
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
      this.ui.fb.textContent = q.full + (q.note ? `  ·  ${q.note}` : '');
      this.ui.fb.className = 'lg-fb bad';
      this.el.classList.add('wrong');
    }
    try { localStorage.setItem('draxxed.lingo.' + this.lang, JSON.stringify(this.boxes)); } catch {}
    this._head();
    this.sendStats();
  }

  // ---- Open / close ----------------------------------------------------------
  canOpen() {
    const g = this.g, P = g.player;
    return P.alive && !g.replay.active && ['insert', 'live', 'wait'].includes(g.phase) && !g.loadoutPanel.open && !g.tools.drone && !(g.tools.feed > 0);
  }

  show() {
    if (this.open) return;
    const g = this.g;
    this.open = true;
    this.el.classList.add('on');
    g.input.resetScope();
    if (this.typed) { g.input.capture = true; g.input.keys.clear(); g.input.move.x = g.input.move.y = 0; }
    if (this.lockT > 0 && this.q) { this.state = 'wrong'; this.t = this.lockT; } // still locked out from the last miss
    else this._next();
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.el.classList.remove('on');
    this.g.input.capture = false;
    this.ui.input.blur();
  }

  // Once a frame, before the player reads the input: the panel owns the reload key, 1-4 and fire.
  frame(dt, a) {
    const g = this.g, P = g.player;
    this.lockT = Math.max(0, this.lockT - dt);
    if (this.open && !this.canOpen()) this.close();
    if (!this.open) {
      if (a.reload && this.canOpen()) {
        if (P.lingoFull()) g.hud.message('', 'Magazine full', 1);
        else this.show();
      }
      a.reload = false;
      return;
    }
    if (a.reload || a.fire) { this.close(); a.reload = a.fire = false; return; }
    if (this.state === 'ask' && !this.typed) {
      for (let i = 0; i < 4; i++) if (g.input.pressed('Digit' + (i + 1)) || g.input.pressed('Numpad' + (i + 1))) { this._answer(i); break; }
    } else if (this.state !== 'ask') {
      this.t -= dt;
      if (this.t <= 0) {
        if (this.state === 'right' && P.lingoFull()) { this.close(); g.hud.message('', 'Magazine full', 1); }
        else this._next();
      }
    }
    // Head down in the phrasebook: no shooting, no scope, no weapon swaps.
    a.reload = a.fire = a.fireHeld = a.scope = a.slot1 = a.slot2 = a.swap = a.zoomIn = a.zoomOut = false;
    if (this.typed) a.mx = a.my = 0;
  }

  // ---- Round and match -------------------------------------------------------
  onRound() {
    this.close();
    this.lockT = 0;
    this.sendStats();
  }

  sendStats() {
    const n = this.g.net;
    if (n && n.open && !n.isBot) n.send({ t: 'lg', l: this.lang, v: this.level, n: this.stats.n, ok: this.stats.ok, st: this.stats.best });
  }

  onRemote(m) {
    if (LANGS[m.l] && LEVELS.includes(m.v)) this.remote = { l: m.l, v: m.v, n: m.n | 0, ok: m.ok | 0, st: m.st | 0 };
  }

  _line(name, lang, level, s) {
    return `${esc(name)} · ${LANGS[lang].name} ${level.toUpperCase()} · ${s.ok}/${s.n} correct${s.best ? ` · best streak ${s.best}` : ''}`;
  }

  // One line per player for the round card.
  roundHtml() {
    const g = this.g, r = this.remote;
    return `<p class="lg-line">${this._line(g.name, this.lang, this.level, this.stats)}</p>` + (r ? `<p class="lg-line">${this._line(g.oppName, r.l, r.v, { ok: r.ok, n: r.n, best: r.st })}</p>` : '');
  }

  // The match card: both players' tallies, and what to look over before the rematch.
  debriefHtml() {
    const miss = [...this.missed.values()].slice(-10);
    return this.roundHtml() + (miss.length ? `<div class="lg-review"><b>// REVIEW BEFORE THE REMATCH</b>${miss.map((m) => `<span>${esc(m)}</span>`).join('')}</div>` : '');
  }
}
