// What VRMode needs to know about each game: the player, the gun, which view is up, the
// controller layout, the command menu and the wrist display.
import { CMDS, SHOOTER_REQ } from '../cell/phone.js';

const txt = (el) => (el && el.textContent ? el.textContent.replace(/\s+/g, ' ').trim() : '');
const shown = (el) => !!el && el.offsetParent !== null && getComputedStyle(el).opacity !== '0' && getComputedStyle(el).visibility !== 'hidden';

// Eye height without the walk bob (a bobbing head in VR makes people sick).
function eyeOf(P, out) {
  return out.set(P.pos.x, P.pos.y + P.eye, P.pos.z);
}

// ---------------------------------------------------------------------------------------------
// The duel, Vs AI, Sandbox and the practice range (game.js)
// ---------------------------------------------------------------------------------------------
export function duelAdapter(g) {
  const practice = g.mode === 'practice';
  return {
    fbScale: 1,
    player: () => g.player,
    eye: (out) => eyeOf(g.player, out),
    viewmodel: () => g.viewmodel,
    mode() {
      const P = g.player;
      if (g.replay.active || g.tools.feed > 0 || g.tools.drone || g.reckoning?.active) return 'remote';
      if (P.def && P.def.scope && P.scopeT > 0.3) return 'scope';
      return null;
    },
    gunVisible: () => g.player.alive && !g.replay.active,
    lensNV: () => false,
    nv: () => false,
    reticleColor: () => '#0b0b0b',
    controls: {
      a: 'KeyR', // reload
      b: 'swap', // rifle / pistol
      rStick: 'KeyZ', // prone
      rUp: 'Space', rDown: 'KeyC', // jump / crouch
      x: 'KeyX', // bipod
      y: 'KeyF', // rangefinder
      lStick: 'KeyN', // practice: new wind
      lTrigger: (P) => (P && P.scoped ? 'ShiftLeft' : null), // hold breath, only on the glass
    },
    menu() {
      const items = [
        { label: 'Zero +50 m', code: 'KeyE' },
        { label: 'Zero −50 m', code: 'KeyQ' },
        { label: 'Bipod', code: 'KeyX' },
      ];
      if (practice) items.push({ label: 'New wind', code: 'KeyN' });
      else items.push({ label: 'Scout (drone / dart)', code: 'KeyT' }, { label: 'Tactical (smoke / decoy)', code: 'KeyG' }, { label: 'Supply drone', code: 'KeyV' }, { label: 'Predator feed', code: 'KeyU' });
      return items;
    },
    hud() {
      const P = g.player, H = g.hud.el;
      const lines = [];
      const w = P.w;
      if (w) lines.push([`${P.def.short || P.def.name}  ${w.chamber + w.mag} / ${w.reserve}`, '#ffffff', 34, 700]);
      if (P.def && P.def.scope) lines.push([`ZERO ${Math.round(P.zero)} m · ${P.zoom ? P.zoom + '×' : ''}${P.range ? ` · RANGE ${Math.round(P.range)} m` : ''}`, '#f2b35b', 28]);
      if (practice) {
        const pr = txt(H.practice);
        if (pr) lines.push([pr, '#9fe8ff', 26]);
        lines.push(['Practice range · steel at 150–850 m', '#9fb0c8', 24]);
      } else {
        lines.push([`${txt(H.round)}  ${txt(H.timer)}  ${txt(H.score)}`, '#e6edf7', 28]);
        const ph = txt(H.phase);
        if (ph) lines.push([ph, '#9fb0c8', 24]);
      }
      const hint = txt(H.hint);
      if (hint) lines.push([hint, '#cfd8e6', 24]);
      let toast = '';
      if (H.center && H.center.classList.contains('on')) toast = [txt(H.msg), txt(H.sub)].filter(Boolean).join(' — ');
      return {
        title: practice ? 'PRACTICE RANGE' : 'SNIPER CELL',
        accent: '#f2b35b',
        bars: [{ label: 'HP', v: (P.hp || 0) / 100, color: P.hp > 35 ? '#6cff9a' : '#ff5a5a' }],
        lines,
        toast,
      };
    },
    onEnter() {
      // The pause screen opens when the mouse is released; in the headset it has no business.
      const pause = document.getElementById('pause');
      if (pause) pause.classList.remove('on');
      g.paused = false;
    },
    toastFlat: (m) => g.hud.message('VR', m, 4),
  };
}

