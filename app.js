/* JEBA live run guide: 3D scene, live GPS, turn-by-turn cues, simulation and GPX loading. */
{
'use strict';
const $ = id => document.getElementById(id);
const D2R = Math.PI / 180;
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const RM = matchMedia('(prefers-reduced-motion: reduce)').matches;
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem('gpsrun:' + k)); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem('gpsrun:' + k, JSON.stringify(v)); } catch (e) {} },
  del(k) { try { localStorage.removeItem('gpsrun:' + k); } catch (e) {} }
};
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const km = m => (m / 1000).toFixed(2);
const fmtT = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
const fmtPace = spk => (!isFinite(spk) || spk <= 0 || spk > 1800) ? '–' : Math.floor(spk / 60) + ':' + String(Math.round(spk % 60)).padStart(2, '0');
const fmtD = m => m >= 1000 ? [(m / 1000).toFixed(m >= 10000 ? 0 : 1), 'km'] : [String(m < 100 ? Math.max(0, Math.round(m / 5) * 5) : Math.round(m / 10) * 10), 'm'];

/* ---------------- state ---------------- */
let base = null;      // JEBA data
let route = null;     // built route
let routeId = 'jeba';
let custom = false;
const S = {
  mode: 'intro',        // intro | run
  src: null,            // 'gps' | 'sim' | 'fly'
  started: false, paused: false, finished: false,
  startD: 0,
  t0: 0, tPaused: 0, pauseAt: 0,
  tracker: null, prog: 0, fix: null, off: false, rejoin: null,
  track: [], said: {}, lastSay: {}, fixes: [],
  voice: store.get('voice') !== false,
  cam: 'follow', camPrev: 'follow', lastTouch: 0,
  mapStyle: 'roads', simMult: 8, watch: null, wake: null
};

/* ---------------- three.js scene ---------------- */
const canvas = $('gl');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
const scene = new THREE.Scene();
const BG = new THREE.Color(0x05070d);
scene.background = BG;
scene.fog = new THREE.FogExp2(0x05070d, .0003);
const camera = new THREE.PerspectiveCamera(50, 1, 1, 80000);
const world = new THREE.Group(); scene.add(world);
let routeGroup = null, mapGroup = null, tileGroup = null;
const U = { uTime: { value: 0 }, uProg: { value: -1 }, uReveal: { value: 0 }, uRun: { value: 0 }, uW: { value: 8 }, uH: { value: 40 }, uFogD: { value: 0.001 }, uFogC: { value: BG } };

function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
}
addEventListener('resize', resize); resize();

const FOGV = 'varying float vFog;';
const FOGF = 'uniform float uFogD; uniform vec3 uFogC; varying float vFog; vec3 fogit(vec3 c){float f=1.-exp(-pow(uFogD*vFog,2.)); return mix(c,uFogC,clamp(f,0.,1.));}';

const ribbonMat = new THREE.ShaderMaterial({
  uniforms: { ...U, uLet: { value: new THREE.Color(0xff5a1f) }, uCon: { value: new THREE.Color(0x2f7fd6) }, uDoneL: { value: new THREE.Color(0xffd28a) }, uDoneC: { value: new THREE.Color(0x9fe3ff) } },
  vertexShader: `attribute vec2 aN; attribute float aD; attribute float aS; attribute float aL; uniform float uW;
    varying float vD; varying float vS; varying float vL; ${FOGV}
    void main(){ vD=aD; vS=aS; vL=aL; float w=uW*mix(.55,1.,aL);
      vec3 p=position+vec3(aN.x,0.,aN.y)*aS*w;
      vec4 mv=modelViewMatrix*vec4(p,1.); vFog=-mv.z; gl_Position=projectionMatrix*mv; }`,
  fragmentShader: `uniform float uProg,uTime,uReveal,uRun,uW; uniform vec3 uLet,uCon,uDoneL,uDoneC;
    varying float vD; varying float vS; varying float vL; ${FOGF}
    void main(){
      if(vD>uReveal) discard;
      vec3 base=mix(uCon,uLet,vL);
      float done=step(vD,uProg)*uRun;
      float edge=1.-smoothstep(.6,1.,abs(vS));
      float ahead=vD-uProg;
      float win=uRun>.5?step(-2.,ahead)*(1.-smoothstep(180.,520.,ahead)):1.;
      float sp=max(18.,uW*3.2);
      float ph=fract((vD+abs(vS)*uW*.9-uTime*sp*.55)/sp);
      float chev=smoothstep(0.,.06,ph)*(1.-smoothstep(.26,.34,ph))*win*(1.-done);
      vec3 col=base*(.45+.55*edge)+vec3(1.)*chev*.75;
      col=mix(col,mix(uDoneC,uDoneL,vL)*(.75+.25*edge),done);
      float head=(1.-smoothstep(0.,80.,uReveal-vD))*step(uReveal,99999.);
      col+=vec3(1.,.85,.6)*head*1.2;
      gl_FragColor=vec4(fogit(col),1.);
    }`,
  side: THREE.DoubleSide
});
const glowMat = new THREE.ShaderMaterial({
  uniforms: ribbonMat.uniforms,
  vertexShader: `attribute vec2 aN; attribute float aD; attribute float aS; attribute float aL; uniform float uW;
    varying float vD; varying float vS; varying float vL; ${FOGV}
    void main(){ vD=aD; vS=aS; vL=aL; vec3 p=position+vec3(aN.x,0.,aN.y)*aS*uW*mix(2.2,3.6,aL); p.y+=.2;
      vec4 mv=modelViewMatrix*vec4(p,1.); vFog=-mv.z; gl_Position=projectionMatrix*mv; }`,
  fragmentShader: `uniform float uProg,uReveal,uRun; uniform vec3 uLet,uCon,uDoneL,uDoneC; varying float vD; varying float vS; varying float vL; ${FOGF}
    void main(){ if(vD>uReveal) discard; float done=step(vD,uProg)*uRun;
      vec3 c=mix(mix(uCon,uLet,vL),mix(uDoneC,uDoneL,vL),done);
      float a=pow(1.-abs(vS),2.)*mix(.25,.5,vL);
      gl_FragColor=vec4(c*a*(1.-clamp(1.-exp(-pow(uFogD*vFog,2.)),0.,1.)),1.); }`,
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide
});
const wallMat = new THREE.ShaderMaterial({
  uniforms: ribbonMat.uniforms,
  vertexShader: `attribute float aD; attribute float aH; uniform float uH; varying float vD; varying float vH; ${FOGV}
    void main(){ vD=aD; vH=aH; vec3 p=position; p.y=aH*uH; vec4 mv=modelViewMatrix*vec4(p,1.); vFog=-mv.z; gl_Position=projectionMatrix*mv; }`,
  fragmentShader: `uniform float uProg,uReveal,uRun,uTime; uniform vec3 uLet,uDoneL; varying float vD; varying float vH; ${FOGF}
    void main(){ if(vD>uReveal) discard; float done=step(vD,uProg)*uRun;
      vec3 c=mix(uLet,uDoneL,done);
      float scan=.12*smoothstep(.0,.04,fract(vH*3.-uTime*.35))*(1.-vH);
      float a=pow(1.-vH,1.6)*mix(.32,.6,done)+scan;
      gl_FragColor=vec4(c*a*(1.-clamp(1.-exp(-pow(uFogD*vFog,2.)),0.,1.)),1.); }`,
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide
});
const beamMat = (color, k) => new THREE.ShaderMaterial({
  uniforms: { uC: { value: new THREE.Color(color) }, uK: { value: k || 1 } },
  vertexShader: 'varying float vY; void main(){ vY=uv.y; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }',
  fragmentShader: 'uniform vec3 uC; uniform float uK; varying float vY; void main(){ gl_FragColor=vec4(uC*pow(1.-vY,1.4)*.8*uK,1.); }',
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide
});

function radialTex(inner, outer) {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g = c.getContext('2d'), gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  gr.addColorStop(0, inner); gr.addColorStop(.25, inner); gr.addColorStop(1, outer);
  g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}
function textSprite(text, opt) {
  opt = opt || {};
  const c = document.createElement('canvas'), g = c.getContext('2d');
  const fs = opt.size || 200, font = `900 ${fs}px Archivo, system-ui, sans-serif`;
  g.font = font; const w = Math.ceil(g.measureText(text).width) + fs * .6, h = Math.ceil(fs * 1.35);
  c.width = w; c.height = h; g.font = font; g.textAlign = 'center'; g.textBaseline = 'middle';
  if (opt.pill) { g.fillStyle = opt.pill; const r = h / 2; g.beginPath(); g.moveTo(r, 0); g.arcTo(w, 0, w, h, r); g.arcTo(w, h, 0, h, r); g.arcTo(0, h, 0, 0, r); g.arcTo(0, 0, w, 0, r); g.fill(); }
  g.shadowColor = opt.glow || 'rgba(255,90,31,.9)'; g.shadowBlur = fs * .18;
  g.fillStyle = opt.color || '#fff'; g.fillText(text, w / 2, h / 2 + fs * .04);
  const tex = new THREE.CanvasTexture(c); tex.anisotropy = 4;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, depthTest: opt.depthTest !== false }));
  sp.userData.aspect = w / h; return sp;
}

