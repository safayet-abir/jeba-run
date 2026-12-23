/* The 3D world: sky, night city of Uttara, the glowing route, your marker, effects and the camera. */
(function () {
'use strict';
const D2R = Math.PI / 180;
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const RM = matchMedia('(prefers-reduced-motion: reduce)').matches;

const W = window.World = {};
let renderer, scene, camera, composer, bloom, sky, stars;
const FOG = new THREE.Color(0x150f2e);
const U = W.U = {
  uTime: { value: 0 }, uProg: { value: -1 }, uPlanProg: { value: 0 }, uReveal: { value: 1e9 }, uRun: { value: 0 },
  uW: { value: 8 }, uH: { value: 40 }, uRS: { value: 1 }, uFogD: { value: .0005 }, uFogC: { value: FOG }
};
const S = W.state = { cam: 'overview', camPrev: 'overview', heading: 0, runner: { x: 0, z: 0 }, runnerOn: false, mode: 'intro', lastTouch: 0, view: { dx: 0, dy: 0, tdx: 0, tdy: 0, vw: 1, vh: 1 } };
let route = null, city = null;

const FOGV = 'varying float vFog;';
const FOGF = 'uniform float uFogD; uniform vec3 uFogC; varying float vFog; float fogf(){return clamp(1.-exp(-pow(uFogD*vFog,2.)),0.,1.);} vec3 fogit(vec3 c){return mix(c,uFogC,fogf());}';

/* ---------- materials ---------- */
const mats = {};
function makeMats() {
  // route ribbon: aL 0 = link, 1 = letter, 2 = planned street path to the start / back to the route
  mats.ribbon = new THREE.ShaderMaterial({
    uniforms: { ...U, uLet: { value: new THREE.Color(1.0, .33, .1) }, uCon: { value: new THREE.Color(.16, .45, .95) }, uPlan: { value: new THREE.Color(.15, .95, .8) }, uDoneL: { value: new THREE.Color(1.0, .82, .5) }, uDoneC: { value: new THREE.Color(.55, .8, 1.0) } },
    vertexShader: `attribute vec2 aN; attribute float aD; attribute float aS; attribute float aL; uniform float uW;
      varying float vD; varying float vS; varying float vL; ${FOGV}
      void main(){ vD=aD; vS=aS; vL=aL; float w=uW*(aL>1.5?.75:mix(.6,1.,aL));
        vec3 p=position+vec3(aN.x,0.,aN.y)*aS*w; vec4 mv=modelViewMatrix*vec4(p,1.); vFog=-mv.z; gl_Position=projectionMatrix*mv; }`,
    fragmentShader: `uniform float uProg,uPlanProg,uTime,uReveal,uRun,uW; uniform vec3 uLet,uCon,uPlan,uDoneL,uDoneC;
      varying float vD; varying float vS; varying float vL; ${FOGF}
      void main(){
        bool plan=vL>1.5;
        if(!plan && vD>uReveal) discard;
        float prog=plan?uPlanProg:uProg; float run=plan?1.:uRun;
        vec3 base=plan?uPlan:mix(uCon,uLet,vL);
        float done=step(vD,prog)*run;
        if(plan && done>.5) discard;
        float edge=1.-smoothstep(.55,1.,abs(vS));
        float ahead=vD-prog;
        float win=run>.5?step(-2.,ahead)*(1.-smoothstep(220.,600.,ahead)):1.;
        float sp=max(16.,uW*3.);
        float ph=fract((vD+abs(vS)*uW*.9-uTime*sp*.6)/sp);
        float chev=smoothstep(0.,.05,ph)*(1.-smoothstep(.24,.32,ph))*win*(1.-done);
        vec3 col=base*(.55+.4*edge)+vec3(1.)*chev;
        col=mix(col,mix(uDoneC,uDoneL,min(vL,1.))*(.8+.4*edge),done);
        float head=(1.-smoothstep(0.,90.,uReveal-vD))*step(uReveal,99999.);
        col+=vec3(1.4,1.1,.8)*head*1.5;
        gl_FragColor=vec4(fogit(col),1.);
      }`,
    side: THREE.DoubleSide
  });
  mats.glow = new THREE.ShaderMaterial({
    uniforms: mats.ribbon.uniforms,
    vertexShader: `attribute vec2 aN; attribute float aD; attribute float aS; attribute float aL; uniform float uW;
      varying float vD; varying float vS; varying float vL; ${FOGV}
      void main(){ vD=aD; vS=aS; vL=aL; vec3 p=position+vec3(aN.x,0.,aN.y)*aS*uW*(aL>1.5?2.6:mix(2.4,4.,aL)); p.y+=.2;
        vec4 mv=modelViewMatrix*vec4(p,1.); vFog=-mv.z; gl_Position=projectionMatrix*mv; }`,
    fragmentShader: `uniform float uProg,uPlanProg,uReveal,uRun; uniform vec3 uLet,uCon,uPlan,uDoneL,uDoneC; varying float vD; varying float vS; varying float vL; ${FOGF}
      void main(){ bool plan=vL>1.5; if(!plan&&vD>uReveal) discard; float done=step(vD,plan?uPlanProg:uProg)*(plan?1.:uRun);
        if(plan&&done>.5) discard;
        vec3 c=plan?uPlan:mix(mix(uCon,uLet,vL),mix(uDoneC,uDoneL,vL),done);
        float a=pow(1.-abs(vS),2.2)*(plan?.3:mix(.16,.3,vL));
        gl_FragColor=vec4(c*a*(1.-fogf()),1.); }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide
  });
  mats.wall = new THREE.ShaderMaterial({
    uniforms: mats.ribbon.uniforms,
    vertexShader: `attribute float aD; attribute float aH; uniform float uH; varying float vD; varying float vH; ${FOGV}
      void main(){ vD=aD; vH=aH; vec3 p=position; p.y=aH*uH; vec4 mv=modelViewMatrix*vec4(p,1.); vFog=-mv.z; gl_Position=projectionMatrix*mv; }`,
    fragmentShader: `uniform float uProg,uReveal,uRun,uTime; uniform vec3 uLet,uDoneL; varying float vD; varying float vH; ${FOGF}
      void main(){ if(vD>uReveal) discard; float done=step(vD,uProg)*uRun;
        vec3 c=mix(uLet,uDoneL,done);
        float scan=.16*smoothstep(.0,.05,fract(vH*4.-uTime*.4))*(1.-vH);
        float rim=smoothstep(.94,1.,vH)*.7;
        float a=(pow(1.-vH,1.5)*mix(.22,.45,done)+scan+rim)*.85;
        gl_FragColor=vec4(c*a*(1.-fogf()),1.); }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide
  });
  // streets: quads that widen as you zoom out; main roads carry moving light pulses
  mats.road = new THREE.ShaderMaterial({
    uniforms: { ...U },
    vertexShader: `attribute vec2 aN; attribute float aS; attribute float aW; attribute float aD; attribute float aC; uniform float uRS;
      varying float vD; varying float vC; varying float vS; ${FOGV}
      void main(){ vD=aD; vC=aC; vS=aS; vec3 p=position+vec3(aN.x,0.,aN.y)*aS*aW*uRS;
        vec4 mv=modelViewMatrix*vec4(p,1.); vFog=-mv.z; gl_Position=projectionMatrix*mv; }`,
    fragmentShader: `uniform float uTime; varying float vD; varying float vC; varying float vS; ${FOGF}
      void main(){
        vec3 lo=vec3(.07,.12,.24), hi=vec3(.25,.45,.95);
        vec3 c=mix(lo,hi,vC)*(.75+.25*(1.-abs(vS)));
        float major=step(.55,vC);
        float ph=fract((vD-uTime*(18.+vC*22.))/(160.+vC*140.));
        float pulse=smoothstep(0.,.015,ph)*(1.-smoothstep(.015,.09,ph))*major;
        float ph2=fract((vD+uTime*16.)/(210.))*major;
        float pulse2=smoothstep(0.,.012,ph2)*(1.-smoothstep(.012,.07,ph2));
        c+=vec3(1.3,.85,.45)*pulse*.9+vec3(.5,.8,1.4)*pulse2*.6;
        gl_FragColor=vec4(fogit(c),1.);
      }`
  });
  mats.water = new THREE.ShaderMaterial({
    uniforms: { ...U },
    vertexShader: `varying vec2 vP; ${FOGV} void main(){ vP=position.xz; vec4 mv=modelViewMatrix*vec4(position,1.); vFog=-mv.z; gl_Position=projectionMatrix*mv; }`,
    fragmentShader: `uniform float uTime; varying vec2 vP; ${FOGF}
      void main(){ float r=sin(vP.x*.05+uTime*.6)*sin(vP.y*.043-uTime*.5);
        vec3 c=vec3(.03,.09,.2)+vec3(.05,.13,.25)*smoothstep(.6,1.,r);
        gl_FragColor=vec4(fogit(c),1.); }`
  });
  mats.park = new THREE.MeshBasicMaterial({ color: 0x0b2218 });
  mats.beam = (color, k) => new THREE.ShaderMaterial({
    uniforms: { uC: { value: new THREE.Color(color) }, uK: { value: k || 1 } },
    vertexShader: 'varying float vY; void main(){ vY=uv.y; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }',
    fragmentShader: 'uniform vec3 uC; uniform float uK; varying float vY; void main(){ gl_FragColor=vec4(uC*pow(1.-vY,1.4)*.9*uK,1.); }',
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide
  });
}

/* ---------- helpers ---------- */
function radialTex(inner, outer) {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g = c.getContext('2d'), gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  gr.addColorStop(0, inner); gr.addColorStop(.25, inner); gr.addColorStop(1, outer);
  g.fillStyle = gr; g.fillRect(0, 0, 128, 128); return new THREE.CanvasTexture(c);
}
function textSprite(text, o) {
  o = o || {};
  const c = document.createElement('canvas'), g = c.getContext('2d');
  const fs = o.size || 200, font = `${o.weight || 900} ${fs}px Archivo, system-ui, sans-serif`;
  g.font = font; const w = Math.ceil(g.measureText(text).width) + fs * .7, h = Math.ceil(fs * 1.4);
  c.width = w; c.height = h; g.font = font; g.textAlign = 'center'; g.textBaseline = 'middle';
  if (o.pill) { g.fillStyle = o.pill; const r = h / 2; g.beginPath(); g.moveTo(r, 0); g.arcTo(w, 0, w, h, r); g.arcTo(w, h, 0, h, r); g.arcTo(0, h, 0, 0, r); g.arcTo(0, 0, w, 0, r); g.fill(); }
  if (o.glow) { g.shadowColor = o.glow; g.shadowBlur = fs * .22; }
  g.fillStyle = o.color || '#fff'; g.fillText(text, w / 2, h / 2 + fs * .04);
  const tex = new THREE.CanvasTexture(c); tex.anisotropy = 4;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, fog: false, depthTest: o.depthTest !== false }));
  sp.userData.aspect = w / h; return sp;
}
function disposeTree(o) { o.traverse(n => { n.geometry && n.geometry.dispose(); if (n.material && n.material.map) n.material.map.dispose(); }); }

