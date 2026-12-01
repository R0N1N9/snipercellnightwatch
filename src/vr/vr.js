// Sniper Cell VR: play on a Meta Quest (or any WebXR headset) in the browser.
//
// One module for both games (the duel / practice range in game.js and NightWatch in cell.js).
// Each game hands it an adapter (vr/adapters.js) and calls three hooks:
//   vr.preFrame(dt)  just before the frame reads its input: controllers -> the game's Input,
//                    the gun's aim -> the player's yaw / pitch.
//   vr.render(dt)    instead of the flat render: places the body rig, the gun, the panels,
//                    renders the scope / binocular / remote-view picture, then the stereo frame.
//   vr.presenting    true while the headset is on.
//
// The trick that keeps game code untouched: every frame the game still sets its normal camera
// (eye position, aim direction, zoom FOV). In VR that camera never reaches the eyes. It is the
// picture on the scope lens (or the binocular / drone / killcam panel), and the headset view is
// rendered from a rig placed on the player's body. Shots, marks and pings keep using the game's
// own aim, which is now wherever the gun in your hand points.
import * as THREE from 'three';

const V1 = new THREE.Vector3(), V2 = new THREE.Vector3(), V3 = new THREE.Vector3();
const Q1 = new THREE.Quaternion(), Q2 = new THREE.Quaternion();
const SCL = new THREE.Vector3();
const M1 = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);
const SNAP = Math.PI / 6; // 30 degree snap turns
const DZ = 0.18;

// xr-standard gamepad layout (Quest Touch): 0 trigger, 1 grip, 3 stick click, 4 A / X, 5 B / Y.
const BTN = { trigger: 0, grip: 1, stick: 3, a: 4, b: 5 };

export function xrAvailable() {
  if (!navigator.xr || !navigator.xr.isSessionSupported) return Promise.resolve(false);
  return navigator.xr.isSessionSupported('immersive-vr').catch(() => false);
}

// ---- Lens / panel shader: the game camera's picture, optionally round, night vision, reticle.
const LensShader = {
  uniforms: {
    map: { value: null }, ret: { value: null }, uNV: { value: 0 }, uTherm: { value: 0 }, uTime: { value: 0 }, uRound: { value: 1 }, uRet: { value: 0 },
  },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */`
    uniform sampler2D map; uniform sampler2D ret; uniform float uNV; uniform float uTherm; uniform float uTime; uniform float uRound; uniform float uRet;
    varying vec2 vUv;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main() {
      vec2 c = vUv - 0.5;
      float r = length(c) * 2.0;
      if (uRound > 0.5 && r > 1.0) discard;
      vec3 col = texture2D(map, vUv).rgb;
      if (uNV > 0.5) {
        float l = dot(col, vec3(0.299, 0.587, 0.114));
        l = pow(clamp(l * 3.2, 0.0, 4.0), 0.75);
        float n = hash(vUv * 512.0 + fract(uTime * 7.31) * 97.0);
        col = vec3(0.32, 1.0, 0.42) * (l * 0.9 + (n - 0.5) * 0.14 + 0.03);
      }
      if (uTherm > 0.5) {
        // Same as the flat game's CSS filter (grayscale, brightness 2.8, contrast 1.15), done on
        // display values and taken back to linear for the tone mapping below.
        float l = pow(clamp(dot(col, vec3(0.299, 0.587, 0.114)) * 1.35, 0.0, 1.0), 1.0 / 2.2);
        col = vec3(pow(clamp((l * 2.3 - 0.5) * 1.15 + 0.5, 0.0, 1.0), 2.2));
      }
      if (uRet > 0.5) { vec4 rt = texture2D(ret, vUv); col = mix(col, rt.rgb, rt.a); }
      if (uRound > 0.5) col *= smoothstep(1.0, 0.86, r);
      else col *= smoothstep(0.5, 0.47, max(abs(c.x), abs(c.y)));
      gl_FragColor = vec4(col, 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }`,
};

function lensMaterial(map, round) {
  const m = new THREE.ShaderMaterial({ uniforms: THREE.UniformsUtils.clone(LensShader.uniforms), vertexShader: LensShader.vertexShader, fragmentShader: LensShader.fragmentShader, toneMapped: true });
  m.uniforms.map.value = map;
  m.uniforms.uRound.value = round ? 1 : 0;
  return m;
}

// A text panel drawn on a canvas.
class Panel {
  constructor(w, h, pxW, pxH, opts = {}) {
    this.cv = document.createElement('canvas');
    this.cv.width = pxW; this.cv.height = pxH;
    this.ctx = this.cv.getContext('2d');
    this.tex = new THREE.CanvasTexture(this.cv);
    this.tex.colorSpace = THREE.SRGBColorSpace;
    this.tex.minFilter = THREE.LinearFilter;
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: this.tex, transparent: true, depthTest: opts.depthTest ?? true, depthWrite: false, toneMapped: false }));
    this.mesh.renderOrder = opts.order ?? 20;
    this.mesh.frustumCulled = false;
    this.key = '';
  }
  // Redraw only when what's on it changed.
  draw(key, fn) {
    if (key === this.key) return;
    this.key = key;
    const c = this.ctx;
    c.clearRect(0, 0, this.cv.width, this.cv.height);
    fn(c, this.cv.width, this.cv.height);
    this.tex.needsUpdate = true;
  }
}