/* ground, grid */
const ground = new THREE.Mesh(new THREE.PlaneGeometry(60000, 60000), new THREE.MeshBasicMaterial({ color: 0x070a13 }));
ground.rotation.x = -Math.PI / 2; ground.position.y = -1; scene.add(ground);
const grid = new THREE.GridHelper(30000, 300, 0x16233d, 0x0f1828);
grid.material.transparent = true; grid.material.opacity = .55; grid.position.y = -.5; scene.add(grid);

/* runner */
const runner = new THREE.Group(); scene.add(runner);
const rDot = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), new THREE.MeshBasicMaterial({ color: 0xeafffb }));
const rHalo = new THREE.Sprite(new THREE.SpriteMaterial({ map: radialTex('rgba(54,241,205,.9)', 'rgba(54,241,205,0)'), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
const rPulse = new THREE.Mesh(new THREE.RingGeometry(.86, 1, 64), new THREE.MeshBasicMaterial({ color: 0x36f1cd, transparent: true, depthWrite: false, side: THREE.DoubleSide }));
rPulse.rotation.x = -Math.PI / 2;
const rAcc = new THREE.Mesh(new THREE.CircleGeometry(1, 48), new THREE.MeshBasicMaterial({ color: 0x36f1cd, transparent: true, opacity: .1, depthWrite: false }));
rAcc.rotation.x = -Math.PI / 2; rAcc.position.y = .3;
const rBeam = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 24, 1, true), beamMat(0x36f1cd, 1.2));
const arrowShape = new THREE.Shape(); arrowShape.moveTo(0, 1.9); arrowShape.lineTo(1.2, -.9); arrowShape.lineTo(0, -.3); arrowShape.lineTo(-1.2, -.9); arrowShape.closePath();
const rArrow = new THREE.Mesh(new THREE.ShapeGeometry(arrowShape), new THREE.MeshBasicMaterial({ color: 0x36f1cd, side: THREE.DoubleSide }));
rArrow.rotation.x = -Math.PI / 2;
const rArrowPivot = new THREE.Group(); rArrowPivot.add(rArrow);
runner.add(rAcc, rPulse, rBeam, rArrowPivot, rDot, rHalo); runner.visible = false;

/* guide line (to start / rejoin) */
const guideGeo = new THREE.BufferGeometry(); guideGeo.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(6), 3));
const guide = new THREE.Line(guideGeo, new THREE.LineDashedMaterial({ color: 0xff5a6e, dashSize: 8, gapSize: 6, transparent: true, opacity: .95 }));
guide.visible = false; scene.add(guide);

/* breadcrumb of where you actually ran */
const MAXT = 30000;
const trailGeo = new THREE.BufferGeometry(); trailGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(MAXT * 3), 3)); trailGeo.setDrawRange(0, 0);
const trail = new THREE.Line(trailGeo, new THREE.LineBasicMaterial({ color: 0x36f1cd, transparent: true, opacity: .9 }));
scene.add(trail);

/* next maneuver beacon */
const beacon = new THREE.Group(); scene.add(beacon); beacon.visible = false;
const bBeamM = beamMat(0xffffff, 1);
const bBeam = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 32, 1, true), bBeamM);
const bRing = new THREE.Mesh(new THREE.RingGeometry(.8, 1, 64), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }));
bRing.rotation.x = -Math.PI / 2; bRing.position.y = .6;
const bRing2 = bRing.clone(); bRing2.material = bRing.material.clone();
beacon.add(bBeam, bRing, bRing2);

/* particles burst */
const bursts = [];
function burst(x, z, color) {
  const n = 160, pos = new Float32Array(n * 3), vel = [];
  for (let i = 0; i < n; i++) { const a = Math.random() * 6.283, e = Math.random() * 1.2 + .2, s = 30 + Math.random() * 70; vel.push([Math.cos(a) * Math.cos(e) * s, Math.sin(e) * s * 1.4, Math.sin(a) * Math.cos(e) * s]); pos[i * 3] = x; pos[i * 3 + 1] = 2; pos[i * 3 + 2] = z; }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const m = new THREE.PointsMaterial({ color, size: 6, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, map: radialTex('rgba(255,255,255,1)', 'rgba(255,255,255,0)') });
  const p = new THREE.Points(g, m); scene.add(p); bursts.push({ p, vel, t: 0 });
}

/* ---------------- building a route in 3D ---------------- */
function ribbonGeo(pts, isL) {
  const n = pts.length, pos = new Float32Array(n * 2 * 3), nn = new Float32Array(n * 2 * 2), ad = new Float32Array(n * 2), as = new Float32Array(n * 2), al = new Float32Array(n * 2), idx = [];
  for (let i = 0; i < n; i++) {
    const p = pts[i], a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
    let d1x = p.x - a.x, d1z = p.z - a.z, d2x = b.x - p.x, d2z = b.z - p.z;
    const l1 = Math.hypot(d1x, d1z) || 1, l2 = Math.hypot(d2x, d2z) || 1;
    d1x /= l1; d1z /= l1; d2x /= l2; d2z /= l2;
    if (i === 0) { d1x = d2x; d1z = d2z; } if (i === n - 1) { d2x = d1x; d2z = d1z; }
    let tx = d1x + d2x, tz = d1z + d2z, tl = Math.hypot(tx, tz), sc = 1;
    if (tl < 1e-3) { tx = d1x; tz = d1z; tl = 1; } else { tx /= tl; tz /= tl; sc = 1 / Math.max(.45, tx * d1x + tz * d1z); }
    const nx = -tz * sc, nz = tx * sc;
    for (let s = 0; s < 2; s++) {
      const k = i * 2 + s;
      pos[k * 3] = p.x; pos[k * 3 + 1] = isL ? .8 : .5; pos[k * 3 + 2] = p.z;
      nn[k * 2] = nx; nn[k * 2 + 1] = nz; ad[k] = p.d; as[k] = s ? 1 : -1; al[k] = isL ? 1 : 0;
    }
    if (i < n - 1) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('aN', new THREE.BufferAttribute(nn, 2));
  g.setAttribute('aD', new THREE.BufferAttribute(ad, 1)); g.setAttribute('aS', new THREE.BufferAttribute(as, 1)); g.setAttribute('aL', new THREE.BufferAttribute(al, 1));
  g.setIndex(idx); g.computeBoundingSphere(); g.boundingSphere.radius += 400; return g;
}
function wallGeo(pts) {
  const n = pts.length, pos = new Float32Array(n * 6), ad = new Float32Array(n * 2), ah = new Float32Array(n * 2), idx = [];
  pts.forEach((p, i) => { pos.set([p.x, 0, p.z, p.x, 1, p.z], i * 6); ad[i * 2] = ad[i * 2 + 1] = p.d; ah[i * 2] = 0; ah[i * 2 + 1] = 1; if (i < n - 1) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2); });
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('aD', new THREE.BufferAttribute(ad, 1)); g.setAttribute('aH', new THREE.BufferAttribute(ah, 1)); g.setIndex(idx);
  g.computeBoundingSphere(); g.boundingSphere.radius += 300; return g;
}
function slice(d0, d1) {
  const out = [{ ...Nav.pointAt(route, d0), d: d0 }];
  for (const p of route.P) if (p.d > d0 && p.d < d1) out.push(p);
  out.push({ ...Nav.pointAt(route, d1), d: d1 }); return out;
}
const letterSprites = [], uRings = [];
function buildRouteScene() {
  if (routeGroup) { world.remove(routeGroup); routeGroup.traverse(o => { o.geometry && o.geometry.dispose(); }); }
  letterSprites.length = 0; uRings.length = 0;
  routeGroup = new THREE.Group(); world.add(routeGroup);
  for (const part of route.parts) {
    const pts = slice(part.d0, part.d1), isL = part.kind !== 'connector';
    const rg = ribbonGeo(pts, isL);
    const glow = new THREE.Mesh(rg, glowMat); glow.renderOrder = 1; routeGroup.add(glow);
    const core = new THREE.Mesh(rg, ribbonMat); core.renderOrder = 2; routeGroup.add(core);
    if (isL) { const w = new THREE.Mesh(wallGeo(pts), wallMat); w.renderOrder = 3; routeGroup.add(w); }
  }
  // floating letters
  for (const part of route.letters) {
    const pts = slice(part.d0, part.d1); let cx = 0, cz = 0, mx = -1e9, mnz = 1e9, mxz = -1e9, mnx = 1e9;
    pts.forEach(p => { cx += p.x; cz += p.z; mnz = Math.min(mnz, p.z); mxz = Math.max(mxz, p.z); mnx = Math.min(mnx, p.x); mx = Math.max(mx, p.x); });
    const sp = textSprite(part.letter, { size: 220, color: '#fff' });
    const size = Math.max(140, (mxz - mnz) * .55);
    sp.position.set((mnx + mx) / 2, size * 1.3, (mnz + mxz) / 2);
    sp.scale.set(size * sp.userData.aspect, size, 1); sp.userData.base = sp.position.y; sp.userData.size = size;
    routeGroup.add(sp); letterSprites.push(sp);
  }
  // start / finish pills
  const s0 = route.at(0), s1 = route.at(route.total);
  for (const [txt, p, col] of [['START', s0, 'rgba(54,241,205,.95)'], ['FINISH', s1, 'rgba(255,90,31,.95)']]) {
    const sp = textSprite(txt, { size: 90, pill: col, color: '#06120f', glow: 'rgba(0,0,0,0)' });
    sp.position.set(p.x, 60, p.z); sp.userData.pin = 1; sp.userData.aspect2 = sp.userData.aspect; routeGroup.add(sp); letterSprites.push(sp);
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 12, 1, true), beamMat(txt === 'START' ? 0x36f1cd : 0xff5a1f, 1.4));
    pole.position.set(p.x, 0, p.z); pole.userData.pole = 1; routeGroup.add(pole); letterSprites.push(pole);
  }
  // turnaround rings
  for (const m of route.maneuvers) if (m.type === 'uturn') {
    const r = new THREE.Mesh(new THREE.RingGeometry(.7, 1, 48), new THREE.MeshBasicMaterial({ color: 0x9ff8e8, transparent: true, opacity: .9, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }));
    r.rotation.x = -Math.PI / 2; r.position.set(m.x, 1.2, m.z); routeGroup.add(r); uRings.push(r);
  }
  // bounds
  let mnx = 1e9, mxx = -1e9, mnz = 1e9, mxz = -1e9;
  route.P.forEach(p => { mnx = Math.min(mnx, p.x); mxx = Math.max(mxx, p.x); mnz = Math.min(mnz, p.z); mxz = Math.max(mxz, p.z); });
  route.box = { cx: (mnx + mxx) / 2, cz: (mnz + mxz) / 2, r: Math.max(300, Math.hypot(mxx - mnx, mxz - mnz) / 2), hx: Math.max(250, (mxx - mnx) / 2), hz: Math.max(250, (mxz - mnz) / 2) };
  // letters-only box (for overview of the word)
  if (route.letters.length) {
    let a = 1e9, b = -1e9, c = 1e9, d = -1e9;
    route.letters.forEach(l => slice(l.d0, l.d1).forEach(p => { a = Math.min(a, p.x); b = Math.max(b, p.x); c = Math.min(c, p.z); d = Math.max(d, p.z); }));
    route.wordBox = { cx: (a + b) / 2, cz: (c + d) / 2, r: Math.max(300, Math.hypot(b - a, d - c) / 2), hx: Math.max(250, (b - a) / 2), hz: Math.max(250, (d - c) / 2) };
  } else route.wordBox = route.box;
  grid.position.x = Math.round(route.box.cx / 100) * 100; grid.position.z = Math.round(route.box.cz / 100) * 100;
  buildMap();
}