/* ---------- init ---------- */
W.init = function (canvas) {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  W.quality = 2; applyPR();
  scene = new THREE.Scene(); scene.background = new THREE.Color(0x05060f);
  scene.fog = new THREE.FogExp2(FOG, .0005);
  camera = new THREE.PerspectiveCamera(52, 1, 1, 90000);
  makeMats();
  // sky dome
  sky = new THREE.Mesh(new THREE.SphereGeometry(40000, 48, 24), new THREE.ShaderMaterial({
    uniforms: { uTime: U.uTime },
    vertexShader: 'varying vec3 vW; void main(){ vW=normalize(position); gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }',
    fragmentShader: `varying vec3 vW; uniform float uTime;
      void main(){ float h=vW.y; vec2 d=normalize(vW.xz+1e-5);
        vec3 zen=vec3(.012,.016,.045), mid=vec3(.05,.05,.15), hor=vec3(.083,.059,.18);
        vec3 c=mix(hor,mid,smoothstep(0.,.22,h)); c=mix(c,zen,smoothstep(.22,.75,h));
        float sun=pow(max(0.,dot(d,normalize(vec2(-.55,-.83)))),5.);
        c+=vec3(1.,.36,.12)*sun*exp(-max(h,0.)*10.)*.55;
        float moon=pow(max(0.,dot(d,normalize(vec2(.7,.71)))),9.);
        c+=vec3(.15,.3,.9)*moon*exp(-max(h,0.)*7.)*.35;
        if(h<0.) c=vec3(.083,.059,.18);
        gl_FragColor=vec4(c,1.); }`,
    side: THREE.BackSide, depthWrite: false, fog: false
  }));
  sky.renderOrder = -10; scene.add(sky);
  // stars
  { const n = 1400, p = new Float32Array(n * 3), s = new Float32Array(n);
    for (let i = 0; i < n; i++) { const a = Math.random() * 6.283, e = Math.asin(Math.random() * .95 + .05), r = 30000; p.set([Math.cos(a) * Math.cos(e) * r, Math.sin(e) * r, Math.sin(a) * Math.cos(e) * r], i * 3); s[i] = Math.random(); }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(p, 3)); g.setAttribute('aR', new THREE.BufferAttribute(s, 1));
    stars = new THREE.Points(g, new THREE.ShaderMaterial({ uniforms: { uTime: U.uTime },
      vertexShader: 'attribute float aR; varying float vA; uniform float uTime; void main(){ vA=(.35+.65*aR)*(.6+.4*sin(uTime*(1.+aR*2.)+aR*40.)); gl_PointSize=1.+aR*2.2; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }',
      fragmentShader: 'varying float vA; void main(){ vec2 q=gl_PointCoord-.5; float d=1.-smoothstep(.1,.5,length(q)); gl_FragColor=vec4(vec3(.8,.85,1.)*vA*d,1.); }',
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false }));
    stars.renderOrder = -9; scene.add(stars); }
  // ground + grid
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(120000, 120000), new THREE.MeshBasicMaterial({ color: 0x060710 }));
  ground.rotation.x = -Math.PI / 2; ground.position.y = -1.2; scene.add(ground);
  W.grid = new THREE.GridHelper(40000, 400, 0x1b1f45, 0x10132e); W.grid.material.transparent = true; W.grid.material.opacity = .5; W.grid.position.y = -1; scene.add(W.grid);
  buildRunner(); buildFx();
  // bloom
  try {
    if (THREE.EffectComposer && THREE.UnrealBloomPass) {
      composer = new THREE.EffectComposer(renderer);
      composer.addPass(new THREE.RenderPass(scene, camera));
      bloom = new THREE.UnrealBloomPass(new THREE.Vector2(256, 256), .7, .45, .78);
      composer.addPass(bloom);
    }
  } catch (e) { composer = null; }
  W.resize(); addEventListener('resize', W.resize);
  gestures(canvas);
};
function applyPR() { const dpr = devicePixelRatio || 1; renderer.setPixelRatio(W.quality >= 2 ? Math.min(dpr, 2) : W.quality === 1 ? Math.min(dpr, 1.5) : 1); }
W.resize = function () {
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
  if (composer) { composer.setPixelRatio(renderer.getPixelRatio()); composer.setSize(w, h); bloom.setSize(Math.round(w * renderer.getPixelRatio() / 2), Math.round(h * renderer.getPixelRatio() / 2)); }
};