function roundRect(c, x, y, w, h, r) {
  c.beginPath();
  c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

export class VRMode {
  constructor(game, adapter) {
    this.g = game;
    this.A = adapter;
    this.r = game.renderer;
    this.presenting = false;
    this.rigYaw = 0;
    this.center = { x: 0, z: 0 };
    this.h0 = 1.6;
    this.calib = false;
    this.hands = { left: null, right: null };
    this.prev = {};
    this.held = new Set();
    this.scopeEye = false;
    this.menu = { open: false, items: [], hover: -1 };
    this.t = 0;
    this.headLocal = new THREE.Matrix4();
    this.hasHead = false;

    // Body rig: the reference space's origin, placed on the player every frame.
    this.rig = new THREE.Group();
    this.rig.name = 'vr-rig';
    game.scene.add(this.rig);
    for (let i = 0; i < 2; i++) {
      const c = this.r.xr.getController(i);
      c.visible = false;
      this.rig.add(c);
      c.addEventListener('connected', (e) => {
        c.userData.src = e.data;
        if (e.data.handedness === 'left' || e.data.handedness === 'right') this.hands[e.data.handedness] = c;
        c.visible = true;
      });
      c.addEventListener('disconnected', () => {
        for (const k of ['left', 'right']) if (this.hands[k] === c) this.hands[k] = null;
        c.userData.src = null;
        c.visible = false;
      });
    }
    // The gun follows the right hand (world space, re-placed every frame).
    this.gun = new THREE.Group();
    this.gun.name = 'vr-gun';
    this.gun.visible = false;
    game.scene.add(this.gun);
    // Head-locked things (binocular / drone panels, the message strip, night-vision tint).
    this.head = new THREE.Group();
    this.head.name = 'vr-head';
    this.head.visible = false;
    game.scene.add(this.head);

    this._buildLens();
    this._buildPanels();
    this._buildButton();
  }

  // ---------------------------------------------------------------------------------------------
  // Scene pieces
  // ---------------------------------------------------------------------------------------------
  _buildLens() {
    const rtOpts = { type: THREE.HalfFloatType, depthBuffer: true };
    this.rtScope = new THREE.WebGLRenderTarget(640, 640, rtOpts);
    this.rtView = new THREE.WebGLRenderTarget(1024, 576, rtOpts);
    // Reticle overlay for the scope (mil hash marks, redrawn when the zoom changes).
    this.retCv = document.createElement('canvas');
    this.retCv.width = this.retCv.height = 512;
    this.retTex = new THREE.CanvasTexture(this.retCv);
    this.retTex.colorSpace = THREE.SRGBColorSpace;
    this.retKey = '';
    this.ovCv = document.createElement('canvas');
    this.ovCv.width = this.ovCv.height = 512;
    this.ovTex = new THREE.CanvasTexture(this.ovCv);
    this.ovTex.colorSpace = THREE.SRGBColorSpace;
    // Lens on the gun, at the scope's eyepiece.
    this.lensMat = lensMaterial(this.rtScope.texture, true);
    this.lensMat.uniforms.ret.value = this.retTex;
    this.lensMat.uniforms.uRet.value = 1;
    this.lens = new THREE.Mesh(new THREE.CircleGeometry(0.03, 40), this.lensMat);
    this.lens.renderOrder = 12;
    this.lens.visible = false;
    this.gun.add(this.lens);
    // Head-locked view: round for the binoculars / comfort scope, wide for drones and killcams.
    this.viewMat = lensMaterial(this.rtScope.texture, true);
    this.viewMat.depthTest = false;
    this.view = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.viewMat);
    this.view.renderOrder = 30;
    this.view.visible = false;
    this.view.frustumCulled = false;
    this.head.add(this.view);
    // Night vision goggles: a green multiply shell around the head (plus extra exposure).
    this.nvShell = new THREE.Mesh(new THREE.SphereGeometry(0.3, 16, 12), new THREE.MeshBasicMaterial({ color: '#58ff7a', side: THREE.BackSide, blending: THREE.MultiplyBlending, premultipliedAlpha: true, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
    this.nvShell.renderOrder = 40;
    this.nvShell.visible = false;
    this.nvShell.frustumCulled = false;
    this.head.add(this.nvShell);
  }

  _buildPanels() {
    // Wrist display on the left hand: vitals, ammo, objective, radio.
    this.wrist = new Panel(0.17, 0.12, 640, 452);
    this.wrist.mesh.position.set(0, 0.07, 0.05);
    this.wrist.mesh.rotation.x = -1.0;
    // Command menu above the left hand (hold the left grip).
    this.menuP = new Panel(0.24, 0.3, 512, 640, { order: 22 });
    this.menuP.mesh.position.set(0, 0.2, -0.04);
    this.menuP.mesh.rotation.x = -0.35;
    this.menuP.mesh.visible = false;
    // Message strip below the centre of the view: prompts, flashes, round messages.
    this.visor = new Panel(0.9, 0.16, 1152, 205, { depthTest: false, order: 35 });
    this.visor.mesh.position.set(0, -0.3, -1.15);
    this.visor.mesh.visible = false;
    this.head.add(this.visor.mesh);
    // Pointer for the menu.
    const g = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)]);
    this.laser = new THREE.Line(g, new THREE.LineBasicMaterial({ color: '#40d8e8', transparent: true, opacity: 0.85, toneMapped: false }));
    this.laser.scale.z = 0.6;
    this.laser.visible = false;
    this.laser.frustumCulled = false;
    // A small hand marker for the left controller so you can see where it is.
    this.leftHand = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.03, 0.09), new THREE.MeshLambertMaterial({ color: '#2f2d29', emissive: '#2f2d29', emissiveIntensity: 0.6 }));
    this.leftHand.position.set(0, -0.01, 0.04);
  }

  _buildButton() {
    xrAvailable().then((ok) => {
      if (!ok) return;
      const b = document.createElement('button');
      b.id = 'vr-enter';
      b.type = 'button';
      b.innerHTML = '<b>ENTER VR</b><small>Meta Quest</small>';
      b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); this.toggle(); });
      // Don't let the click fall through to the game (aim / fire / pointer lock).
      for (const ev of ['mousedown', 'pointerdown', 'touchstart']) b.addEventListener(ev, (e) => e.stopPropagation());
      document.body.appendChild(b);
      this.button = b;
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Session
  // ---------------------------------------------------------------------------------------------
  toggle() {
    if (this.presenting) { const s = this.r.xr.getSession(); if (s) s.end(); return; }
    this.start();
  }

  async start() {
    if (this.presenting || this._starting) return;
    this._starting = true;
    try {
      const session = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'bounded-floor'] });
      this.r.xr.enabled = true;
      this.r.xr.setReferenceSpaceType('local-floor');
      this.r.xr.setFramebufferScaleFactor(this.A.fbScale || 1);
      await this.r.xr.setSession(session);
      try { this.r.xr.setFoveation(1); } catch {}
      this.session = session;
      session.addEventListener('end', () => this._end());
      const ref = this.r.xr.getReferenceSpace();
      if (ref && ref.addEventListener) ref.addEventListener('reset', () => { this.calib = false; });
      this._enter();
    } catch (e) {
      console.warn('[vr] could not start a session', e);
      if (this.A.toastFlat) this.A.toastFlat('Could not start VR: ' + (e && e.message ? e.message : e));
    } finally {
      this._starting = false;
    }
  }

  _enter() {
    this.presenting = true;
    this.calib = false;
    this.hasHead = false;
    this.held.clear();
    this.prev = {};
    this.baseExposure = this.r.toneMappingExposure;
    const vm = this.A.viewmodel();
    if (vm) { this._vmParent = vm.root.parent; this.gun.add(vm.root); vm.root.position.set(0, 0, 0); vm.root.rotation.set(0, 0, 0); }
    for (const [hand, c] of Object.entries(this.hands)) if (c) this._attach(hand, c);
    this.gun.visible = true;
    this.head.visible = true;
    if (this.button) this.button.classList.add('on');
    document.body.classList.add('vr-on');
    this.g.input.enabled = true;
    if (this.A.onEnter) this.A.onEnter();
  }

  _end() {
    this.presenting = false;
    this.session = null;
    const vm = this.A.viewmodel();
    if (vm && this._vmParent) {
      this._vmParent.add(vm.root); vm.root.position.set(0, 0, 0); vm.root.rotation.set(0, 0, 0);
      for (const ch of vm.root.children) ch.visible = true;
      for (const m of Object.values(vm.models)) for (const o of m.userData._vrRear || []) o.visible = true;
    }
    this.gun.visible = false;
    this.head.visible = false;
    this.r.toneMappingExposure = this.baseExposure ?? this.r.toneMappingExposure;
    this.r.xr.enabled = false;
    this._releaseInput();
    if (this.button) this.button.classList.remove('on');
    document.body.classList.remove('vr-on');
    if (this.g._resize) this.g._resize(); // back to the window's size
    if (this.A.onExit) this.A.onExit();
  }

  // Panels ride on the controllers once we know which hand is which.
  _attach(hand, c) {
    if (hand === 'left') { c.add(this.wrist.mesh, this.menuP.mesh, this.leftHand); }
    if (hand === 'right') c.add(this.laser);
  }

  // ---------------------------------------------------------------------------------------------
  // Per frame: before the game reads input
  // ---------------------------------------------------------------------------------------------
  preFrame(dt) {
    if (!this.presenting) return;
    this.t += dt;
    for (const [hand, c] of Object.entries(this.hands)) if (c && !c.userData.attached) { this._attach(hand, c); c.userData.attached = true; }
    this._readHead();
    this._placeRig();
    this.rig.updateMatrixWorld(true);
    this._headWorld();
    this._menuTick();
    this._aim();
    this._input(dt);
  }

  _readHead() {
    const frame = this.r.xr.getFrame(), ref = this.r.xr.getReferenceSpace();
    const pose = frame && ref ? frame.getViewerPose(ref) : null;
    if (!pose) return;
    this.headLocal.fromArray(pose.transform.matrix);
    this.hasHead = true;
    if (!this.calib) this.recenter();
  }

  // Line the headset up with the player: current head height = standing eye height, current
  // facing = the player's facing. Seated players get a standing view.
  recenter() {
    if (!this.hasHead) return;
    const p = V1.setFromMatrixPosition(this.headLocal);
    this.h0 = THREE.MathUtils.clamp(p.y, 0.9, 2.1);
    this.center.x = p.x; this.center.z = p.z;
    Q1.setFromRotationMatrix(M1.extractRotation(this.headLocal));
    const f = V2.set(0, 0, -1).applyQuaternion(Q1);
    const headYaw = Math.atan2(-f.x, -f.z);
    const P = this.A.player();
    this.rigYaw = (P ? P.yaw : 0) - headYaw;
    this.calib = true;
  }

  _placeRig() {
    const e = this.A.eye(V3);
    const s = Math.sin(this.rigYaw), co = Math.cos(this.rigYaw);
    const cx = this.center.x * co + this.center.z * s, cz = -this.center.x * s + this.center.z * co;
    this.rig.position.set(e.x - cx, e.y - this.h0, e.z - cz);
    this.rig.rotation.set(0, this.rigYaw, 0);
  }

  _headWorld() {
    M1.multiplyMatrices(this.rig.matrixWorld, this.headLocal);
    M1.decompose(this.head.position, this.head.quaternion, this.head.scale);
    this.head.updateMatrixWorld(true);
  }

  _pad(hand) {
    const c = this.hands[hand];
    const s = c && c.userData.src;
    return s && s.gamepad ? s.gamepad : null;
  }

  _btn(gp, i) {
    const b = gp && gp.buttons[i];
    return !!b && (b.pressed || b.value > 0.6);
  }

  // Rising edge for a named control.
  _edge(name, on) {
    const was = !!this.prev[name];
    this.prev[name] = on;
    return on && !was;
  }

  _stick(gp) {
    if (!gp) return { x: 0, y: 0 };
    const ax = gp.axes;
    const x = ax.length >= 4 ? ax[2] : ax[0] || 0, y = ax.length >= 4 ? ax[3] : ax[1] || 0;
    const m = Math.hypot(x, y);
    if (m < DZ) return { x: 0, y: 0 };
    const k = Math.min(1, (m - DZ) / (1 - DZ)) / m;
    return { x: x * k, y: y * k };
  }

  // Hand pose in world space (the controller's target ray: forward = where it points).
  _handPose(hand, pos, quat) {
    const c = this.hands[hand];
    if (!c || !c.userData.src) return false;
    c.matrixWorld.decompose(pos, quat, SCL);
    return true;
  }

  _aim() {
    const P = this.A.player();
    if (!P) return;
    const mode = this.A.mode();
    if (mode === 'remote') return; // the drone / killcam drives its own camera from the sticks
    // Picking from the menu: hold the aim you had when you opened it (commands go there).
    if (this.menu.open) return;
    let dir;
    if (this.A.aimFromHead && this.A.aimFromHead()) {
      dir = V1.set(0, 0, -1).applyQuaternion(this.head.quaternion);
    } else {
      const rp = V1, rq = Q1;
      if (!this._handPose('right', rp, rq)) return;
      dir = V2.set(0, 0, -1).applyQuaternion(rq);
      // Two hands on a long gun: the support hand steadies it (aim runs from hand to hand).
      const lp = V3;
      if (P.def && P.def.slot === 'rifle' && this._handPose('left', lp, Q2)) {
        const d = lp.sub(rp), along = d.dot(dir), len = d.length();
        if (along > 0.12 && len < 0.8 && along / len > 0.8) { dir = d.normalize(); this.twoHand = true; } else this.twoHand = false;
      } else this.twoHand = false;
      this.aimDir = (this.aimDir || new THREE.Vector3()).copy(dir);
      this.aimUp = (this.aimUp || new THREE.Vector3()).set(0, 1, 0).applyQuaternion(rq);
      dir = this.aimDir;
    }
    P.yaw = Math.atan2(-dir.x, -dir.z);
    P.pitch = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(dir.y, -1, 1)), -1.45, 1.45);
  }

  _input(dt) {
    const I = this.g.input, A = this.A, P = A.player();
    const R = this._pad('right'), L = this._pad('left');
    const map = A.controls;
    const mode = A.mode();
    const want = new Set();
    const press = (code) => { if (code) I.pressedSet.add(code); };
    const hold = (code, on) => { if (!code) return; if (on) want.add(code); if (this._edge('k:' + code, on)) press(code); };

    // Left stick: move, relative to where you look (the drone flies relative to its camera).
    const ls = this._stick(L);
    if (mode === 'remote' || !P) { I.move.x = ls.x; I.move.y = ls.y; }
    else {
      const f = V1.set(0, 0, -1).applyQuaternion(this.head.quaternion);
      const headYaw = Math.atan2(-f.x, -f.z), a = headYaw - P.yaw, s = Math.sin(a), c = Math.cos(a);
      I.move.x = ls.x * c + ls.y * s;
      I.move.y = -ls.x * s + ls.y * c;
    }
    this._moving = Math.hypot(ls.x, ls.y) > 0.05;

    // Right stick: snap turn, zoom while looking through glass, jump / crouch otherwise.
    const rs = this._stick(R);
    const glass = mode === 'scope' || mode === 'bino';
    if (mode === 'remote') {
      const v = 1000 * dt;
      I.look.x += rs.x * Math.abs(rs.x) * v;
      I.look.y += rs.y * Math.abs(rs.y) * v;
    } else {
      const sx = Math.abs(rs.x) > 0.7 ? Math.sign(rs.x) : 0;
      if (sx && !this._snapped) { this.rigYaw -= sx * SNAP; this._snapped = true; }
      if (Math.abs(rs.x) < 0.3) this._snapped = false;
      const sy = Math.abs(rs.y) > 0.7 ? Math.sign(rs.y) : 0;
      if (glass) {
        // Repeat every 0.25 s while held.
        this._zoomT = (this._zoomT || 0) - dt;
        if (sy && this._zoomT <= 0) { press(sy < 0 ? 'ZoomIn' : 'ZoomOut'); this._zoomT = 0.25; }
        if (!sy) this._zoomT = 0;
      } else {
        if (sy && !this._stickY) { press(sy < 0 ? map.rUp : map.rDown); this._stickY = true; }
      }
      if (Math.abs(rs.y) < 0.3) this._stickY = false;
    }

    // Triggers and buttons.
    const rTrig = this._btn(R, BTN.trigger), rGrip = this._btn(R, BTN.grip);
    const menuOpen = this.menu.open;
    // Right trigger: fire (or pick from the menu).
    if (menuOpen) { I.padFire = false; if (this._edge('rtrig', rTrig)) this._menuPick(); }
    else { I.padFire = rTrig; if (this._edge('rtrig', rTrig)) I.pressedSet.add('Fire'); }
    hold(map.a, this._btn(R, BTN.a));
    hold(map.b, this._btn(R, BTN.b));
    hold(map.rStick, this._btn(R, BTN.stick));
    hold(map.x, this._btn(L, BTN.a));
    hold(map.y, this._btn(L, BTN.b));
    hold(map.lStick, this._btn(L, BTN.stick));
    const lTrig = this._btn(L, BTN.trigger);
    const lt = typeof map.lTrigger === 'function' ? map.lTrigger(P) : map.lTrigger;
    hold(lt, lTrig);
    // Scope: the sights at your eye, or (comfort) the right grip.
    this.gripScope = rGrip && !menuOpen;
    I.padScope = !menuOpen && (this._sightsAtEye(P) || this.gripScope);

    // Apply held codes: release what's no longer held.
    for (const c of want) { if (!this.held.has(c)) this.held.add(c); I.keys.add(c); }
    for (const c of [...this.held]) if (!want.has(c)) { I.keys.delete(c); this.held.delete(c); }
  }

  _releaseInput() {
    const I = this.g.input;
    for (const c of this.held) I.keys.delete(c);
    this.held.clear();
    I.padFire = I.padScope = false;
    I.move.x = I.move.y = 0;
  }

  // Is your eye on the gun's line of sight (scope or iron sights), just behind the gun?
  _sightsAtEye(P) {
    if (!P || !P.def || !this.aimDir) return false;
    const rp = V1, rq = Q1;
    if (!this._handPose('right', rp, rq)) return false;
    const up = this.aimUp || UP;
    const sightH = this._sightH || 0.07;
    const s = V2.copy(rp).addScaledVector(up, sightH);
    const v = V3.copy(this.head.position).sub(s);
    const t = v.dot(this.aimDir); // negative: eye behind the hand
    const perp = v.addScaledVector(this.aimDir, -t).length();
    const reach = P.def.slot === 'rifle' ? 0.5 : 0.8;
    const lim = this.scopeEye ? 0.1 : 0.065;
    this.scopeEye = t < 0.04 && t > -reach && perp < lim;
    return this.scopeEye;
  }

  // ---- Menu (hold the left grip, point with the right hand, pull the trigger) ----------------
  _menuTick() {
    const L = this._pad('left');
    const open = this._btn(L, BTN.grip);
    if (open && !this.menu.open) {
      this.menu.items = [...(this.A.menu ? this.A.menu() : []), { label: 'Recenter view', fn: () => this.recenter() }, { label: 'Exit VR', fn: () => this.toggle() }];
      this.menu.hover = -1;
      this.menuP.key = '';
    }
    this.menu.open = open;
    this.menuP.mesh.visible = open;
    this.laser.visible = open;
    if (!open) return;
    // Ray from the right hand onto the menu plane.
    const rp = new THREE.Vector3(), rq = new THREE.Quaternion();
    let hover = -1;
    if (this._handPose('right', rp, rq)) {
      const ray = new THREE.Raycaster(rp, new THREE.Vector3(0, 0, -1).applyQuaternion(rq), 0, 3);
      this.menuP.mesh.updateMatrixWorld(true);
      const hit = ray.intersectObject(this.menuP.mesh, false)[0];
      if (hit && hit.uv) {
        const n = this.menu.items.length;
        const rowH = 1 / Math.max(n + 1, 8);
        const y = 1 - hit.uv.y - rowH; // first row is the title
        hover = y >= 0 ? Math.floor(y / rowH) : -1;
        if (hover >= n) hover = -1;
        this.laser.scale.z = hit.distance;
      } else this.laser.scale.z = 0.6;
    }
    this.menu.hover = hover;
    this._drawMenu();
  }

  _drawMenu() {
    const items = this.menu.items, hv = this.menu.hover;
    this.menuP.draw(items.map((i) => i.label).join('|') + ':' + hv, (c, W, H) => {
      const n = items.length, rowH = H / Math.max(n + 1, 8);
      c.fillStyle = 'rgba(6,10,18,0.88)';
      roundRect(c, 0, 0, W, rowH * (n + 1) + 8, 18); c.fill();
      c.font = `700 ${Math.round(rowH * 0.5)}px Rajdhani, sans-serif`;
      c.fillStyle = '#40d8e8';
      c.textBaseline = 'middle';
      c.fillText('COMMANDS', 22, rowH / 2);
      items.forEach((it, i) => {
        const y = rowH * (i + 1);
        if (i === hv) { c.fillStyle = 'rgba(64,216,232,0.28)'; roundRect(c, 8, y + 3, W - 16, rowH - 6, 10); c.fill(); }
        c.fillStyle = it.color || (i === hv ? '#ffffff' : '#cfd8e6');
        c.font = `600 ${Math.round(rowH * 0.46)}px Rajdhani, sans-serif`;
        c.fillText(it.label, 26, y + rowH / 2);
      });
    });
  }

  _menuPick() {
    const it = this.menu.items[this.menu.hover];
    if (!it) return;
    if (this.g.audio && this.g.audio.click) this.g.audio.click();
    if (it.fn) it.fn();
    else if (it.code) this.tap(it.code);
    this.menuP.key = '';
  }

  // Tap a key as if typed (for game code that listens to key events directly, too).
  tap(code) {
    const key = code.startsWith('Digit') ? code.slice(5) : code.startsWith('Key') ? code.slice(3).toLowerCase() : code;
    dispatchEvent(new KeyboardEvent('keydown', { code, key, bubbles: true }));
    setTimeout(() => dispatchEvent(new KeyboardEvent('keyup', { code, key, bubbles: true })), 90);
  }

  // ---------------------------------------------------------------------------------------------
  // Render (instead of the flat composer)
  // ---------------------------------------------------------------------------------------------
  render(dt = 0) {
    const g = this.g, r = this.r, cam = g.camera, A = this.A, P = A.player();
    // The rig follows the body after this frame's movement.
    if (this.hasHead) {
      this._placeRig();
      this.rig.updateMatrixWorld(true);
      this._headWorld();
    }
    // Gun in the right hand.
    const vm = A.viewmodel();
    const rp = V1, rq = Q1;
    const haveR = this._handPose('right', rp, rq);
    if (haveR) {
      this.gun.position.copy(rp);
      if (this.twoHand && this.aimDir) {
        M1.lookAt(V2.set(0, 0, 0), this.aimDir, this.aimUp || UP); // -Z along the aim
        this.gun.quaternion.setFromRotationMatrix(M1);
      } else this.gun.quaternion.copy(rq);
      this.gun.updateMatrixWorld(true);
    }
    const mode = A.mode();
    if (vm) this._poseViewmodel(vm, P, haveR && mode !== 'remote' && A.gunVisible());

    // Flat view (what the game set): the picture for the lens / panel.
    const flatPos = (this._fp ||= new THREE.Vector3()).copy(cam.position), flatQuat = (this._fq ||= new THREE.Quaternion()).copy(cam.quaternion), flatFov = cam.fov, flatNear = cam.near, flatAspect = cam.aspect;
    const scopeHas = !!(P && P.def && P.def.scope);
    const glass = mode === 'scope' || mode === 'bino' || mode === 'remote';
    this.lens.visible = !!(vm && vm.root.visible && scopeHas);
    if (glass) {
      const rt = mode === 'remote' ? this.rtView : this.rtScope;
      cam.aspect = mode === 'remote' ? rt.width / rt.height : 1;
      cam.updateProjectionMatrix();
      const xrOn = r.xr.enabled, prevRT = r.getRenderTarget();
      const vis = [this.gun.visible, this.head.visible, this.rig.visible];
      this.gun.visible = this.head.visible = this.rig.visible = false;
      r.xr.enabled = false;
      r.setRenderTarget(rt);
      r.clear();
      r.render(g.scene, cam);
      r.setRenderTarget(prevRT);
      r.xr.enabled = xrOn;
      [this.gun.visible, this.head.visible, this.rig.visible] = vis;
      if (mode === 'scope') this._drawReticle(flatFov);
      if (mode === 'bino') this._drawBino(cam);
    }
    // Lens: shows the scope picture while scoped, dark glass otherwise.
    const lu = this.lensMat.uniforms;
    lu.uTime.value = this.t;
    lu.uNV.value = mode === 'scope' && A.lensNV && A.lensNV() ? 1 : 0;
    lu.map.value = mode === 'scope' ? this.rtScope.texture : this._black();
    lu.uRet.value = mode === 'scope' ? 1 : 0;
    // Head panel: binoculars, drone / killcam feed, or the comfort scope (grip, not at the eye).
    const showView = mode === 'bino' || mode === 'remote' || (mode === 'scope' && !this.scopeEye);
    this.view.visible = showView;
    if (showView) {
      const vu = this.viewMat.uniforms;
      const wide = mode === 'remote';
      vu.map.value = wide ? this.rtView.texture : this.rtScope.texture;
      vu.uRound.value = wide ? 0 : 1;
      vu.uNV.value = (mode === 'scope' && lu.uNV.value) || (mode !== 'scope' && A.viewNV && A.viewNV()) ? 1 : 0;
      vu.uTime.value = this.t;
      vu.ret.value = mode === 'bino' ? this.ovTex : this.retTex;
      vu.uRet.value = mode === 'scope' || mode === 'bino' ? 1 : 0;
      vu.uTherm.value = mode === 'bino' && A.thermal && A.thermal() ? 1 : 0;
      if (wide) { this.view.scale.set(1.28, 0.72, 1); this.view.position.set(0, 0, -1.25); }
      else { this.view.scale.set(0.62, 0.62, 1); this.view.position.set(0, 0, -0.8); }
    }
    // Night-vision goggles.
    const nv = !!(A.nv && A.nv()) && !showView;
    this.nvShell.visible = nv;
    r.toneMappingExposure = (this.baseExposure ?? 1) * (nv ? 3.2 : 1);
    // Panels.
    this._hudTick(dt);

    // Stereo frame from the body rig: the camera sits in the rig while three.js applies the pose.
    const hidden = [];
    for (const ch of cam.children) if (ch.visible) { hidden.push(ch); ch.visible = false; }
    cam.near = 0.03;
    cam.aspect = flatAspect;
    this.rig.add(cam);
    r.render(g.scene, cam);
    g.scene.add(cam);
    for (const ch of hidden) ch.visible = true;
    // Give the game its own camera back for next frame's logic.
    cam.position.copy(flatPos);
    cam.quaternion.copy(flatQuat);
    cam.fov = flatFov;
    cam.near = flatNear;
    cam.aspect = flatAspect;
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
    r.toneMappingExposure = this.baseExposure ?? 1;
  }

  _black() {
    if (!this._blackTex) {
      this._blackTex = new THREE.DataTexture(new Uint8Array([4, 6, 10, 255]), 1, 1);
      this._blackTex.needsUpdate = true;
    }
    return this._blackTex;
  }

  // Put the game's first-person gun in the right hand: grip at the controller, barrel along it.
  _poseViewmodel(vm, P, show) {
    vm.root.visible = !!show;
    if (!show) return;
    const key = vm.current;
    const model = key && vm.models[key];
    for (const ch of vm.root.children) if (ch !== vm.holder) ch.visible = false; // no IK arms in VR
    if (!model) return;
    const U = model.userData;
    const s = vm.holder.scale.x || 1;
    const grip = U.gripR ? U.gripR.position : V3.set(0, -0.07, 0);
    // Recoil: back and up, from the game's own kick.
    const k = (vm.kick || 0) * (vm.kick || 0) * (vm.kickS || 1);
    const pistol = P && P.def && P.def.slot === 'pistol';
    vm.holder.rotation.set(k * (pistol ? 0.25 : 0.1), 0, 0);
    // The controller's ray starts at its tip: sit the grip a little behind and below it.
    vm.holder.position.set(-grip.x * s, -grip.y * s - 0.015, -grip.z * s + 0.045 + k * (pistol ? 0.03 : 0.05));
    vm.holder.updateMatrixWorld(true);
    // Sight height above the hand (for the eye check) and the scope lens.
    const sight = (U.sight || 0.07) + 0.004;
    this._sightH = (sight - grip.y) * s - 0.015;
    if (U.eye) {
      U.eye.getWorldPosition(V3);
      this.gun.worldToLocal(V3);
      this.lens.position.copy(V3).add(V2.set(0, 0, 0.012));
    } else this.lens.position.set(0, this._sightH, (0.1 - grip.z) * s + 0.045);
    // Everything behind the eyepiece (stock, cheek rest, bolt handle) would sit in your face
    // while you look through the scope: hide it then.
    if (!U._vrRear) {
      const eyeZ = U.eye ? U.eye.position.z : (U.gripR ? U.gripR.position.z : 0) + 0.06;
      U._vrRear = [];
      model.traverse((o) => { if (o.isMesh && o !== U.eye) { o.geometry.computeBoundingBox(); const c = o.geometry.boundingBox.getCenter(new THREE.Vector3()); o.localToWorld(c); model.worldToLocal(c); if (c.z > eyeZ + 0.03) U._vrRear.push(o); } });
    }
    const hideRear = this.scopeEye && !!(P && P.def && P.def.scope);
    for (const o of U._vrRear) o.visible = !hideRear;
    this.lens.scale.setScalar(P && P.def && P.def.slot === 'rifle' ? 1 : 0.7);
  }

  // Mil reticle: hash marks every milliradian, bigger every 5, for the current field of view.
  _drawReticle(fov) {
    const key = fov.toFixed(2) + (this.A.reticleColor ? this.A.reticleColor() : '');
    if (key === this.retKey) return;
    this.retKey = key;
    const c = this.retCv.getContext('2d'), W = 512, h = W / 2;
    c.clearRect(0, 0, W, W);
    const col = this.A.reticleColor ? this.A.reticleColor() : '#0b0b0b';
    const pxMil = (0.001 / Math.tan(THREE.MathUtils.degToRad(fov) / 2)) * h;
    c.strokeStyle = col; c.fillStyle = col;
    c.lineWidth = 2.2;
    c.beginPath();
    c.moveTo(0, h); c.lineTo(h - 6, h); c.moveTo(h + 6, h); c.lineTo(W, h);
    c.moveTo(h, 0); c.lineTo(h, h - 6); c.moveTo(h, h + 6); c.lineTo(h, W);
    c.stroke();
    // Heavier posts toward the edge.
    c.lineWidth = 6;
    c.beginPath(); c.moveTo(0, h); c.lineTo(h * 0.45, h); c.moveTo(W, h); c.lineTo(W - h * 0.45, h); c.moveTo(h, W); c.lineTo(h, W - h * 0.45); c.stroke();
    if (pxMil > 3) {
      c.lineWidth = 2;
      for (let i = 1; i * pxMil < h * 0.6; i++) {
        const big = i % 5 === 0, L = big ? 9 : 5;
        for (const s of [-1, 1]) {
          c.beginPath();
          c.moveTo(h + s * i * pxMil, h - L); c.lineTo(h + s * i * pxMil, h + L);
          c.moveTo(h - L, h + s * i * pxMil); c.lineTo(h + L, h + s * i * pxMil);
          c.stroke();
        }
      }
    }
    c.beginPath(); c.arc(h, h, 2.2, 0, Math.PI * 2); c.fill();
    this.retTex.needsUpdate = true;
  }

  // Binocular viewfinder overlay: warm bodies glow red (projected with the binocular camera).
  _drawBino(cam) {
    const c = this.ovCv.getContext('2d'), W = 512, h = W / 2;
    c.clearRect(0, 0, W, W);
    const heat = this.A.heat ? this.A.heat() : [];
    const v = V3;
    const proj = (p) => { v.set(p.x, p.y, p.z).project(cam); return { x: (v.x * 0.5 + 0.5) * W, y: (-v.y * 0.5 + 0.5) * W, behind: v.z > 1 }; };
    cam.updateMatrixWorld(true);
    for (const e of heat) {
      const top = proj(e.top), bot = proj(e.bot);
      if (top.behind || bot.behind) continue;
      const hh = Math.max(4, bot.y - top.y), w = hh * (e.wide ? 1.4 : 0.38), cy = (top.y + bot.y) / 2;
      const g = c.createRadialGradient(top.x, cy, 1, top.x, cy, hh * 0.6);
      g.addColorStop(0, 'rgba(255,70,40,0.85)'); g.addColorStop(0.6, 'rgba(255,40,30,0.45)'); g.addColorStop(1, 'rgba(255,20,20,0)');
      c.fillStyle = g;
      c.beginPath(); c.ellipse(top.x, cy, w, hh * 0.55, 0, 0, Math.PI * 2); c.fill();
    }
    c.strokeStyle = 'rgba(20,20,20,0.8)'; c.lineWidth = 2;
    c.beginPath(); c.moveTo(h - 30, h); c.lineTo(h + 30, h); c.moveTo(h, h - 30); c.lineTo(h, h + 30); c.stroke();
    this.ovTex.needsUpdate = true;
  }

  // ---- Wrist display and message strip ---------------------------------------------------------
  _hudTick(dt) {
    this._hudT = (this._hudT || 0) - dt;
    if (this._hudT > 0) return;
    this._hudT = 0.2;
    const info = this.A.hud ? this.A.hud() : { lines: [] };
    const lines = info.lines || [];
    this.wrist.draw(JSON.stringify(info), (c, W, H) => {
      c.fillStyle = 'rgba(6,10,18,0.86)';
      roundRect(c, 0, 0, W, H, 22); c.fill();
      c.strokeStyle = info.accent || '#40d8e8'; c.lineWidth = 3;
      roundRect(c, 2, 2, W - 4, H - 4, 20); c.stroke();
      let y = 16;
      if (info.title) {
        c.font = '700 40px Rajdhani, sans-serif'; c.fillStyle = info.accent || '#40d8e8'; c.textBaseline = 'top';
        c.fillText(info.title, 20, y); y += 46;
      }
      for (const b of info.bars || []) {
        c.font = '600 26px Rajdhani, sans-serif'; c.fillStyle = '#9fb0c8';
        c.fillText(b.label, 20, y + 2);
        c.fillStyle = 'rgba(255,255,255,0.12)'; c.fillRect(110, y + 6, W - 140, 18);
        c.fillStyle = b.color || '#6cff9a'; c.fillRect(110, y + 6, (W - 140) * Math.max(0, Math.min(1, b.v)), 18);
        y += 32;
      }
      for (const L of lines) {
        if (!L || !L[0]) continue;
        const size = L[2] || 28;
        c.font = `${L[3] || 600} ${size}px Rajdhani, sans-serif`; c.fillStyle = L[1] || '#e6edf7';
        for (const row of wrap(c, L[0], W - 40)) { if (y > H - size) break; c.fillText(row, 20, y); y += size + 4; }
      }
    });
    const msg = (info.toast || '').trim();
    this.visor.mesh.visible = !!msg;
    if (msg) this.visor.draw(msg + (info.toastColor || ''), (c, W, H) => {
      c.font = '700 50px Rajdhani, sans-serif';
      const rows = wrap(c, msg, W - 80).slice(0, 3);
      const h = rows.length * 58 + 24;
      c.fillStyle = 'rgba(4,8,14,0.72)';
      roundRect(c, 0, (H - h) / 2, W, h, 24); c.fill();
      c.fillStyle = info.toastColor || '#ffffff'; c.textAlign = 'center'; c.textBaseline = 'middle';
      rows.forEach((row, i) => c.fillText(row, W / 2, (H - h) / 2 + 12 + 29 + i * 58));
    });
  }
}

function wrap(c, text, w) {
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      const t = line ? line + ' ' + word : word;
      if (c.measureText(t).width > w && line) { out.push(line); line = word; } else line = t;
    }
    if (line) out.push(line);
  }
  return out;
}