/* base map: neon road network (bundled for JEBA) or street tiles */
function buildMap() {
  if (mapGroup) { scene.remove(mapGroup); mapGroup.traverse(o => o.geometry && o.geometry.dispose()); mapGroup = null; }
  if (tileGroup) { scene.remove(tileGroup); tileGroup.traverse(o => { o.geometry && o.geometry.dispose(); o.material && o.material.map && o.material.map.dispose(); }); tileGroup = null; }
  grid.visible = S.mapStyle !== 'tiles';
  if (S.mapStyle === 'roads' && base && base.roads) {
    const COL = { motorway: [.22, .45, .95], trunk: [.22, .45, .95], secondary: [.18, .36, .72], tertiary: [.16, .31, .6], residential: [.1, .2, .37], living_street: [.09, .17, .3], unclassified: [.09, .17, .3] };
    const pos = [], col = [];
    for (const [cls, lines] of base.roads) {
      const c = COL[cls] || [.08, .15, .27];
      for (const line of lines) for (let i = 0; i < line.length - 1; i++) {
        const [x1, z1] = route.proj.fwd(line[i][1], line[i][0]), [x2, z2] = route.proj.fwd(line[i + 1][1], line[i + 1][0]);
        pos.push(x1, .1, z1, x2, .1, z2); col.push(...c, ...c);
      }
    }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    mapGroup = new THREE.Group(); mapGroup.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: .95 })));
    scene.add(mapGroup);
  } else if (S.mapStyle === 'tiles') loadTiles();
}
function loadTiles() {
  // CARTO dark basemap (OpenStreetMap data). Loads where the page is allowed to fetch images; quietly skipped otherwise.
  const b = route.box, [la, lo] = route.proj.inv(b.cx, b.cz), r = b.r * 1.5;
  const [la1, lo1] = route.proj.inv(b.cx - r, b.cz + r), [la2, lo2] = route.proj.inv(b.cx + r, b.cz - r);
  const tx = (lon, z) => (lon + 180) / 360 * 2 ** z, ty = (lat, z) => (1 - Math.log(Math.tan(lat * D2R) + 1 / Math.cos(lat * D2R)) / Math.PI) / 2 * 2 ** z;
  let z = 17; while (z > 10 && (Math.ceil(tx(lo2, z)) - Math.floor(tx(lo1, z))) * (Math.ceil(ty(la1, z)) - Math.floor(ty(la2, z))) > 100) z--;
  const x0 = Math.floor(tx(lo1, z)), x1 = Math.floor(tx(lo2, z)), y0 = Math.floor(ty(la2, z)), y1 = Math.floor(ty(la1, z));
  const lonOf = x => x / 2 ** z * 360 - 180, latOf = y => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / 2 ** z))) / D2R;
  tileGroup = new THREE.Group(); scene.add(tileGroup);
  let failed = 0, ok = 0; const grp = tileGroup;
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
    const img = new Image(); img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (grp !== tileGroup) return; ok++;
      const [ax, az] = route.proj.fwd(latOf(y), lonOf(x)), [bx, bz] = route.proj.fwd(latOf(y + 1), lonOf(x + 1));
      const t = new THREE.Texture(img); t.needsUpdate = true; t.anisotropy = 4;
      const m = new THREE.Mesh(new THREE.PlaneGeometry(bx - ax, bz - az), new THREE.MeshBasicMaterial({ map: t, color: 0xb8c6e0 }));
      m.rotation.x = -Math.PI / 2; m.position.set((ax + bx) / 2, -.2, (az + bz) / 2); grp.add(m);
    };
    img.onerror = () => { failed++; if (failed === 1 && !ok) toastMsg('Street tiles cannot load here', 'Showing the neon road map instead'); };
    img.src = `https://${'abcd'[(x + y) % 4]}.basemaps.cartocdn.com/dark_all/${z}/${x}/${y}${devicePixelRatio > 1.5 ? '@2x' : ''}.png`;
  }
}