/* ---------- the city ---------- */
let cityGroup = null; const labels = [];
W.setCity = function (c) {
  city = c;
  if (cityGroup) { scene.remove(cityGroup); disposeTree(cityGroup); cityGroup = null; }
  labels.length = 0;
  if (!c) return;
  cityGroup = new THREE.Group(); scene.add(cityGroup);
  // streets
  const WID = { motorway: 7, trunk: 7, primary: 6, secondary: 5.5, tertiary: 4.5, unclassified: 3, residential: 2.6, living_street: 2.2, service: 2, pedestrian: 1.6, footway: 1.2, path: 1.2, steps: 1.2, track: 1.6 };
  const BR = { motorway: 1, trunk: .95, primary: .9, secondary: .8, tertiary: .62, unclassified: .3, residential: .3, living_street: .22, service: .15, pedestrian: .18, footway: .12, path: .12, steps: .12, track: .1 };
  const n = c.segs.length, pos = new Float32Array(n * 12), nn = new Float32Array(n * 8), as = new Float32Array(n * 4), aw = new Float32Array(n * 4), ad = new Float32Array(n * 4), ac = new Float32Array(n * 4), idx = new Uint32Array(n * 6);
  const along = new Map(); // running distance per road for pulses
  c.segs.forEach(([a, b, ri, L], i) => {
    const r = c.roads[ri], x1 = c.nx[a], z1 = c.nz[a], x2 = c.nx[b], z2 = c.nz[b];
    const l = Math.hypot(x2 - x1, z2 - z1) || 1, nx_ = -(z2 - z1) / l, nz_ = (x2 - x1) / l;
    const d0 = along.get(ri) || 0; along.set(ri, d0 + L);
    const w = WID[r.cls] || 2, br = BR[r.cls] ?? .2;
    const P = [[x1, z1, d0], [x1, z1, d0], [x2, z2, d0 + L], [x2, z2, d0 + L]], SIDE = [-1, 1, -1, 1];
    for (let k = 0; k < 4; k++) { const j = i * 4 + k; pos.set([P[k][0], .05 + br * .1, P[k][1]], j * 3); nn.set([nx_, nz_], j * 2); as[j] = SIDE[k]; aw[j] = w; ad[j] = P[k][2]; ac[j] = br; }
    idx.set([i * 4, i * 4 + 1, i * 4 + 2, i * 4 + 1, i * 4 + 3, i * 4 + 2], i * 6);
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('aN', new THREE.BufferAttribute(nn, 2)); g.setAttribute('aS', new THREE.BufferAttribute(as, 1));
  g.setAttribute('aW', new THREE.BufferAttribute(aw, 1)); g.setAttribute('aD', new THREE.BufferAttribute(ad, 1)); g.setAttribute('aC', new THREE.BufferAttribute(ac, 1));
  g.setIndex(new THREE.BufferAttribute(idx, 1)); g.computeBoundingSphere();
  const roads = new THREE.Mesh(g, mats.road); roads.frustumCulled = false; cityGroup.add(roads);
  // water and parks
  for (const kind of [0, 1]) {
    const P = [], I = []; let off = 0;
    for (const poly of c.bg) {
      if (poly.kind !== kind || poly.pts.length < 3) continue;
      try {
        const sh = new THREE.Shape(poly.pts.map(([x, z]) => new THREE.Vector2(x, -z)));
        const sg = new THREE.ShapeGeometry(sh), pa = sg.attributes.position.array, ia = sg.index.array;
        for (let i = 0; i < pa.length; i += 3) P.push(pa[i], kind ? -.8 : -.7, -pa[i + 1]);
        for (let i = 0; i < ia.length; i++) I.push(ia[i] + off);
        off += pa.length / 3; sg.dispose();
      } catch (e) {}
    }
    if (!P.length) continue;
    const bg = new THREE.BufferGeometry(); bg.setAttribute('position', new THREE.Float32BufferAttribute(P, 3)); bg.setIndex(I);
    cityGroup.add(new THREE.Mesh(bg, kind ? mats.park : mats.water));
  }
  // area names floating over the city
  for (const l of c.labels) {
    const sp = textSprite(l.n, { size: 96, weight: 700, color: 'rgba(170,185,255,.6)' });
    sp.position.set(l.x, 60, l.z); sp.userData.label = 1; cityGroup.add(sp); labels.push(sp);
  }
  W.grid.position.set(Math.round((c.box.x0 + c.box.x1) / 200) * 100, -1, Math.round((c.box.z0 + c.box.z1) / 200) * 100);
};

/* ---------- the route ---------- */
let routeGroup = null; const floaters = [], rings = [];
function ribbonGeo(pts, L) {
  const n = pts.length, pos = new Float32Array(n * 6), nn = new Float32Array(n * 4), ad = new Float32Array(n * 2), as = new Float32Array(n * 2), al = new Float32Array(n * 2), idx = [];
  for (let i = 0; i < n; i++) {
    const p = pts[i], a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
    let d1x = p.x - a.x, d1z = p.z - a.z, d2x = b.x - p.x, d2z = b.z - p.z;
    const l1 = Math.hypot(d1x, d1z) || 1, l2 = Math.hypot(d2x, d2z) || 1;
    d1x /= l1; d1z /= l1; d2x /= l2; d2z /= l2;
    if (i === 0) { d1x = d2x; d1z = d2z; } if (i === n - 1) { d2x = d1x; d2z = d1z; }
    let tx = d1x + d2x, tz = d1z + d2z, tl = Math.hypot(tx, tz), sc = 1;
    if (tl < 1e-3) { tx = d1x; tz = d1z; } else { tx /= tl; tz /= tl; sc = 1 / Math.max(.45, tx * d1x + tz * d1z); }
    for (let s = 0; s < 2; s++) {
      const k = i * 2 + s; pos.set([p.x, L === 2 ? 1.1 : L ? .9 : .6, p.z], k * 3); nn.set([-tz * sc, tx * sc], k * 2); ad[k] = p.d; as[k] = s ? 1 : -1; al[k] = L;
    }
    if (i < n - 1) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('aN', new THREE.BufferAttribute(nn, 2));
  g.setAttribute('aD', new THREE.BufferAttribute(ad, 1)); g.setAttribute('aS', new THREE.BufferAttribute(as, 1)); g.setAttribute('aL', new THREE.BufferAttribute(al, 1));
  g.setIndex(idx); g.computeBoundingSphere(); g.boundingSphere.radius += 500; return g;
}
function wallGeo(pts) {
  const n = pts.length, pos = new Float32Array(n * 6), ad = new Float32Array(n * 2), ah = new Float32Array(n * 2), idx = [];
  pts.forEach((p, i) => { pos.set([p.x, 0, p.z, p.x, 1, p.z], i * 6); ad[i * 2] = ad[i * 2 + 1] = p.d; ah[i * 2 + 1] = 1; if (i < n - 1) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2); });
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('aD', new THREE.BufferAttribute(ad, 1)); g.setAttribute('aH', new THREE.BufferAttribute(ah, 1)); g.setIndex(idx);
  g.computeBoundingSphere(); g.boundingSphere.radius += 400; return g;
}
const slice = (r, d0, d1) => { const out = [{ ...Nav.pointAt(r, d0), d: d0 }]; for (const p of r.P) if (p.d > d0 && p.d < d1) out.push(p); out.push({ ...Nav.pointAt(r, d1), d: d1 }); return out; };
W.slice = slice;
W.setRoute = function (r) {
  route = r;
  if (routeGroup) { scene.remove(routeGroup); disposeTree(routeGroup); }
  floaters.length = 0; rings.length = 0;
  routeGroup = new THREE.Group(); scene.add(routeGroup);
  for (const part of r.parts) {
    const pts = slice(r, part.d0, part.d1), L = part.kind === 'connector' ? 0 : 1, g = ribbonGeo(pts, L);
    const glow = new THREE.Mesh(g, mats.glow); glow.renderOrder = 1; routeGroup.add(glow);
    const core = new THREE.Mesh(g, mats.ribbon); core.renderOrder = 2; routeGroup.add(core);
    if (L) { const w = new THREE.Mesh(wallGeo(pts), mats.wall); w.renderOrder = 3; routeGroup.add(w); }
  }
  for (const part of r.letters) {
    const pts = slice(r, part.d0, part.d1); let a = 1e9, b = -1e9, c = 1e9, d = -1e9;
    pts.forEach(p => { a = Math.min(a, p.x); b = Math.max(b, p.x); c = Math.min(c, p.z); d = Math.max(d, p.z); });
    const sp = textSprite(part.letter, { size: 240, glow: 'rgba(255,110,40,1)' }), size = Math.max(150, (d - c) * .55);
    sp.position.set((a + b) / 2, size * 1.35, (c + d) / 2); sp.scale.set(size * sp.userData.aspect, size, 1);
    sp.userData = { ...sp.userData, base: sp.position.y, size, letter: part.letter, part };
    routeGroup.add(sp); floaters.push(sp);
  }
  const s0 = r.at(0), s1 = r.at(r.total);
  for (const [txt, p, col, hex] of [['START', s0, 'rgba(54,241,205,.95)', 0x36f1cd], ['FINISH', s1, 'rgba(255,90,31,.95)', 0xff5a1f]]) {
    const sp = textSprite(txt, { size: 90, pill: col, color: '#08110f' }); sp.position.set(p.x, 60, p.z); sp.userData.pin = 1; routeGroup.add(sp); floaters.push(sp);
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 12, 1, true), mats.beam(hex, 1.5)); pole.position.set(p.x, 0, p.z); pole.userData.pole = 1; routeGroup.add(pole); floaters.push(pole);
  }
  for (const m of r.maneuvers) if (m.type === 'uturn') {
    const g = new THREE.Group(); g.position.set(m.x, 1.3, m.z);
    const ring = new THREE.Mesh(new THREE.RingGeometry(.72, 1, 48), new THREE.MeshBasicMaterial({ color: 0xa8fff0, transparent: true, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }));
    ring.rotation.x = -Math.PI / 2; g.add(ring);
    const col = new THREE.Mesh(new THREE.CylinderGeometry(.18, .18, 1, 8, 1, true), mats.beam(0x7dffe8, 1)); g.add(col); g.userData.col = col;
    routeGroup.add(g); rings.push(g);
  }
  let mnx = 1e9, mxx = -1e9, mnz = 1e9, mxz = -1e9;
  r.P.forEach(p => { mnx = Math.min(mnx, p.x); mxx = Math.max(mxx, p.x); mnz = Math.min(mnz, p.z); mxz = Math.max(mxz, p.z); });
  r.box = { cx: (mnx + mxx) / 2, cz: (mnz + mxz) / 2, hx: Math.max(250, (mxx - mnx) / 2), hz: Math.max(250, (mxz - mnz) / 2) };
  if (r.letters.length) {
    let a = 1e9, b = -1e9, c = 1e9, d = -1e9;
    r.letters.forEach(l => slice(r, l.d0, l.d1).forEach(p => { a = Math.min(a, p.x); b = Math.max(b, p.x); c = Math.min(c, p.z); d = Math.max(d, p.z); }));
    r.wordBox = { cx: (a + b) / 2, cz: (c + d) / 2, hx: Math.max(250, (b - a) / 2), hz: Math.max(250, (d - c) / 2) };
  } else r.wordBox = r.box;
  if (!city) W.grid.position.set(Math.round(r.box.cx / 100) * 100, -1, Math.round(r.box.cz / 100) * 100);
};