// ---------------------------------------------------------------------------------------------
// NightWatch (cell.js): shooter, spotter, lone operative, co-op or with the AI partner
// ---------------------------------------------------------------------------------------------
export function cellAdapter(g) {
  const shooter = g.role === 'shooter';
  const spotter = g.role === 'spotter';
  const binoUp = () => !!(g.bino && g.bino.on && g.bino.up);
  return {
    fbScale: 1,
    player: () => g.player,
    eye: (out) => eyeOf(g.player, out),
    viewmodel: () => g.viewmodel,
    mode() {
      const P = g.player;
      if ((g.cine && g.cine.active) || (g.quad && g.quad.active) || (g.isr && g.isr.active) || g.kia || (g._seat && g._seat())) return 'remote';
      if (binoUp()) return 'bino';
      if (P.def && P.def.scope && P.scopeT > 0.3) return 'scope';
      return null;
    },
    // Binoculars go where you look; everything else where the gun points.
    aimFromHead: () => binoUp() || !!(g.bino && g.bino.on),
    gunVisible: () => !g.downed && !g.kia && !(g.bino && g.bino.on) && !(g.knifeT > 0) && !g.tdAnim && !(g.tablet && g.tablet.visible),
    lensNV: () => g.scopeNV !== false,
    viewNV: () => !!((g.quad && g.quad.active) || (g.isr && g.isr.active)) || !!g.nv,
    nv: () => !!g.nv,
    reticleColor: () => (g.scopeNV !== false ? '#ff3a2a' : '#0b0b0b'),
    // Thermal binoculars: grey world, warm bodies red.
    thermal: () => binoUp(),
    heat() {
      const out = [];
      for (const e of [...g.sentinel.guards, ...g.sentinel.drones]) {
        if (e.state === 'dead' && !e.incap) continue;
        const d = e.kind === 'd', y = e.y || 0;
        out.push({ top: { x: e.x, y: y + (d ? 0.3 : 1.85), z: e.z }, bot: { x: e.x, y: y + (d ? -0.3 : 0), z: e.z }, wide: d });
      }
      return out;
    },
    controls: {
      a: 'KeyR', // reload (through raised binoculars: laser rangefinder)
      b: 'swap', // next weapon
      rStick: 'KeyZ', // prone
      rUp: 'Space', rDown: 'KeyC', // jump / crouch
      x: 'KeyE', // use (hold for doors, racks, revives)
      y: 'KeyF', // ability: camo (shooter) / recon drone (spotter)
      lStick: 'KeyN', // night vision (on the scope: NV / plain glass)
      lTrigger: 'KeyQ', // ping / mark
    },
    onEnter() {
      // First person only, no pause screen, and skip the opening cut-scene.
      g.tps = false;
      if (g.hud && g.paused) g.hud.setPause(false);
      if (g.cine && g.cine.active === 'intro') g.cine.skip();
    },
    menu() {
      const items = [];
      const vote = g._voteOpen && g._voteOpen();
      if (vote) items.push({ label: 'VOTE: stay QUIET', fn: () => g._vote('quiet'), color: '#40d8e8' }, { label: 'VOTE: go LOUD', fn: () => g._vote('loud'), color: '#ff7a5a' });
      if (spotter || g.operative) {
        items.push({ label: g.bino && g.bino.on ? 'Put binoculars away' : 'Binoculars', code: 'KeyX' });
        items.push({ label: g.isr && g.isr.active ? 'Leave ISR view' : 'ISR · Predator view', code: 'KeyI' });
        // Console commands land where you aim (or look, through the binoculars).
        const first = g.operative ? 3 : 1;
        CMDS.forEach((c, i) => { if (i + 1 >= first) items.push({ label: `▸ ${c.name}`, code: 'Digit' + ((i + 1) % 10) }); });
      }
      if (shooter && !g.operative) {
        SHOOTER_REQ.slice(0, 6).forEach((r, i) => items.push({ label: `Request ${r.name.toLowerCase()}`, code: 'Digit' + (i + 4) }));
        items.push({ label: 'Deadeye', code: 'KeyH' }, { label: 'Sticky grenade', code: 'KeyX' });
      }
      if (g.operative) items.push({ label: 'Recon drone', code: 'KeyY' });
      items.push({ label: 'IFAK (heal)', code: 'KeyG' }, { label: 'Sync target', code: 'KeyT' }, { label: 'Weapon light', code: 'KeyL' });
      if (g.obj && g.obj.drive === g.role) items.push({ label: 'Drop the drive', code: 'KeyJ', color: '#ff9a20' });
      return items;
    },
    hud() {
      const E = g.hud.el, lines = [];
      if (g.ended) {
        lines.push([txt(E.debrief).slice(0, 220) || 'Mission over.', '#ffffff', 26]);
        lines.push(['Hold the left grip → Exit VR to see the debrief.', '#9fb0c8', 24]);
        return { title: 'DEBRIEF', accent: '#40d8e8', lines, bars: [] };
      }
      const P = g.player;
      const am = [txt(E.amN), txt(E.amR)].filter(Boolean).join(' / ');
      if (am) lines.push([`${txt(E.amW) || (P.def && P.def.short) || ''}  ${am}`, '#ffffff', 32, 700]);
      const obj = txt(E.objT);
      if (obj) lines.push([obj, '#f2b35b', 28, 700]);
      const hint = txt(E.objH);
      if (hint) lines.push([hint, '#cfd8e6', 22]);
      lines.push([`SENTINEL: ${txt(E.alS) || 'QUIET'}`, '#9fb0c8', 22]);
      const comms = E.comms ? [...E.comms.children].slice(-2).map(txt).filter(Boolean) : [];
      for (const c of comms) lines.push([c, '#9fe8ff', 22]);
      // Prompt (E to use...), flashes and the partner's state go on the strip in front of you.
      const parts = [];
      if (shown(E.prompt) && txt(E.promptT)) parts.push(txt(E.promptT).replace(/\bE\b/, 'X'));
      if (shown(E.flash) && txt(E.flash)) parts.push(txt(E.flash));
      if (g.downed) parts.push('YOU ARE DOWN — hold on for your partner');
      const bars = [{ label: 'HP', v: (g.hp || 0) / (g.maxHp || 100), color: g.hp > g.maxHp * 0.35 ? '#6cff9a' : '#ff5a5a' }];
      if (shooter && g.cloak) bars.push({ label: 'CAMO', v: (g.cloak.bat || 0) / 100, color: '#40d8e8' });
      return {
        title: `${shooter ? 'SHOOTER' : 'SPOTTER'}${g.operative ? ' · SOLO' : ''}`,
        accent: shooter ? '#f2b35b' : '#40d8e8',
        bars,
        lines,
        toast: parts.join('  ·  '),
      };
    },
    toastFlat: (m) => g.hud.flash(m, 'red', 4),
  };
}