/* ---------------- camera ---------------- */
const cam = { tx: 0, tz: 0, yaw: 0, pitch: 55, dist: 3000 };
const goal = { ...cam };
let followDist = 330, followPitch = 38;
function setCamMode(m) {
  S.cam = m;
  $('camTxt').textContent = { follow: '3D', overview: 'Word', top: '2D', free: '3D' }[m];
  $('recenter').hidden = m !== 'free' || S.mode !== 'run';
}
// the part of the screen not covered by panels; the scene is centred there
const VO = { dx: 0, dy: 0, vw: 1, vh: 1, tdx: 0, tdy: 0 };
function measureView() {
  const w = innerWidth, h = innerHeight; let top = 0, bottom = h, left = 0, right = w;
  if (S.mode === 'intro') { const r = $('intro').getBoundingClientRect(); if (w < 900) bottom = Math.max(h * .3, r.top); else left = r.right; }
  else if (!$('hud').hidden) { const a = $('turn').getBoundingClientRect(), b = $('panel').getBoundingClientRect(); if (w < 900) { top = a.bottom; bottom = Math.max(top + 120, b.top); } else right = Math.min(a.left, b.left); }
  if (!$('hud').hidden) {
    const tb = Math.round($('turn').getBoundingClientRect().bottom), bn = $('banner');
    document.documentElement.style.setProperty('--tb', tb + 'px');
    document.documentElement.style.setProperty('--fb', (bn.hidden || w >= 900 ? tb : Math.round(bn.getBoundingClientRect().bottom)) + 'px');
  }
  VO.tdx = w / 2 - (left + right) / 2; VO.tdy = h / 2 - (top + bottom) / 2; VO.vw = (right - left) / h; VO.vh = (bottom - top) / h;
}
addEventListener('resize', measureView);
function fitBox(b, pitch) {
  const tv = Math.tan(camera.fov / 2 * D2R);
  return Math.max(b.hx / (tv * VO.vw), b.hz * Math.sin(pitch * D2R) / (tv * VO.vh), 300) * 1.12;
}
function fitDist(r) { return fitBox({ hx: r, hz: r }, 60); }
function updateGoal(t) {
  if (S.cam === 'free') return;
  if (S.cam === 'follow' && runner.visible) {
    goal.tx = rPos.x; goal.tz = rPos.z; goal.yaw = S.heading ?? goal.yaw; goal.pitch = followPitch; goal.dist = followDist;
  } else if (S.cam === 'top') {
    const b = S.mode === 'run' && runner.visible ? { cx: rPos.x, cz: rPos.z, r: 450 } : route.box;
    goal.tx = b.cx; goal.tz = b.cz; goal.yaw = 0; goal.pitch = 88.5; goal.dist = S.mode === 'run' && runner.visible ? fitDist(450) : fitBox(b, 88.5);
  } else {
    const b = route.wordBox; goal.tx = b.cx; goal.tz = b.cz; goal.pitch = 50; goal.dist = fitBox(b, 50);
    goal.yaw = RM ? 0 : Math.sin(t * .00006) * 28;
  }
}
function stepCam(dt) {
  const k = 1 - Math.exp(-dt * (S.cam === 'free' ? 14 : 2.6));
  cam.tx += (goal.tx - cam.tx) * k; cam.tz += (goal.tz - cam.tz) * k;
  cam.yaw += Nav.wrap(goal.yaw - cam.yaw) * k; cam.pitch += (goal.pitch - cam.pitch) * k;
  cam.dist *= Math.exp(Math.log(goal.dist / cam.dist) * k);
  const p = clamp(cam.pitch, 8, 88.5) * D2R, y = cam.yaw * D2R, fx = Math.sin(y), fz = -Math.cos(y);
  const ahead = S.cam === 'follow' ? cam.dist * .18 : 0;
  const lx = cam.tx + fx * ahead, lz = cam.tz + fz * ahead;
  camera.position.set(lx - fx * Math.cos(p) * cam.dist, Math.sin(p) * cam.dist, lz - fz * Math.cos(p) * cam.dist);
  camera.lookAt(lx, 0, lz);
  VO.dx += (VO.tdx - VO.dx) * k; VO.dy += (VO.tdy - VO.dy) * k;
  camera.setViewOffset(innerWidth, innerHeight, VO.dx, VO.dy, innerWidth, innerHeight);
  U.uFogD.value = .32 / cam.dist; scene.fog.density = U.uFogD.value;
  U.uW.value = clamp(cam.dist * .016, 5, 120);
  U.uH.value = clamp(cam.dist * .035, 14, 260);
}

/* gestures: one finger pans, two fingers zoom/rotate/tilt, wheel zooms */
const ptrs = new Map(); let gPrev = null;
function gestureStart() { if (S.cam !== 'free') { S.camPrev = S.cam; Object.assign(goal, cam); setCamMode('free'); } S.lastTouch = performance.now(); }
canvas.addEventListener('pointerdown', e => { canvas.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY }); gPrev = null; });
canvas.addEventListener('pointermove', e => {
  if (!ptrs.has(e.pointerId)) return;
  const prev = ptrs.get(e.pointerId); ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (ptrs.size === 1) {
    const dx = e.clientX - prev.x, dy = e.clientY - prev.y; if (Math.abs(dx) + Math.abs(dy) < 1) return;
    gestureStart();
    if (e.buttons === 2 || e.ctrlKey || e.shiftKey) { goal.yaw -= dx * .3; goal.pitch = clamp(goal.pitch + dy * .25, 12, 88.5); return; }
    const s = goal.dist / innerHeight * 1.5, y = goal.yaw * D2R, c = Math.cos(y), sn = Math.sin(y);
    const pf = Math.max(.35, Math.sin(clamp(goal.pitch, 10, 89) * D2R));
    goal.tx -= (dx * c - dy * sn / pf) * s; goal.tz -= (dx * sn + dy * c / pf) * s;
  } else if (ptrs.size === 2) {
    const [a, b] = [...ptrs.values()], cur = { mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y), an: Math.atan2(b.y - a.y, b.x - a.x) };
    if (gPrev) {
      if (S.cam === 'follow') { followDist = clamp(followDist * gPrev.d / cur.d, 90, 3000); }
      else { gestureStart(); goal.dist = clamp(goal.dist * gPrev.d / cur.d, 80, 40000); goal.yaw -= Nav.wrap((cur.an - gPrev.an) / D2R); goal.pitch = clamp(goal.pitch + (cur.my - gPrev.my) * .3, 12, 88.5); }
    }
    gPrev = cur;
  }
});
const pUp = e => { ptrs.delete(e.pointerId); gPrev = null; };
canvas.addEventListener('pointerup', pUp); canvas.addEventListener('pointercancel', pUp);
canvas.addEventListener('contextmenu', e => e.preventDefault());
canvas.addEventListener('wheel', e => {
  e.preventDefault(); const f = Math.exp(e.deltaY * .0015);
  if (S.cam === 'follow') followDist = clamp(followDist * f, 90, 3000); else { gestureStart(); goal.dist = clamp(goal.dist * f, 80, 40000); }
}, { passive: false });

/* ---------------- live position ---------------- */
const rPos = { x: 0, z: 0 }, rTarget = { x: 0, z: 0 };
S.heading = 0;

function onFix(f) {
  // f: {lat, lon, acc, t, x?, z?}
  const [x, z] = f.x != null ? [f.x, f.z] : route.proj.fwd(f.lat, f.lon);
  const fix = { x, z, acc: f.acc || 10, t: f.t || Date.now() };
  const first = !runner.visible;
  S.fix = fix; rTarget.x = x; rTarget.z = z;
  if (first) { rPos.x = x; rPos.z = z; runner.visible = true; }
  gpsBadge(fix.acc);
  if (fix.acc > 60 && S.src === 'gps') { S.gpsMsg = true; setBanner('Weak GPS signal (±' + Math.round(fix.acc) + ' m). Waiting for a better fix…', 'info'); return; }
  // speed/pace from the last 30 s of fixes
  S.fixes.push(fix); while (S.fixes.length > 2 && fix.t - S.fixes[0].t > 30000) S.fixes.shift();
  if (!S.started) { preStart(fix); return; }
  if (S.paused || S.finished) return;
  addTrail(x, z, f);
  const r = S.tracker.update(x, z, fix.acc);
  S.prog = S.tracker.prog; S.off = r.off; S.rejoin = r.rejoin;
  for (const ev of r.ev) handleEvent(ev);
  U.uProg.value = S.prog;
  if (!S.off) S.heading = Nav.headingAround(route, S.prog + 12, 12);
  else if (S.rejoin) S.heading = Nav.bearing(x, z, S.rejoin.x, S.rejoin.z);
  cues();
  saveRun();
}

function preStart(fix) {
  const target = route.at(S.startD), d = Math.hypot(fix.x - target.x, fix.z - target.z);
  const near = d <= Math.max(35, Math.min(60, fix.acc * 1.2));
  S.heading = near ? Nav.headingAround(route, S.startD + 15, 12) : Nav.bearing(fix.x, fix.z, target.x, target.z);
  showGuide(fix, target, !near);
  if (near) { beginRun(); return; }
  const [dv, du] = fmtD(d);
  setTurn({ icon: 'go', dist: dv, unit: du, text: 'Go to the start', road: startLabel(), next: 'Head ' + Nav.compass(S.heading) });
  if (!S.said.goStart) { S.said.goStart = 1; say(`The start is ${du === 'km' ? dv + ' kilometers' : dv + ' meters'} to the ${Nav.compass(S.heading)}. The run begins when you get there.`); }
  setWhere('Not started', startLabel());
}
function startLabel() { if (S.startD <= 0) return route.start; const p = route.parts.find(p => Math.abs(p.d0 - S.startD) < 1); return p && p.letter ? 'Start of letter ' + p.letter : 'Start point'; }
function beginRun() {
  S.started = true; S.t0 = Date.now(); S.tPaused = 0;
  S.tracker = new Nav.Tracker(route, S.startD); S.tracker.locked = true;
  S.prog = S.startD; U.uProg.value = S.prog;
  // mark cues behind the start as already said
  route.maneuvers.forEach(m => { if (m.d <= S.startD + 2 && !(m.type === 'letter-start' && Math.abs(m.d - S.startD) < 2)) S.said[m.id] = 3; });
  showGuide(null);
  const first = route.maneuvers.find(m => m.d > S.startD + 2 && cue(m));
  const st = route.stepAt ? route.stepAt(S.startD + 5) : null;
  const dir = Nav.compass(Nav.headingAround(route, S.startD + 15, 12));
  say(`You're at the start. Head ${dir}${st && st.en !== 'unnamed lane' ? ' on ' + st.en : ''}. Go!`);
  flashCard(); vibrate([80, 60, 80]);
  if (S.src === 'gps') clearBanner();
  saveRun();
  if (first) cues();
}