/* planned street path (to the start or back to the route) */
let planMesh = null;
W.setPlan = function (p) {
  if (planMesh) { scene.remove(planMesh); disposeTree(planMesh); planMesh = null; }
  if (!p) return;
  const g = ribbonGeo(p.P, 2); planMesh = new THREE.Group();
  const glow = new THREE.Mesh(g, mats.glow), core = new THREE.Mesh(g, mats.ribbon); glow.renderOrder = 4; core.renderOrder = 5;
  planMesh.add(glow, core); scene.add(planMesh);
};

/* ---------- runner, beacon, trail, effects ---------- */
const R = {};
function buildRunner() {
  R.g = new THREE.Group(); scene.add(R.g); R.g.visible = false;
  R.dot = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), new THREE.MeshBasicMaterial({ color: 0xf2fffd }));
  R.halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: radialTex('rgba(54,241,205,.95)', 'rgba(54,241,205,0)'), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false }));
  R.pulse = new THREE.Mesh(new THREE.RingGeometry(.86, 1, 64), new THREE.MeshBasicMaterial({ color: 0x36f1cd, transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending }));
  R.pulse.rotation.x = -Math.PI / 2;
  R.acc = new THREE.Mesh(new THREE.CircleGeometry(1, 48), new THREE.MeshBasicMaterial({ color: 0x36f1cd, transparent: true, opacity: .09, depthWrite: false }));
  R.acc.rotation.x = -Math.PI / 2; R.acc.position.y = .4;
  R.beam = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 24, 1, true), mats.beam(0x36f1cd, 1.6));
  const sh = new THREE.Shape(); sh.moveTo(0, 1.9); sh.lineTo(1.25, -.9); sh.lineTo(0, -.25); sh.lineTo(-1.25, -.9); sh.closePath();
  R.arrow = new THREE.Mesh(new THREE.ShapeGeometry(sh), new THREE.MeshBasicMaterial({ color: 0x7dfff0, side: THREE.DoubleSide }));
  R.arrow.rotation.x = -Math.PI / 2; R.arrow.position.z = -2.4;
  R.piv = new THREE.Group(); R.piv.add(R.arrow);
  R.g.add(R.acc, R.pulse, R.beam, R.piv, R.dot, R.halo);
  // beacon at the next move
  R.bc = new THREE.Group(); scene.add(R.bc); R.bc.visible = false;
  R.bcM = mats.beam(0xffffff, 1.2);
  R.bcBeam = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 32, 1, true), R.bcM);
  R.bcRing = new THREE.Mesh(new THREE.RingGeometry(.8, 1, 64), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }));
  R.bcRing.rotation.x = -Math.PI / 2; R.bcRing.position.y = .7;
  R.bcRing2 = R.bcRing.clone(); R.bcRing2.material = R.bcRing.material.clone();
  R.bc.add(R.bcBeam, R.bcRing, R.bcRing2);
  // guide line (straight line fallback)
  const gg = new THREE.BufferGeometry(); gg.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(6), 3));
  R.guide = new THREE.Line(gg, new THREE.LineDashedMaterial({ color: 0xff4d6d, dashSize: 8, gapSize: 6 })); R.guide.visible = false; scene.add(R.guide);
  // your real track
  R.MAXT = 40000;
  const tg = new THREE.BufferGeometry(); tg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(R.MAXT * 3), 3)); tg.setDrawRange(0, 0);
  R.trail = new THREE.Line(tg, new THREE.LineBasicMaterial({ color: 0x5ffbe0 })); scene.add(R.trail); R.trailN = 0;
  // comet tail: the last stretch you ran, as a bright fading ribbon
  R.tailPts = [];
  R.tail = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.ShaderMaterial({
    vertexShader: 'attribute float aA; varying float vA; void main(){ vA=aA; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }',
    fragmentShader: 'varying float vA; void main(){ gl_FragColor=vec4(vec3(.3,1.2,1.)*vA,1.); }',
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide }));
  R.tail.frustumCulled = false; scene.add(R.tail);
}
W.runner = function (x, z, acc, on) { S.runner.x = x; S.runner.z = z; S.acc = acc; if (on && !S.runnerOn) { S.rx = x; S.rz = z; } S.runnerOn = on; R.g.visible = on; };
W.beacon = function (m) {
  if (!m) { R.bc.visible = false; return; }
  R.bc.visible = true; R.bc.position.set(m.x, 0, m.z);
  const c = m.plan ? 0x36f1cd : m.type === 'uturn' ? 0x7dffe8 : (m.type === 'letter-start' || m.type === 'finish') ? 0xff7a3d : 0xffffff;
  R.bcM.uniforms.uC.value.setHex(c); R.bcRing.material.color.setHex(c); R.bcRing2.material.color.setHex(c);
};
W.guide = function (a, b) {
  if (!a) { R.guide.visible = false; return; }
  R.guide.geometry.attributes.position.array.set([a.x, 3, a.z, b.x, 3, b.z]); R.guide.geometry.attributes.position.needsUpdate = true;
  R.guide.computeLineDistances(); R.guide.visible = true;
};
W.trailAdd = function (x, z) {
  if (R.trailN >= R.MAXT) return;
  R.trail.geometry.attributes.position.array.set([x, 1.6, z], R.trailN * 3); R.trailN++;
  R.trail.geometry.setDrawRange(0, R.trailN); R.trail.geometry.attributes.position.needsUpdate = true;
  R.tailPts.push({ x, z }); if (R.tailPts.length > 30) R.tailPts.shift();
};
W.trailReset = function () { R.trailN = 0; R.trail.geometry.setDrawRange(0, 0); R.tailPts = []; };
function updateTail(w) {
  const p = R.tailPts.concat(S.runnerOn ? [{ x: S.rx, z: S.rz }] : []), n = p.length;
  if (n < 2) { R.tail.visible = false; return; }
  R.tail.visible = true;
  const pos = new Float32Array(n * 6), aa = new Float32Array(n * 2), idx = [];
  for (let i = 0; i < n; i++) {
    const a = p[Math.max(0, i - 1)], b = p[Math.min(n - 1, i + 1)], dx = b.x - a.x, dz = b.z - a.z, l = Math.hypot(dx, dz) || 1;
    const k = i / (n - 1), ww = w * (.15 + .85 * k), nx = -dz / l * ww, nz = dx / l * ww;
    pos.set([p[i].x + nx, 1.8, p[i].z + nz, p[i].x - nx, 1.8, p[i].z - nz], i * 6); aa[i * 2] = aa[i * 2 + 1] = k * k;
    if (i < n - 1) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
  }
  const g = R.tail.geometry; g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('aA', new THREE.BufferAttribute(aa, 1)); g.setIndex(idx);
}
const fx = [];
function buildFx() { W.dotTex = radialTex('rgba(255,255,255,1)', 'rgba(255,255,255,0)'); }
W.burst = function (x, z, color, n) {
  n = n || 220; const pos = new Float32Array(n * 3), vel = [];
  for (let i = 0; i < n; i++) { const a = Math.random() * 6.283, e = Math.random() * 1.3 + .15, s = 40 + Math.random() * 110; vel.push([Math.cos(a) * Math.cos(e) * s, Math.sin(e) * s * 1.5, Math.sin(a) * Math.cos(e) * s]); pos.set([x, 2, z], i * 3); }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const p = new THREE.Points(g, new THREE.PointsMaterial({ color, size: 8, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, map: W.dotTex, fog: false }));
  scene.add(p); fx.push({ kind: 'burst', o: p, vel, t: 0, life: 2.2 });
};
W.shock = function (x, z, color) {
  const m = new THREE.Mesh(new THREE.RingGeometry(.9, 1, 96), new THREE.MeshBasicMaterial({ color, transparent: true, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }));
  m.rotation.x = -Math.PI / 2; m.position.set(x, 2, z); scene.add(m); fx.push({ kind: 'shock', o: m, t: 0, life: 1.6 });
};

