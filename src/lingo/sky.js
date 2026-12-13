// Lingo Duel answer targets: the four options of a picked question hang in the sky in front of you
// as big lettered plates, and you shoot your choice with the pistol. Local only (the other player
// doesn't see them), and a shot here is a test against the plates, not a bullet: it costs no ammo.
import * as THREE from 'three';

const DIST = 30; // metres in front of you
const W = 10, H = 4.6; // plate size in metres
const LETTERS = ['A', 'B', 'C', 'D'];
const COL = { plate: 'rgba(8, 9, 15, 0.82)', edge: '#f2b25c', good: '#62d9e8', bad: '#ff5d55', ink: '#e8e6f0' };

function draw(ctx, letter, text, state) {
  const c = ctx.canvas, w = c.width, h = c.height;
  ctx.clearRect(0, 0, w, h);
  const edge = state === 'good' ? COL.good : state === 'bad' ? COL.bad : COL.edge;
  ctx.globalAlpha = state === 'dim' ? 0.35 : 1;
  ctx.fillStyle = state === 'good' ? 'rgba(20, 60, 70, 0.9)' : state === 'bad' ? 'rgba(70, 18, 18, 0.9)' : COL.plate;
  ctx.strokeStyle = edge;
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.roundRect(8, 8, w - 16, h - 16, 26);
  ctx.fill();
  ctx.stroke();
  // The letter, in a ring: the bullseye.
  const r = h * 0.3, cx = 26 + r + 14, cy = h / 2;
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = edge;
  ctx.font = `700 ${Math.round(r * 1.25)}px Rajdhani, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(letter, cx, cy + 4);
  // The answer, as big as it fits on two lines at most.
  const x0 = cx + r + 30, maxW = w - x0 - 34;
  ctx.fillStyle = COL.ink;
  ctx.textAlign = 'left';
  let size = 84, lines = [text];
  for (; size >= 36; size -= 4) {
    ctx.font = `700 ${size}px Rajdhani, sans-serif`;
    if (ctx.measureText(text).width <= maxW) { lines = [text]; break; }
    const words = text.split(' ');
    let best = null;
    for (let i = 1; i < words.length; i++) {
      const a = words.slice(0, i).join(' '), b = words.slice(i).join(' ');
      const m = Math.max(ctx.measureText(a).width, ctx.measureText(b).width);
      if (m <= maxW && (!best || m < best[0])) best = [m, a, b];
    }
    if (best && size <= 64) { lines = [best[1], best[2]]; break; }
  }
  const lh = size * 1.05;
  lines.forEach((l, i) => ctx.fillText(l, x0, cy + (i - (lines.length - 1) / 2) * lh + 4, maxW));
  ctx.globalAlpha = 1;
}

export class SkyTargets {
  constructor(g) {
    this.g = g;
    this.group = new THREE.Group();
    this.group.visible = false;
    this.items = [];
    for (let i = 0; i < 4; i++) {
      const canvas = document.createElement('canvas');
      canvas.width = 768;
      canvas.height = 358;
      const tex = new THREE.CanvasTexture(canvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false, depthWrite: false, fog: false, toneMapped: false, transparent: true });
      const s = new THREE.Sprite(mat);
      s.scale.set(W, H, 1);
      s.renderOrder = 999;
      s.userData.i = i;
      this.group.add(s);
      this.items.push({ s, ctx: canvas.getContext('2d'), tex, base: new THREE.Vector3(), text: '' });
    }
    g.scene.add(this.group);
    this.ray = new THREE.Raycaster();
    this.t = 0;
  }

  // Hang the options in a 2×2 grid ahead of where you're looking, a little above the horizon.
  show(options) {
    const cam = this.g.camera;
    const f = new THREE.Vector3();
    cam.getWorldDirection(f);
    f.y = 0;
    if (f.lengthSq() < 1e-6) f.set(0, 0, -1);
    f.normalize();
    const r = new THREE.Vector3(-f.z, 0, f.x);
    const centre = cam.getWorldPosition(new THREE.Vector3()).addScaledVector(f, DIST);
    centre.y += 5;
    this.items.forEach((it, i) => {
      const on = i < options.length;
      it.s.visible = on;
      if (!on) return;
      it.text = options[i];
      draw(it.ctx, LETTERS[i], it.text, '');
      it.tex.needsUpdate = true;
      it.base.copy(centre).addScaledVector(r, (i % 2 ? 1 : -1) * (W / 2 + 0.6)).add(new THREE.Vector3(0, i < 2 ? H / 2 + 0.4 : -(H / 2 + 0.4), 0));
      it.s.position.copy(it.base);
    });
    this.group.visible = true;
    this.live = true;
  }

  // After an answer: the right plate lights up, a wrong pick goes red, the rest fade.
  mark(picked, right) {
    this.live = false;
    this.items.forEach((it, i) => {
      if (!it.s.visible) return;
      draw(it.ctx, LETTERS[i], it.text, i === right ? 'good' : i === picked ? 'bad' : 'dim');
      it.tex.needsUpdate = true;
    });
  }

  hide() {
    this.group.visible = false;
    this.live = false;
  }

  frame(dt) {
    if (!this.group.visible) return;
    this.t += dt;
    this.items.forEach((it, i) => { if (it.s.visible) it.s.position.y = it.base.y + Math.sin(this.t * 1.6 + i * 1.3) * 0.25; });
  }

  // A shot down the crosshair: the index of the plate it hits, or -1.
  shoot() {
    if (!this.live) return -1;
    const cam = this.g.camera;
    this.ray.camera = cam;
    this.ray.setFromCamera(new THREE.Vector2(0, 0), cam);
    const hit = this.ray.intersectObjects(this.items.filter((it) => it.s.visible).map((it) => it.s), false)[0];
    return hit ? hit.object.userData.i : -1;
  }

  dispose() {
    this.g.scene.remove(this.group);
    this.items.forEach((it) => { it.tex.dispose(); it.s.material.dispose(); });
  }
}