function handleEvent(ev) {
  if (ev.type === 'off') { vibrate([300, 120, 300]); sayOnce('off', 'You are off the route. Follow the red line back.', 25000); }
  if (ev.type === 'back-on') { clearBanner(); say('Back on route.'); }
  if (ev.type === 'short-turn') {
    clearTimeout(S.bannerT); S.bannerT = setTimeout(() => { if (!S.off) clearBanner(); }, 15000);
    setBanner(`You turned back about ${ev.by} m before the end of that stroke. Go back to the marked ring if you can, so the line is not short on the map.`);
    sayOnce('short' + ev.m.id, 'You turned back early. Go back to the end of the stroke if you can.', 0);
    vibrate([200, 100, 200, 100, 200]);
  }
}

/* the cue engine: next maneuver, voice timing, letter progress */
const cue = m => m.type !== 'letter-end' && !m.merged;
function nextManeuver(after) { return route.maneuvers.find(m => m.d > after && cue(m)); }
function cues() {
  const p = S.prog;
  // letter-end and finish celebrations
  for (const m of route.maneuvers) {
    if (m.d > p + 15) break;
    if (m.d > p + 4 && m.type !== 'finish') continue;
    if ((m.type === 'letter-end' || m.type === 'finish') && !S.said[m.id] && m.d > S.startD + 2) {
      S.said[m.id] = 3;
      if (m.type === 'letter-end') {
        const left = route.letters.filter(l => l.d1 > m.d + 1).length;
        celebrate(m.letter, left ? `Letter ${m.letter} done · ${left} to go` : `Letter ${m.letter} done`);
        burst(m.x, m.z, 0xffd28a); vibrate([100, 50, 100, 50, 300]);
        say(`Letter ${m.letter} done!` + (left ? ` ${left} to go.` : ''));
      }
      if (m.type === 'finish') return finishRun();
    }
  }
  if (S.off) {
    const rj = S.rejoin, f = S.fix;
    const d = rj ? Math.round(rj.d) : 0, dir = rj && f ? Nav.compass(Nav.bearing(f.x, f.z, rj.x, rj.z)) : '';
    setTurn({ icon: 'off', dist: String(d), unit: 'm', text: 'Off route', road: 'Rejoin to the ' + dir, next: '' });
    setBanner(`You are ${d} m off the route. Follow the red line back to the ${dir}.`);
    if (rj && f) showGuide(f, rj, true);
    setWhereFromProg(); return;
  }
  showGuide(null);
  const m = nextManeuver(p + 3);
  if (!m) return;
  const dist = m.d - p, [dv, du] = fmtD(dist);
  const after = route.maneuvers.find(n => n.d > m.d + 1 && cue(n));
  const thenTxt = after && after.d - m.d < 150 ? 'Then ' + shortText(after).toLowerCase() : '';
  setTurn({ icon: m, dist: dv, unit: du, text: longText(m), road: roadText(m), next: thenTxt });
  placeBeacon(m);
  // voice stages: 2 = "in 100 m", 3 = "now"
  const st = S.said[m.id] || 0, gapBefore = m.d - (route.maneuvers.filter(n => n.d < m.d - 1 && cue(n)).pop()?.d ?? -1e9);
  const nearAt = m.type === 'uturn' ? 70 : 120;
  if (st < 2 && dist <= nearAt && dist > 30 && gapBefore > 60) {
    S.said[m.id] = 2;
    say(`In ${Math.round(dist / 10) * 10} meters, ${spoken(m)}${thenTxt ? '. ' + thenTxt : ''}.`);
  }
  if (st < 3 && dist <= (m.type === 'uturn' ? 12 : 22)) {
    S.said[m.id] = 3;
    say(nowText(m) + (thenTxt && after.d - m.d < 60 ? '. ' + thenTxt : ''));
    vibrate(m.type === 'uturn' ? [400, 100, 400] : [250]); flashCard();
  }
  setWhereFromProg();
}
const enName = r => r && r !== 'unnamed lane' && /^[\x00-\x7F–]+$/.test(r) ? r : '';
function shortText(m) {
  if (m.type === 'letter-start') return 'Start letter ' + m.letter;
  if (m.type === 'finish') return 'Finish';
  return m.text;
}
function longText(m) {
  if (m.type === 'letter-start') return `Start letter ${m.letter} · ` + (m.turn ? (m.turn.type === 'uturn' ? 'turn around' : m.turn.text.toLowerCase()) : 'head ' + m.dir);
  if (m.type === 'finish') return route.letters.length ? 'Finish · last stroke' : 'Finish';
  if (m.type === 'uturn') return 'Turn around at the ring';
  const n = enName(m.road);
  return m.text + (n ? ' onto ' + n : m.road === 'unnamed lane' ? ' into the lane' : '');
}
function roadText(m) {
  if (m.type === 'uturn') return 'Run right to the end first';
  if (m.type === 'letter-start') return (m.turn && m.turn.type === 'uturn' ? 'Run to the ring, turn, ' : '') + 'head ' + m.dir + ' · keep recording';
  if (m.type === 'finish') return route.finish;
  const n = enName(m.road), bits = [];
  if (m.roadLocal) bits.push(m.roadLocal); else if (m.road && !n) bits.push(m.road === 'unnamed lane' ? 'Unnamed lane' : m.road);
  if (m.area) bits.push(m.area);
  bits.push('heading ' + m.dir);
  return bits.join(' · ');
}
function spoken(m) {
  if (m.type === 'letter-start') return (m.turn ? spoken(m.turn) + '. ' : '') + `Letter ${m.letter} starts there. Then head ${m.dir}`;
  if (m.type === 'finish') return 'you finish';
  if (m.type === 'uturn') return 'turn around. Run all the way to the end first';
  const n = enName(m.road);
  return m.text.toLowerCase() + (n ? ' onto ' + n : '');
}
function nowText(m) {
  if (m.type === 'letter-start') return (m.turn ? nowText(m.turn) + '. ' : '') + `Letter ${m.letter} starts now. Head ${m.dir}`;
  if (m.type === 'finish') return 'Almost there';
  if (m.type === 'uturn') return 'Turn around now';
  return m.text + ' now';
}
function setWhereFromProg() {
  const p = S.prog, part = route.parts.find(q => p >= q.d0 - .1 && p < q.d1) || route.parts[route.parts.length - 1];
  const pct = Math.round((p - part.d0) / (part.d1 - part.d0) * 100);
  const lbl = part.kind === 'letter' ? `Letter ${part.letter} · ${clamp(pct, 0, 100)}%` : part.kind === 'connector' ? (route.letters.some(l => l.d0 >= part.d1 - 1) ? 'Link to letter ' + (route.letters.find(l => l.d0 >= part.d1 - 1).letter) : 'Link') : `${Math.round(p / route.total * 100)}% of the route`;
  const st = route.stepAt && route.stepAt(p);
  setWhere(lbl, st ? (st.en === 'unnamed lane' ? 'Unnamed lane' : st.en) + (st.area ? ' · ' + st.area : '') : '');
}