/* ---------- camera ---------- */
const cam = W.cam = { tx: 0, tz: 0, yaw: 0, pitch: 55, dist: 3000 };
const goal = W.goal = { ...cam };
W.follow = { dist: 340, pitch: 40 };
W.setCam = function (m) { if (m === 'free') { S.camPrev = S.cam === 'free' ? S.camPrev : S.cam; Object.assign(goal, cam); } S.cam = m; W.onCam && W.onCam(m); };
function fitBox(b, pitch) {
  const tv = Math.tan(camera.fov / 2 * D2R), v = S.view;
  return Math.max(b.hx / (tv * v.vw), b.hz * Math.sin(pitch * D2R) / (tv * v.vh), 300) * 1.12;
}
W.fitBox = fitBox;
function updateGoal(t) {
  if (S.cam === 'free' || !route) return;
  if (S.cam === 'follow' && S.runnerOn) {
    goal.tx = S.rx; goal.tz = S.rz; goal.yaw = S.heading; goal.pitch = W.follow.pitch; goal.dist = W.follow.dist;
  } else if (S.cam === 'top') {
    const b = S.mode !== 'intro' && S.runnerOn ? { cx: S.rx, cz: S.rz, hx: 450, hz: 450 } : route.box;
    goal.tx = b.cx; goal.tz = b.cz; goal.yaw = 0; goal.pitch = 88.5; goal.dist = fitBox(b, 88.5);
  } else {
    const b = route.wordBox; goal.tx = b.cx; goal.tz = b.cz; goal.pitch = 50; goal.dist = fitBox(b, 50);
    goal.yaw = RM ? 0 : Math.sin(t * .00005) * 30;
  }
}
W.intro = function () { // cinematic: start low between the letters and rise into the overview
  if (!route) return; const b = route.wordBox;
  Object.assign(cam, { tx: b.cx + b.hx * .9, tz: b.cz + 60, yaw: -95, pitch: 9, dist: 260 });
  S.introT = performance.now();
};
function stepCam(dt) {
  const slow = S.introT && performance.now() - S.introT < 6500;
  const k = 1 - Math.exp(-dt * (S.cam === 'free' ? 14 : slow ? .9 : 2.6));
  cam.tx += (goal.tx - cam.tx) * k; cam.tz += (goal.tz - cam.tz) * k;
  cam.yaw += Nav.wrap(goal.yaw - cam.yaw) * k; cam.pitch += (goal.pitch - cam.pitch) * k;
  cam.dist *= Math.exp(Math.log(goal.dist / cam.dist) * k);
  const p = clamp(cam.pitch, 6, 88.5) * D2R, y = cam.yaw * D2R, fx_ = Math.sin(y), fz = -Math.cos(y);
  const ahead = S.cam === 'follow' ? cam.dist * .2 : 0, lx = cam.tx + fx_ * ahead, lz = cam.tz + fz * ahead;
  camera.position.set(lx - fx_ * Math.cos(p) * cam.dist, Math.max(3, Math.sin(p) * cam.dist), lz - fz * Math.cos(p) * cam.dist);
  camera.lookAt(lx, 0, lz);
  const v = S.view; v.dx += (v.tdx - v.dx) * k; v.dy += (v.tdy - v.dy) * k;
  camera.setViewOffset(innerWidth, innerHeight, v.dx, v.dy, innerWidth, innerHeight);
  U.uFogD.value = .28 / cam.dist; scene.fog.density = U.uFogD.value;
  U.uW.value = clamp(cam.dist * .016, 5, 120); U.uH.value = clamp(cam.dist * .04, 16, 300);
  U.uRS.value = clamp(cam.dist / 380, 1, 7);
}
function gestures(canvas) {
  const ptrs = new Map(); let prev = null;
  const grab = () => { if (S.cam !== 'free') W.setCam('free'); S.lastTouch = performance.now(); };
  canvas.addEventListener('pointerdown', e => { canvas.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY }); prev = null; });
  canvas.addEventListener('pointermove', e => {
    if (!ptrs.has(e.pointerId)) return;
    const pv = ptrs.get(e.pointerId); ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 1) {
      const dx = e.clientX - pv.x, dy = e.clientY - pv.y; if (Math.abs(dx) + Math.abs(dy) < 1) return;
      grab(); S.introT = 0;
      if (e.buttons === 2 || e.ctrlKey || e.shiftKey) { goal.yaw -= dx * .3; goal.pitch = clamp(goal.pitch + dy * .25, 10, 88.5); return; }
      const s = goal.dist / innerHeight * 1.5, y = goal.yaw * D2R, c = Math.cos(y), sn = Math.sin(y), pf = Math.max(.35, Math.sin(clamp(goal.pitch, 10, 89) * D2R));
      goal.tx -= (dx * c - dy * sn / pf) * s; goal.tz -= (dx * sn + dy * c / pf) * s;
    } else if (ptrs.size === 2) {
      const [a, b] = [...ptrs.values()], cur = { my: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y), an: Math.atan2(b.y - a.y, b.x - a.x) };
      if (prev) {
        if (S.cam === 'follow') W.follow.dist = clamp(W.follow.dist * prev.d / cur.d, 90, 3000);
        else { grab(); goal.dist = clamp(goal.dist * prev.d / cur.d, 80, 40000); goal.yaw -= Nav.wrap((cur.an - prev.an) / D2R); goal.pitch = clamp(goal.pitch + (cur.my - prev.my) * .3, 10, 88.5); }
      }
      prev = cur;
    }
  });
  const up = e => { ptrs.delete(e.pointerId); prev = null; };
  canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('contextmenu', e => e.preventDefault());
  canvas.addEventListener('wheel', e => {
    e.preventDefault(); const f = Math.exp(e.deltaY * .0015);
    if (S.cam === 'follow') W.follow.dist = clamp(W.follow.dist * f, 90, 3000); else { grab(); S.introT = 0; goal.dist = clamp(goal.dist * f, 80, 40000); }
  }, { passive: false });
}

