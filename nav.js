/* Route model, turn detection and GPS-to-route matching. No DOM, so it also runs in Node for tests. */
(function (root) {
  'use strict';
  const D2R = Math.PI / 180;

  function projector(lat0, lon0) {
    const kx = 111320 * Math.cos(lat0 * D2R), ky = 110540;
    return {
      fwd: (lat, lon) => [(lon - lon0) * kx, -(lat - lat0) * ky], // x east, z south (metres)
      inv: (x, z) => [lat0 - z / ky, lon0 + x / kx]
    };
  }
  // compass bearing (deg, clockwise from north) from a to b in local x/z
  const bearing = (ax, az, bx, bz) => (Math.atan2(bx - ax, -(bz - az)) / D2R + 360) % 360;
  const wrap = a => ((a + 180) % 360 + 360) % 360 - 180;
  const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
  const compass = b => COMPASS[Math.round(((b % 360) + 360) % 360 / 45) % 8];

  function build(data) {
    // data: {name, title?, pts:[[lat,lon]], parts?:[{kind,letter,i0,i1}], steps?:[{d,m,road,en}], wpts?:[{lat,lon,name}]}
    // data.xy (local metres) + data.proj lets a planned street path be built in the same frame as the map
    if (data.xy) data = { ...data, pts: data.xy.map(([x, z]) => data.proj.inv(x, z)) };
    const raw = data.pts.filter((p, i, a) => i === 0 || p[0] !== a[i - 1][0] || p[1] !== a[i - 1][1]);
    let la = 0, lo = 0; raw.forEach(p => { la += p[0]; lo += p[1]; });
    const pr = data.proj || projector(la / raw.length, lo / raw.length);
    const P = []; let d = 0;
    raw.forEach((p, i) => {
      const [x, z] = pr.fwd(p[0], p[1]);
      if (i) d += Math.hypot(x - P[i - 1].x, z - P[i - 1].z);
      P.push({ x, z, lat: p[0], lon: p[1], d });
    });
    const total = d;
    // map original indices to distances (index remap after dedupe)
    const idxMap = []; { let j = -1; data.pts.forEach((p, i, a) => { if (i === 0 || p[0] !== a[i - 1][0] || p[1] !== a[i - 1][1]) j++; idxMap[i] = j; }); }
    let parts = (data.parts && data.parts.length)
      ? data.parts.map(p => ({ kind: p.kind, letter: p.letter || null, d0: P[idxMap[p.i0]].d, d1: P[idxMap[p.i1]].d }))
      : [{ kind: 'route', letter: null, d0: 0, d1: total }];
    parts = parts.filter(p => p.d1 - p.d0 > 1);
    const route = { name: data.name || 'Route', title: data.title || data.name || 'Route', start: data.start || 'Start', finish: data.finish || 'Finish', P, total, parts, proj: pr };
    route.at = dist => pointAt(route, dist);
    route.steps = (data.steps || []).map(s => ({ ...s, d: s.d * (total / (data.steps.reduce((a, b) => a + b.m, 0) || total)) }));
    route.maneuvers = detectManeuvers(route);
    route.wpts = (data.wpts || []).map(w => { const [x, z] = pr.fwd(w.lat, w.lon); return { ...w, x, z }; });
    route.letters = parts.filter(p => p.kind === 'letter');
    return route;
  }

  function segAt(route, dist) {
    const P = route.P; let lo = 0, hi = P.length - 1;
    if (dist <= 0) return 0; if (dist >= route.total) return P.length - 2;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (P[m].d <= dist) lo = m; else hi = m; }
    return lo;
  }
  function pointAt(route, dist) {
    const P = route.P; dist = Math.max(0, Math.min(route.total, dist));
    const i = segAt(route, dist), a = P[i], b = P[i + 1] || a;
    const L = b.d - a.d || 1, t = (dist - a.d) / L;
    return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t, i, hd: bearing(a.x, a.z, b.x, b.z) };
  }
  function headingAround(route, dist, span) {
    const a = pointAt(route, dist - span), b = pointAt(route, dist + span);
    return bearing(a.x, a.z, b.x, b.z);
  }

  // Douglas-Peucker on local coords, returns kept indices
  function simplify(P, tol) {
    const keep = new Uint8Array(P.length); keep[0] = keep[P.length - 1] = 1;
    const stack = [[0, P.length - 1]];
    while (stack.length) {
      const [s, e] = stack.pop(); let md = 0, mi = -1;
      const ax = P[s].x, az = P[s].z, bx = P[e].x, bz = P[e].z, L = Math.hypot(bx - ax, bz - az);
      for (let i = s + 1; i < e; i++) {
        const dd = L < 1e-6 ? Math.hypot(P[i].x - ax, P[i].z - az)
          : Math.abs((bx - ax) * (az - P[i].z) - (ax - P[i].x) * (bz - az)) / L;
        // out-and-back: points beyond the chord also matter (handled by along-chord check)
        const t = L < 1e-6 ? 0 : ((P[i].x - ax) * (bx - ax) + (P[i].z - az) * (bz - az)) / (L * L);
        const dd2 = t < 0 ? Math.hypot(P[i].x - ax, P[i].z - az) : t > 1 ? Math.hypot(P[i].x - bx, P[i].z - bz) : dd;
        if (dd2 > md) { md = dd2; mi = i; }
      }
      if (md > tol && mi > 0) { keep[mi] = 1; stack.push([s, mi], [mi, e]); }
    }
    const out = []; keep.forEach((k, i) => k && out.push(i)); return out;
  }

  function classify(a) {
    const s = a > 0 ? 'right' : 'left', m = Math.abs(a);
    if (m >= 140) return { type: 'uturn', side: s, text: 'Turn around' };
    if (m >= 60) return { type: 'turn', side: s, text: 'Turn ' + s };
    if (m >= 28) return { type: 'slight', side: s, text: 'Bear ' + s };
    return null;
  }

  function detectManeuvers(route) {
    const P = route.P, ks = simplify(P, 4);
    let cands = [];
    for (let k = 1; k < ks.length - 1; k++) {
      const v = P[ks[k]], prevD = P[ks[k - 1]].d, nextD = P[ks[k + 1]].d;
      const back = Math.min(20, (v.d - prevD) * 0.9), fwd = Math.min(20, (nextD - v.d) * 0.9);
      const a = pointAt(route, v.d - back), b = pointAt(route, v.d + fwd);
      const hin = bearing(a.x, a.z, v.x, v.z), hout = bearing(v.x, v.z, b.x, b.z);
      cands.push({ d: v.d, x: v.x, z: v.z, ang: wrap(hout - hin), hin, hout });
    }
    // merge turns closer than 15 m (jogs, corner cuts) into one
    const merged = [];
    for (const c of cands) {
      const last = merged[merged.length - 1];
      if (last && c.d - last.end < 15 && Math.abs(c.ang) > 10 && Math.abs(last.ang) > 10) {
        last.ang = wrap(last.ang + c.ang); last.hout = c.hout; last.end = c.d;
        if (Math.abs(c.ang) > Math.abs(last.angMax)) { last.angMax = c.ang; last.x = c.x; last.z = c.z; last.d = c.d; }
      } else merged.push({ ...c, end: c.d, angMax: c.ang });
    }
    const out = [];
    for (const m of merged) {
      const k = classify(Math.abs(m.angMax) >= 140 ? m.angMax : m.ang);
      if (!k) continue;
      out.push({ ...k, d: m.d, x: m.x, z: m.z, ang: m.ang, hout: m.hout, dir: compass(m.hout) });
    }
    // road names from steps (step starting nearest to the maneuver)
    const steps = route.steps;
    const stepAt = dd => { let s = null; for (const st of steps) { if (st.d <= dd + 0.5) s = st; else break; } return s; };
    route.stepAt = stepAt;
    for (const m of out) {
      let best = null, bd = 45;
      for (const st of steps) { const e = Math.abs(st.d - m.d); if (e < bd) { bd = e; best = st; } }
      const st = best || stepAt(m.d + 12);
      if (st) { m.road = st.en || st.road; m.roadLocal = st.road !== m.road && !/Avenue|Highway|Road|Lane/i.test(st.road) ? st.road : ''; m.area = st.area || ''; }
    }
    // letter start / end events
    const ev = [];
    route.parts.forEach((p, i) => {
      if (p.kind === 'letter') {
        ev.push({ type: 'letter-start', d: p.d0, letter: p.letter, part: i, dir: compass(headingAround(route, p.d0 + 15, 10)), ...pick(pointAt(route, p.d0)) });
        ev.push({ type: 'letter-end', d: p.d1, letter: p.letter, part: i, ...pick(pointAt(route, p.d1)) });
      }
    });
    ev.push({ type: 'finish', d: route.total, ...pick(pointAt(route, route.total)) });
    // a letter that starts with a turn: one combined cue ("Start letter A · turn around")
    for (const e of ev) if (e.type === 'letter-start') {
      const k = out.findIndex(m => Math.abs(m.d - e.d) < 10 && !m.merged);
      if (k >= 0) { e.turn = out[k]; out[k].merged = true; }
    }
    // drop tiny wiggles right at the finish
    for (let k = out.length - 1; k >= 0; k--) if (route.total - out[k].d < 25 && out[k].type === 'slight') out.splice(k, 1);
    const all = out.concat(ev).sort((a, b) => a.d - b.d || (a.type === 'letter-end' ? -1 : 1));
    all.forEach((m, i) => m.id = i);
    return all;
  }
  const pick = p => ({ x: p.x, z: p.z });

  /* Matches GPS fixes to the route. Keeps a progress value (metres along the route)
     and prefers moving forward, so out-and-back strokes (E bars, A bar) are followed in order. */
  class Tracker {
    constructor(route, prog) {
      this.r = route; this.prog = prog || 0; this.locked = prog > 0; this.offCount = 0; this.off = false;
      this.minToU = {}; this.warned = {};
    }
    match(x, z, opts) {
      const P = this.r.P, locked = this.locked, prog = this.prog;
      let best = null;
      for (let i = 0; i < P.length - 1; i++) {
        const a = P[i], b = P[i + 1], dx = b.x - a.x, dz = b.z - a.z, L2 = dx * dx + dz * dz || 1e-9;
        let t = ((x - a.x) * dx + (z - a.z) * dz) / L2; t = t < 0 ? 0 : t > 1 ? 1 : t;
        const px = a.x + dx * t, pz = a.z + dz * t, d = Math.hypot(x - px, z - pz);
        const along = a.d + (b.d - a.d) * t;
        let cost = d;
        if (locked) cost += along < prog ? (prog - along) * 0.6 : Math.max(0, along - prog - 25) * 0.05;
        else cost += along * 0.002;
        if (opts && opts.window && (along < prog - 30 || along > prog + opts.window)) continue;
        if (!best || cost < best.cost) best = { cost, d, along, x: px, z: pz, i };
      }
      return best;
    }
    update(x, z, acc) {
      const tol = Math.max(30, Math.min(60, (acc || 10) * 1.3));
      const m = this.match(x, z);
      const ev = [];
      if (!m) return { ev };
      if (m.d <= tol) {
        const before = this.prog;
        if (!this.locked || m.along >= this.prog - 15) this.prog = this.locked ? Math.max(this.prog - 15, m.along) : m.along;
        this.locked = true; this.offCount = 0;
        if (this.off) { this.off = false; ev.push({ type: 'back-on' }); }
        // U-turn short check
        for (const mv of this.r.maneuvers) {
          if (mv.type !== 'uturn') continue;
          if (this.prog > mv.d - 80 && before < mv.d + 40) {
            const dd = Math.hypot(x - mv.x, z - mv.z);
            this.minToU[mv.id] = Math.min(this.minToU[mv.id] ?? 1e9, dd);
          }
          if (!this.warned[mv.id] && before < mv.d + 40 && this.prog >= mv.d + 40 && (this.minToU[mv.id] ?? 1e9) > 28) {
            this.warned[mv.id] = 1; ev.push({ type: 'short-turn', m: mv, by: Math.round(this.minToU[mv.id]) });
          }
        }
      } else {
        this.offCount++;
        if (this.offCount >= 2 && !this.off) { this.off = true; ev.push({ type: 'off' }); }
      }
      // rejoin target: best point ahead of where you left the route
      const rejoin = this.off ? (this.match(x, z, { window: 600 }) || m) : null;
      return { m, prog: this.prog, off: this.off, offDist: m.d, rejoin, ev };
    }
  }

  const API = { build, Tracker, pointAt, headingAround, bearing, wrap, compass, projector, simplify };
  if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.Nav = API;
})(typeof self !== 'undefined' ? self : this);