/* ---------------- HUD ---------------- */
function arrowSvg(m) {
  if (m === 'go') return '<svg viewBox="0 0 60 60" fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"><circle cx="30" cy="30" r="22" stroke-width="4"/><path d="M30 42V18M20 28l10-10 10 10"/></svg>';
  if (m === 'off') return '<svg viewBox="0 0 60 60" fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round"><path d="M30 14v20"/><circle cx="30" cy="45" r="2" fill="currentColor"/></svg>';
  if (m.type === 'letter-start') return '<b>' + esc(m.letter) + '</b>';
  if (m.type === 'finish') return '<svg viewBox="0 0 60 60" fill="currentColor"><path d="M16 8h4v46h-4z"/><path d="M20 10h28l-6 9 6 9H20z"/></svg>';
  if (m.type === 'uturn') {
    const f = m.side === 'right' ? 1 : -1;
    return `<svg viewBox="0 0 60 60" fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"><path d="M${30 - 9 * f} 52V24a${9} ${9} 0 0 1 ${18 * f} 0v18"/><path d="M${30 + 9 * f - 8} 34l8 9 8-9"/></svg>`;
  }
  const a = clamp(m.ang, -120, 120) * D2R, ex = 30 + Math.sin(a) * 20, ey = 26 - Math.cos(a) * 20;
  const hx = Math.sin(a), hy = -Math.cos(a), px = -hy, py = hx;
  return `<svg viewBox="0 0 60 60" fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"><path d="M30 54V30Q30 26 ${30 + Math.sin(a) * 4} ${26 - Math.cos(a) * 4}L${ex} ${ey}"/><path d="M${ex - hx * 10 + px * 8} ${ey - hy * 10 + py * 8}L${ex} ${ey}L${ex - hx * 10 - px * 8} ${ey - hy * 10 - py * 8}"/></svg>`;
}
let lastIconKey = '';
function setTurn(o) {
  const key = typeof o.icon === 'string' ? o.icon : o.icon.type + o.icon.id;
  const ic = $('ticon');
  if (key !== lastIconKey) {
    lastIconKey = key;
    ic.innerHTML = arrowSvg(o.icon);
    ic.className = typeof o.icon === 'string' ? (o.icon === 'off' ? 'off' : '') : o.icon.type === 'uturn' ? 'U' : (o.icon.type === 'letter-start' || o.icon.type === 'finish') ? 'L' : '';
    ic.animate && !RM && ic.animate([{ transform: 'rotateY(90deg) scale(.7)' }, { transform: 'none' }], { duration: 450, easing: 'cubic-bezier(.3,1.5,.5,1)' });
  }
  $('tdist').innerHTML = esc(o.dist) + '<small>' + esc(o.unit) + '</small>';
  $('ttext').textContent = o.text; $('troadN').textContent = o.road || ''; $('tnext').textContent = o.next || '';
}
function flashCard() { const t = $('turn'); t.classList.remove('flash'); void t.offsetWidth; t.classList.add('flash'); }
function setBanner(txt, cls) { const b = $('banner'); b.textContent = txt; b.className = cls || ''; b.hidden = false; }
function clearBanner() { $('banner').hidden = true; }
function setWhere(a, b) { $('whereA').innerHTML = '<b>' + esc(a) + '</b>'; $('whereB').textContent = b || ''; }
function gpsBadge(acc) {
  const g = $('gpsdot'); g.className = 'glass ' + (S.src !== 'gps' ? 'ok' : acc <= 20 ? 'ok' : acc <= 45 ? 'weak' : 'bad');
  $('gpsTxt').textContent = S.src === 'gps' ? 'GPS ±' + Math.round(acc) + ' m' : S.src === 'fly' ? 'Fly-through' : 'Simulated';
}
function buildBar() {
  $('pbar').innerHTML = route.parts.map(p => `<i class="${p.kind === 'connector' ? '' : 'L'}" style="flex:${(p.d1 - p.d0).toFixed(0)}"><u></u>${p.letter ? '<em>' + esc(p.letter) + '</em>' : ''}</i>`).join('');
}
function updateBar() {
  const us = $('pbar').querySelectorAll('u');
  route.parts.forEach((p, i) => { us[i].style.width = clamp((S.prog - p.d0) / (p.d1 - p.d0) * 100, 0, 100) + '%'; });
}
function updateStats() {
  if (!S.started) return;
  const el = ((S.paused ? S.pauseAt : Date.now()) - S.t0 - S.tPaused) / 1000 * (S.src === 'gps' ? 1 : S.simMult);
  const doneM = S.prog - S.startD;
  $('sDone').textContent = km(Math.max(0, doneM)); $('sLeft').textContent = km(route.total - S.prog);
  $('sTime').textContent = fmtT(el);
  let pace = NaN; const F = S.fixes;
  if (F.length > 3) { let d = 0; for (let i = 1; i < F.length; i++) d += Math.hypot(F[i].x - F[i - 1].x, F[i].z - F[i - 1].z); const dt = (F[F.length - 1].t - F[0].t) / 1000; if (d > 15) pace = dt / d * 1000; }
  $('sPace').textContent = fmtPace(S.src === 'gps' ? pace : pace * S.simMult);
  updateBar();
}
function celebrate(big, small) {
  const t = $('toast'); $('toastB').textContent = big; $('toastS').textContent = small; t.classList.add('on');
  clearTimeout(celebrate.h); celebrate.h = setTimeout(() => t.classList.remove('on'), 2600);
}
function toastMsg(a, b) { celebrate('', a + (b ? '. ' + b : '')); }

/* voice + haptics */
function say(text) {
  if (!S.voice || !('speechSynthesis' in window)) return;
  try { speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(text); u.lang = 'en-US'; u.rate = 1.02; speechSynthesis.speak(u); } catch (e) {}
}
function sayOnce(key, text, every) { const now = Date.now(); if (S.lastSay[key] && (!every || now - S.lastSay[key] < every)) return; S.lastSay[key] = now; say(text); }
function vibrate(p) { try { navigator.vibrate && navigator.vibrate(p); } catch (e) {} }

/* beacon at the next maneuver + guide line */
function placeBeacon(m) {
  beacon.visible = true; beacon.position.set(m.x, 0, m.z);
  const c = m.type === 'uturn' ? 0x36f1cd : (m.type === 'letter-start' || m.type === 'finish') ? 0xff7a3d : 0xffffff;
  bBeamM.uniforms.uC.value.setHex(c); bRing.material.color.setHex(c); bRing2.material.color.setHex(c);
}
function showGuide(f, t, on) {
  if (!f || !on) { guide.visible = false; return; }
  const a = guideGeo.attributes.position.array; a.set([f.x, 3, f.z, t.x, 3, t.z]); guideGeo.attributes.position.needsUpdate = true;
  guide.computeLineDistances(); guide.visible = true;
}
let trailN = 0;
function addTrail(x, z, f) {
  if (trailN >= MAXT) return;
  const last = S.track[S.track.length - 1];
  if (last && Math.hypot(last.x - x, last.z - z) < 3) return;
  const [lat, lon] = f.lat != null ? [f.lat, f.lon] : route.proj.inv(x, z);
  S.track.push({ x, z, lat: +lat.toFixed(6), lon: +lon.toFixed(6), t: f.t || Date.now() });
  trailGeo.attributes.position.array.set([x, 1.5, z], trailN * 3); trailN++;
  trailGeo.setDrawRange(0, trailN); trailGeo.attributes.position.needsUpdate = true;
}
function resetTrail() { trailN = 0; S.track = []; trailGeo.setDrawRange(0, 0); }

/* ---------------- sources: GPS, simulation, fly-through ---------------- */
function startGPS() {
  const w = $('gpsWarn');
  if (!('geolocation' in navigator)) { w.textContent = 'This browser has no GPS access. Try Chrome or Safari on your phone.'; w.hidden = false; return false; }
  if (!window.isSecureContext) { w.textContent = 'GPS needs a secure (https) link. Open the hosted link of this page on your phone.'; w.hidden = false; return false; }
  S.watch = navigator.geolocation.watchPosition(
    p => { if (S.gpsMsg) { S.gpsMsg = false; clearBanner(); } onFix({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, t: p.timestamp }); },
    err => {
      if (err.code === 1) {
        stopSources(); exitRun(true);
        w.innerHTML = 'Location was blocked. Allow location for this site in your browser settings, then tap Start again.' + (window.top !== window.self ? '<br><br>This preview runs inside a frame that cannot read GPS. Open the hosted link of this page on your phone to run with live GPS, or try <b>Simulate</b> here.' : '');
        w.hidden = false;
      } else if (!S.fix || Date.now() - S.fix.t > 15000) S.gpsMsg = true, setBanner(err.code === 3 ? 'Still looking for GPS… stand in the open for a moment.' : 'GPS is not available right now.', 'info');
    },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  return true;
}
let simTimer = null, simD = 0;
function startSim(fly) {
  simD = Math.max(0, S.startD - (fly ? 0 : 120));
  const gauss = () => (Math.random() + Math.random() + Math.random() - 1.5) * 2;
  // a simulated runner starts ~120 m from the start, to show the "go to start" guide
  let pre = fly ? 0 : 6;
  const st = route.at(S.startD), off = { x: st.x - 90, z: st.z + 70 };
  const tick = () => {
    if (S.paused) return;
    const dt = .25 * S.simMult, speed = fly ? 3 : 2.9 + Math.sin(Date.now() / 7000) * .25;
    if (pre > 0) { pre -= dt / 4; const k = clamp(1 - pre / 6, 0, 1); onFix({ x: off.x + (st.x - off.x) * k, z: off.z + (st.z - off.z) * k, acc: 6, t: Date.now() }); return; }
    simD = Math.min(route.total, simD + speed * dt);
    const p = route.at(simD), n = fly ? 0 : 2.5;
    onFix({ x: p.x + gauss() * n, z: p.z + gauss() * n, acc: fly ? 3 : 7, t: Date.now() });
  };
  simTimer = setInterval(tick, 250); tick();
}
function stopSources() {
  if (S.watch != null) { navigator.geolocation.clearWatch(S.watch); S.watch = null; }
  clearInterval(simTimer); simTimer = null;
}

/* wake lock keeps the screen on while the page is open */
async function keepAwake() {
  try { if ('wakeLock' in navigator && !S.wake) { S.wake = await navigator.wakeLock.request('screen'); S.wake.addEventListener('release', () => { S.wake = null; }); } } catch (e) {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.mode === 'run' && S.src === 'gps') keepAwake(); });