/* ---------- frame ---------- */
let ft = [], qT = 0;
W.frame = function (t, dt) {
  U.uTime.value = t / 1000;
  // smooth the marker towards the latest fix
  const k = 1 - Math.exp(-dt * 5);
  if (S.rx === undefined) { S.rx = S.runner.x; S.rz = S.runner.z; }
  S.rx += (S.runner.x - S.rx) * k; S.rz += (S.runner.z - S.rz) * k;
  if (S.cam === 'free' && S.mode !== 'intro' && t - S.lastTouch > 12000) W.setCam(S.camPrev === 'free' ? 'follow' : S.camPrev);
  updateGoal(t); stepCam(dt);
  sky.position.copy(camera.position); stars.position.copy(camera.position);
  const s = clamp(cam.dist * .011, 3.5, 70);
  if (S.runnerOn) {
    R.g.position.set(S.rx, 0, S.rz);
    R.dot.scale.setScalar(s * .55); R.dot.position.y = s * .6; R.halo.scale.setScalar(s * 5.5); R.halo.position.y = s * .6;
    const ph = (t / 1500) % 1; R.pulse.scale.setScalar(s * (1 + ph * 8)); R.pulse.material.opacity = (1 - ph) * .9; R.pulse.position.y = .9;
    R.beam.scale.set(s * .32, s * 16, s * .32); R.beam.position.y = s * 8;
    R.piv.scale.setScalar(s * .95); R.piv.position.y = 1.2; R.piv.rotation.y = -(S.heading || 0) * D2R;
    R.acc.scale.setScalar(Math.max(2, S.acc || 5)); R.acc.visible = !!S.showAcc;
    updateTail(s * .55);
  } else R.tail.visible = false;
  if (R.bc.visible) {
    const bs = clamp(cam.dist * .012, 4, 80), q = (t / 1200) % 1;
    R.bcBeam.scale.set(bs * .5, bs * 24, bs * .5); R.bcBeam.position.y = bs * 12;
    R.bcRing.scale.setScalar(bs * (1.2 + q * 3.4)); R.bcRing.material.opacity = 1 - q; R.bcRing2.scale.setScalar(bs * 1.3);
  }
  const rs = clamp(cam.dist * .012, 4, 60);
  for (const g of rings) { g.children[0].scale.setScalar(rs * (1.3 + Math.sin(t / 380) * .15)); g.userData.col.scale.set(rs * .25, rs * 7, rs * .25); g.userData.col.position.y = rs * 3.5; }
  const fade = clamp((cam.dist - 260) / 900, 0, 1);
  for (const sp of floaters) {
    if (sp.userData.pole) { const ps = clamp(cam.dist * .012, 3, 60); sp.scale.set(ps * .25, ps * 11, ps * .25); sp.position.y = ps * 5.5; continue; }
    if (sp.userData.pin) { const ps = clamp(cam.dist * .035, 14, 260); sp.scale.set(ps * sp.userData.aspect, ps, 1); sp.position.y = clamp(cam.dist * .012, 3, 60) * 11 + ps * .6; continue; }
    sp.position.y = sp.userData.base + (RM ? 0 : Math.sin(t / 900 + sp.userData.base) * sp.userData.size * .05);
    sp.material.opacity = .12 + fade * .88;
  }
  const lf = clamp((cam.dist - 700) / 1600, 0, 1) * (1 - clamp((cam.dist - 14000) / 6000, 0, 1)), ls = clamp(cam.dist * .022, 40, 300);
  for (const l of labels) { l.material.opacity = lf * .55; l.visible = lf > .02; l.scale.set(ls * l.userData.aspect, ls, 1); l.position.y = ls * 1.4; }
  for (let i = fx.length - 1; i >= 0; i--) {
    const f = fx[i]; f.t += dt; const u = f.t / f.life;
    if (f.kind === 'burst') {
      const a = f.o.geometry.attributes.position.array;
      f.vel.forEach((v, j) => { v[1] -= 55 * dt; a[j * 3] += v[0] * dt; a[j * 3 + 1] = Math.max(1, a[j * 3 + 1] + v[1] * dt); a[j * 3 + 2] += v[2] * dt; });
      f.o.geometry.attributes.position.needsUpdate = true; f.o.material.opacity = Math.max(0, 1 - u); f.o.material.size = clamp(cam.dist * .014, 4, 50);
    } else { f.o.scale.setScalar(10 + u * clamp(cam.dist * .9, 200, 1600)); f.o.material.opacity = Math.max(0, 1 - u) ; }
    if (u >= 1) { scene.remove(f.o); f.o.geometry.dispose(); fx.splice(i, 1); }
  }
  if (composer && W.quality > 0) composer.render(dt); else renderer.render(scene, camera);
  // adaptive quality: drop resolution, then the glow, if the phone struggles
  ft.push(dt); if (ft.length > 90) ft.shift();
  if (t - qT > 3000 && ft.length >= 90 && t > 6000) {
    qT = t; const avg = ft.reduce((a, b) => a + b, 0) / ft.length;
    if (avg > 1 / 26 && W.quality > 0) { W.quality--; applyPR(); W.resize(); ft = []; }
  }
};
W.camera = () => camera;
})();