/* ---------------- run lifecycle ---------------- */
function enterRun(src) {
  S.mode = 'run'; S.src = src; S.started = false; S.paused = false; S.finished = false; S.said = {}; S.lastSay = {}; S.fixes = []; S.off = false;
  resetTrail(); runner.visible = false;
  U.uRun.value = 1; U.uProg.value = S.startD; U.uReveal.value = 1e9;
  $('intro').classList.add('gone'); $('hud').hidden = false; $('gpsWarn').hidden = true; clearBanner();
  $('simbar').hidden = src === 'gps';
  $('simLbl').textContent = src === 'fly' ? 'Fly-through' : 'Simulated run';
  S.simMult = src === 'fly' ? 40 : 8; renderSim();
  $('bPause').textContent = 'Pause';
  buildBar(); updateBar(); setCamMode('follow');
  setTurn({ icon: 'go', dist: '–', unit: '', text: src === 'gps' ? 'Waiting for GPS…' : 'Getting ready…', road: '', next: '' });
  setWhere('Getting ready', '');
  if (src === 'gps') { say(' '); keepAwake(); if (!startGPS()) { exitRun(true); return; } }
  else { say(' '); startSim(src === 'fly'); }
}
function exitRun(keep) {
  stopSources(); S.mode = 'intro'; S.started = false;
  if (S.wake) { S.wake.release().catch(() => {}); S.wake = null; }
  try { speechSynthesis.cancel(); } catch (e) {}
  $('hud').hidden = true; $('intro').classList.remove('gone');
  beacon.visible = false; guide.visible = false; runner.visible = false; U.uRun.value = 0; U.uProg.value = -1;
  if (!keep) { store.del('run:' + routeId); }
  setCamMode('overview'); refreshResume();
}
function finishRun() {
  S.finished = true; stopSources(); beacon.visible = false;
  const el = (Date.now() - S.t0 - S.tPaused) / 1000 * (S.src === 'gps' ? 1 : S.simMult), dm = route.total - S.startD;
  $('finTitle').textContent = route.letters.length ? 'You wrote ' + route.name : 'Route complete';
  $('finKick').textContent = S.src === 'gps' ? 'Finished' : 'Finished (' + (S.src === 'fly' ? 'fly-through' : 'simulated') + ')';
  $('finFigs').innerHTML = [[km(dm), 'km'], [fmtT(el), 'time'], [fmtPace(el / dm * 1000), 'avg pace /km']].map(([a, b]) => `<div><b>${esc(a)}</b><span>${esc(b)}</span></div>`).join('');
  $('finNote').textContent = 'Your track is on the map in cyan. Save the GPX now; it is kept on this phone only until you start a new run.';
  $('finish').hidden = false;
  say(route.letters.length ? `Finished! You wrote ${route.name}.` : 'Finished!');
  burst(rPos.x, rPos.z, 0xff5a1f); burst(rPos.x, rPos.z, 0x36f1cd); vibrate([200, 80, 200, 80, 600]);
  setCamMode('top'); store.set('run:' + routeId, { ...runSnap(), finished: true });
}
function runSnap() { return { prog: S.prog, startD: S.startD, t0: S.t0, tPaused: S.tPaused, saved: Date.now(), track: S.track.slice(-4000).map(p => [p.lat, p.lon, p.t]), src: S.src }; }
let lastSave = 0;
function saveRun() { if (S.src !== 'gps' || !S.started) return; const n = Date.now(); if (n - lastSave < 5000) return; lastSave = n; store.set('run:' + routeId, runSnap()); }
function refreshResume() {
  const r = store.get('run:' + routeId);
  const ok = r && !r.finished && Date.now() - r.saved < 10 * 3600e3 && r.prog > r.startD + 20;
  $('resume').hidden = !ok;
  if (ok) $('resumeTxt').textContent = `Unfinished run: ${km(r.prog - r.startD)} km done, ${km(route.total - r.prog)} km left.`;
}
function resumeRun() {
  const r = store.get('run:' + routeId); if (!r) return;
  S.startD = r.startD; enterRun('gps');
  S.started = true; S.t0 = r.t0; S.tPaused = r.tPaused + Math.max(0, Date.now() - r.saved);
  S.tracker = new Nav.Tracker(route, r.prog); S.prog = r.prog; U.uProg.value = r.prog;
  route.maneuvers.forEach(m => { if (m.d <= r.prog + 2) S.said[m.id] = 3; });
  (r.track || []).forEach(([lat, lon, t]) => { const [x, z] = route.proj.fwd(lat, lon); addTrail(x, z, { lat, lon, t }); });
  say('Resuming your run.');
}
function gpxOf(points, name) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="GPS art run guide" xmlns="http://www.topografix.com/GPX/1/1">\n<trk><name>${esc(name)}</name><trkseg>\n` +
    points.map(p => `<trkpt lat="${p.lat}" lon="${p.lon}"><time>${new Date(p.t).toISOString()}</time></trkpt>`).join('\n') + '\n</trkseg></trk></gpx>\n';
}

/* ---------------- GPX loading (any route) ---------------- */
function parseGPX(text, fname) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('This file is not a valid GPX file.');
  let nodes = [...doc.getElementsByTagName('trkpt')]; if (!nodes.length) nodes = [...doc.getElementsByTagName('rtept')];
  const pts = nodes.map(n => [+n.getAttribute('lat'), +n.getAttribute('lon')]).filter(p => isFinite(p[0]) && isFinite(p[1]));
  if (pts.length < 2) throw new Error('No track or route points found in this GPX file.');
  const wpts = [...doc.getElementsByTagName('wpt')].map(n => ({ lat: +n.getAttribute('lat'), lon: +n.getAttribute('lon'), name: n.getElementsByTagName('name')[0]?.textContent || '' }));
  const nm = (doc.querySelector('metadata > name') || doc.querySelector('trk > name') || doc.querySelector('rte > name'))?.textContent?.trim() || fname.replace(/\.gpx$/i, '');
  return { name: nm.slice(0, 40), title: nm, pts, wpts, start: 'Start of the route', finish: 'End of the route' };
}
async function loadFile(file) {
  try {
    const text = await file.text();
    const data = parseGPX(text, file.name);
    try { localStorage.setItem('gpsrun:gpx', text); localStorage.setItem('gpsrun:gpxname', file.name); } catch (e) {}
    useRoute(data, true);
    $('gpsWarn').hidden = true;
  } catch (e) { const w = $('gpsWarn'); w.textContent = e.message || 'Could not read that file.'; w.hidden = false; }
}
$('file').addEventListener('change', e => { const f = e.target.files[0]; if (f) loadFile(f); e.target.value = ''; });
$('bLoad').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } });
let dragN = 0;
addEventListener('dragenter', e => { e.preventDefault(); dragN++; $('drop').hidden = false; });
addEventListener('dragleave', () => { if (--dragN <= 0) { dragN = 0; $('drop').hidden = true; } });
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => { e.preventDefault(); dragN = 0; $('drop').hidden = true; const f = e.dataTransfer.files[0]; if (f) loadFile(f); });
$('bBack').addEventListener('click', () => { try { localStorage.removeItem('gpsrun:gpx'); } catch (e) {} useRoute(base, false); });

/* ---------------- intro panel ---------------- */
function useRoute(data, isCustom) {
  custom = isCustom;
  route = Nav.build(data);
  routeId = isCustom ? 'gpx:' + route.name + ':' + Math.round(route.total) : 'jeba';
  S.startD = 0; S.mapStyle = isCustom ? 'tiles' : 'roads';
  $('mapTxt').textContent = S.mapStyle === 'tiles' ? 'Street' : 'Roads';
  buildRouteScene();
  $('rname').textContent = route.name;
  $('rname').style.fontSize = route.name.length > 8 ? 'clamp(34px,8vw,52px)' : '';
  $('kick').textContent = isCustom ? 'Your route' : 'GPS art run · Uttara, Dhaka';
  document.title = route.name + ' run guide';
  const nL = route.letters.length, mins = route.total / 1000 * 6;
  $('figs').innerHTML = [[km(route.total), 'km'], nL ? [nL, nL === 1 ? 'letter' : 'letters'] : [route.maneuvers.filter(m => m.type === 'turn' || m.type === 'uturn').length, 'turns'], ['~' + Math.round(mins), 'min at 6:00/km']]
    .map(([a, b]) => `<div><b>${esc(a)}</b><span>${esc(b)}</span></div>`).join('');
  $('strip').innerHTML = route.parts.map(p => `<i class="${p.kind === 'connector' ? '' : 'L'}" style="flex:${(p.d1 - p.d0).toFixed(0)}">${p.letter ? esc(p.letter) : ''}</i>`).join('');
  $('strip').hidden = route.parts.length < 2;
  const uN = route.maneuvers.filter(m => m.type === 'uturn').length;
  $('ends').innerHTML = `<i></i><span><b>Start</b> · ${esc(route.start)}</span><i class="f"></i><span><b>Finish</b> · ${esc(route.finish)}</span>` +
    (uN ? `<i style="background:#9ff8e8"></i><span><b>${uN} turnaround points</b> · glowing rings, run right up to them</span>` : '');
  const opts = [{ d: 0, t: nL ? 'The very start' : 'Start' }].concat(route.letters.map(l => ({ d: l.d0, t: 'Letter ' + l.letter + ' · ' + km(route.total - l.d0) + ' km' })));
  $('startAt').innerHTML = opts.map((o, i) => `<button class="chip" data-d="${o.d}" aria-pressed="${i === 0}">${esc(o.t)}</button>`).join('');
  $('startAt').parentElement.hidden = opts.length < 2;
  $('bBack').hidden = !isCustom; $('bLoadTxt').textContent = isCustom ? 'Load a different GPX' : 'Load another route (GPX)';
  refreshResume();
  setCamMode('overview');
  revealT = 0; U.uReveal.value = 0;
}
$('startAt').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  S.startD = +b.dataset.d; [...$('startAt').children].forEach(c => c.setAttribute('aria-pressed', c === b));
  const p = route.at(S.startD); S.cam = 'free'; Object.assign(goal, { tx: p.x, tz: p.z, dist: 900, pitch: 50 });
  setTimeout(() => S.mode === 'intro' && setCamMode('overview'), 4000);
});
$('bStart').addEventListener('click', () => enterRun('gps'));
$('bSim').addEventListener('click', () => enterRun('sim'));
$('bFly').addEventListener('click', () => enterRun('fly'));
$('bResume').addEventListener('click', resumeRun);
$('bPause').addEventListener('click', () => {
  if (!S.started) return;
  S.paused = !S.paused;
  if (S.paused) { S.pauseAt = Date.now(); $('bPause').textContent = 'Resume'; setBanner('Paused. Your position is still shown; progress and time are on hold.', 'info'); }
  else { S.tPaused += Date.now() - S.pauseAt; $('bPause').textContent = 'Pause'; clearBanner(); }
});
$('bEnd').addEventListener('click', () => { if (S.src !== 'gps' || !S.started) { exitRun(false); return; } $('mEnd').hidden = false; });
$('bEndYes').addEventListener('click', () => { $('mEnd').hidden = true; exitRun(false); });
$('bEndNo').addEventListener('click', () => { $('mEnd').hidden = true; });
$('bFinClose').addEventListener('click', () => { $('finish').hidden = true; exitRun(true); });
$('bGpx').addEventListener('click', () => {
  const blob = new Blob([gpxOf(S.track, route.name + ' run')], { type: 'application/gpx+xml' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = route.name.replace(/\W+/g, '-').toLowerCase() + '-my-run.gpx';
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});
$('bCopy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(gpxOf(S.track, route.name + ' run')); $('bCopy').textContent = 'Copied'; } catch (e) { $('bCopy').textContent = 'Copy blocked'; }
  setTimeout(() => $('bCopy').textContent = 'Copy GPX', 2000);
});
$('bCam').addEventListener('click', () => {
  const order = ['follow', 'overview', 'top']; const cur = S.cam === 'free' ? S.camPrev : S.cam;
  setCamMode(order[(order.indexOf(cur) + 1) % 3]);
});
$('recenter').addEventListener('click', () => setCamMode(S.camPrev === 'free' ? 'follow' : S.camPrev));
$('bVoice').addEventListener('click', () => {
  S.voice = !S.voice; store.set('voice', S.voice); $('bVoice').setAttribute('aria-pressed', S.voice); $('vwave').style.display = S.voice ? '' : 'none';
  if (S.voice) say('Voice on.'); else try { speechSynthesis.cancel(); } catch (e) {}
});
$('bMap').addEventListener('click', () => {
  const order = base && !custom ? ['roads', 'tiles', 'none'] : ['tiles', 'none'];
  S.mapStyle = order[(order.indexOf(S.mapStyle) + 1) % order.length];
  $('mapTxt').textContent = { roads: 'Roads', tiles: 'Street', none: 'Plain' }[S.mapStyle]; buildMap();
});
function renderSim() {
  const sp = S.src === 'fly' ? [20, 40, 80] : [1, 4, 8, 16];
  $('simSpd').innerHTML = sp.map(v => `<button class="chip" data-v="${v}" aria-pressed="${v === S.simMult}">${v}×</button>`).join('');
}
$('simSpd').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; S.simMult = +b.dataset.v; renderSim(); });
$('bVoice').setAttribute('aria-pressed', S.voice); $('vwave').style.display = S.voice ? '' : 'none';

/* ---------------- frame loop ---------------- */
let lastT = performance.now(), revealT = 0, statT = 0;
function frame(t) {
  const dt = Math.min(.1, (t - lastT) / 1000); lastT = t;
  U.uTime.value = t / 1000;
  if (route) {
    if (U.uReveal.value < 1e8) { revealT += dt; const k = RM ? 1 : clamp(revealT / 4.2, 0, 1), e = 1 - (1 - k) ** 3; U.uReveal.value = k >= 1 ? 1e9 : e * route.total; }
    // runner smoothing
    const k = 1 - Math.exp(-dt * 5); rPos.x += (rTarget.x - rPos.x) * k; rPos.z += (rTarget.z - rPos.z) * k;
    if (S.cam === 'free' && S.mode === 'run' && t - S.lastTouch > 12000) setCamMode(S.camPrev === 'free' ? 'follow' : S.camPrev);
    updateGoal(t); stepCam(dt);
    const s = clamp(cam.dist * .011, 3.5, 70);
    runner.position.set(rPos.x, 0, rPos.z);
    rDot.scale.setScalar(s * .55); rDot.position.y = s * .6;
    rHalo.scale.setScalar(s * 5); rHalo.position.y = s * .6;
    const ph = (t / 1600) % 1; rPulse.scale.setScalar(s * (1 + ph * 7)); rPulse.material.opacity = (1 - ph) * .8; rPulse.position.y = .8;
    rBeam.scale.set(s * .35, s * 14, s * .35); rBeam.position.y = s * 7;
    rArrowPivot.scale.setScalar(s * .9); rArrowPivot.position.y = 1; rArrowPivot.rotation.y = -(S.heading || 0) * D2R;
    rArrow.position.set(0, 0, 0); rArrow.position.z = 0; rArrow.translateY(2.6);
    rAcc.scale.setScalar(Math.max(2, S.fix ? S.fix.acc : 5)); rAcc.visible = S.src === 'gps';
    if (beacon.visible) {
      const bs = clamp(cam.dist * .012, 4, 80), q = (t / 1300) % 1;
      bBeam.scale.set(bs * .5, bs * 22, bs * .5); bBeam.position.y = bs * 11;
      bRing.scale.setScalar(bs * (1.2 + q * 3)); bRing.material.opacity = 1 - q;
      bRing2.scale.setScalar(bs * 1.3); bRing2.material.opacity = .9;
    }
    for (const r of uRings) { r.scale.setScalar(clamp(cam.dist * .012, 4, 60) * (1.3 + Math.sin(t / 400) * .15)); }
    const fade = clamp((cam.dist - 250) / 900, 0, 1);
    for (const sp of letterSprites) {
      if (sp.userData.pole) { const ps = clamp(cam.dist * .012, 3, 60); sp.scale.set(ps * .25, ps * 10, ps * .25); sp.position.y = ps * 5; continue; }
      if (sp.userData.pin) { const ps = clamp(cam.dist * .035, 14, 260); sp.scale.set(ps * sp.userData.aspect, ps, 1); sp.position.y = clamp(cam.dist * .012, 3, 60) * 10 + ps * .6; continue; }
      sp.position.y = sp.userData.base + (RM ? 0 : Math.sin(t / 900 + sp.userData.base) * sp.userData.size * .05);
      sp.material.opacity = .15 + fade * .85;
    }
    for (let i = bursts.length - 1; i >= 0; i--) {
      const b = bursts[i]; b.t += dt; const a = b.p.geometry.attributes.position.array;
      b.vel.forEach((v, j) => { v[1] -= 40 * dt; a[j * 3] += v[0] * dt; a[j * 3 + 1] = Math.max(1, a[j * 3 + 1] + v[1] * dt); a[j * 3 + 2] += v[2] * dt; });
      b.p.geometry.attributes.position.needsUpdate = true; b.p.material.opacity = Math.max(0, 1 - b.t / 1.8); b.p.material.size = clamp(cam.dist * .012, 3, 40);
      if (b.t > 1.8) { scene.remove(b.p); b.p.geometry.dispose(); bursts.splice(i, 1); }
    }
    if (t - statT > 500) measureView();
    if (S.mode === 'run' && t - statT > 500) { statT = t; updateStats(); if (S.started && !S.off && !S.finished && S.fix) cues(); }
  }
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

/* ---------------- boot ---------------- */
(async () => {
  try {
    const res = await fetch('jeba.json'); base = await res.json();
  } catch (e) { $('load').textContent = 'Could not load the route data.'; return; }
  try { await Promise.race([document.fonts.load('900 100px Archivo'), new Promise(r => setTimeout(r, 2500))]); } catch (e) {}
  let saved = null; try { saved = localStorage.getItem('gpsrun:gpx'); } catch (e) {}
  let ok = false;
  if (saved) { try { useRoute(parseGPX(saved, localStorage.getItem('gpsrun:gpxname') || 'route.gpx'), true); ok = true; } catch (e) {} }
  if (!ok) useRoute(base, false);
  measureView(); VO.dx = VO.tdx; VO.dy = VO.tdy;
  Object.assign(cam, { tx: route.box.cx, tz: route.box.cz, yaw: -60, pitch: 70, dist: fitDist(route.box.r) * 2.2 });
  $('load').classList.add('gone');
  requestAnimationFrame(frame);
  if (window.top !== window.self) { $('introNote').textContent += ' In this preview, GPS is blocked by the frame; use Simulate or Fly-through, or open the hosted link on your phone.'; }
  window.__app = { S, route: () => route, onFix, U, cam };
})();
}
