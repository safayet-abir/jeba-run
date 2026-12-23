/* Uttara street network: road shapes and names, a spatial index for "which road am I on",
   and shortest paths along real streets (Dijkstra) for directions to the start or back to the route. */
(function (root) {
  'use strict';
  const NO_ROUTE = { motorway: 1 };                 // elevated BRT line: drawn, never routed on
  const SLOW = { trunk: 1.35, primary: 1.15 };     // big roads cost a little more for a runner

  function load(data, proj) {
    const [LON0, LAT0] = data.base;
    const ll = (ix, iy) => [LAT0 + iy / 1e5, LON0 + ix / 1e5];
    const roads = [], nodeKey = new Map(), nx = [], nz = [], adj = [];
    const node = (ix, iy) => {
      const k = ix * 100003 + iy; let id = nodeKey.get(k);
      if (id === undefined) { id = nx.length; nodeKey.set(k, id); const [la, lo] = ll(ix, iy), [x, z] = proj.fwd(la, lo); nx.push(x); nz.push(z); adj.push([]); }
      return id;
    };
    const segs = []; // [a, b, road]
    for (const [ci, ei, bi, ai, flat] of data.roads) {
      const cls = data.cls[ci], r = { cls, en: ei >= 0 ? data.names[ei] : '', bn: bi >= 0 ? data.names[bi] : '', area: ai >= 0 ? data.areas[ai] : '', nodes: [] };
      let ix = 0, iy = 0;
      for (let i = 0; i < flat.length; i += 2) { ix += flat[i]; iy += flat[i + 1]; r.nodes.push(node(ix, iy)); }
      const ri = roads.length; roads.push(r);
      const w = NO_ROUTE[cls] ? 0 : (SLOW[cls] || 1);
      for (let i = 0; i < r.nodes.length - 1; i++) {
        const a = r.nodes[i], b = r.nodes[i + 1], L = Math.hypot(nx[b] - nx[a], nz[b] - nz[a]);
        const si = segs.length; segs.push([a, b, ri, L]);
        if (w) { adj[a].push(b, L * w, si); adj[b].push(a, L * w, si); }
      }
    }
    // spatial grid of segments, 80 m cells
    const C = 80, grid = new Map();
    const cell = (cx, cz) => cx * 65536 + cz;
    segs.forEach((s, i) => {
      const x0 = Math.min(nx[s[0]], nx[s[1]]), x1 = Math.max(nx[s[0]], nx[s[1]]), z0 = Math.min(nz[s[0]], nz[s[1]]), z1 = Math.max(nz[s[0]], nz[s[1]]);
      for (let cx = Math.floor(x0 / C); cx <= Math.floor(x1 / C); cx++) for (let cz = Math.floor(z0 / C); cz <= Math.floor(z1 / C); cz++) {
        const k = cell(cx, cz); let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(i);
      }
    });
    // keep routing on the main connected network (tiny islands of unconnected lanes are skipped)
    const comp = new Int32Array(nx.length).fill(-1); let bigC = -1, bigN = 0;
    for (let s0 = 0, c = 0; s0 < nx.length; s0++) {
      if (comp[s0] >= 0 || !adj[s0].length) continue;
      const st = [s0]; comp[s0] = c; let k = 0;
      while (st.length) { const v = st.pop(); k++; const a = adj[v]; for (let i = 0; i < a.length; i += 3) if (comp[a[i]] < 0) { comp[a[i]] = c; st.push(a[i]); } }
      if (k > bigN) { bigN = k; bigC = c; } c++;
    }
    const mainSeg = si => comp[segs[si][0]] === bigC;
    const bg = (data.bg || []).map(([kind, flat]) => { const pts = []; let ix = 0, iy = 0; for (let i = 0; i < flat.length; i += 2) { ix += flat[i]; iy += flat[i + 1]; const [la, lo] = ll(ix, iy); pts.push(proj.fwd(la, lo)); } return { kind, pts }; });
    const labels = (data.labels || []).map(([n, ix, iy]) => { const [la, lo] = ll(ix, iy), [x, z] = proj.fwd(la, lo); return { n, x, z }; });
    const outline = (data.outline || []).map(([ix, iy]) => { const [la, lo] = ll(ix, iy); return proj.fwd(la, lo); });
    let mnx = 1e9, mxx = -1e9, mnz = 1e9, mxz = -1e9; outline.forEach(([x, z]) => { mnx = Math.min(mnx, x); mxx = Math.max(mxx, x); mnz = Math.min(mnz, z); mxz = Math.max(mxz, z); });
    const city = { roads, segs, nx, nz, adj, bg, labels, outline, box: { x0: mnx, x1: mxx, z0: mnz, z1: mxz }, proj };

    /* nearest road to a point, within maxD metres */
    city.snap = (x, z, maxD, routableOnly) => {
      maxD = maxD || 60; const r = Math.ceil(maxD / C), cx0 = Math.floor(x / C), cz0 = Math.floor(z / C);
      let best = null; const seen = new Set();
      for (let cx = cx0 - r; cx <= cx0 + r; cx++) for (let cz = cz0 - r; cz <= cz0 + r; cz++) {
        const a = grid.get(cell(cx, cz)); if (!a) continue;
        for (const si of a) {
          if (seen.has(si)) continue; seen.add(si);
          const s = segs[si]; if (routableOnly && (NO_ROUTE[roads[s[2]].cls] || !mainSeg(si))) continue;
          const ax = nx[s[0]], az = nz[s[0]], dx = nx[s[1]] - ax, dz = nz[s[1]] - az, L2 = dx * dx + dz * dz || 1e-9;
          let t = ((x - ax) * dx + (z - az) * dz) / L2; t = t < 0 ? 0 : t > 1 ? 1 : t;
          const px = ax + dx * t, pz = az + dz * t, d = Math.hypot(x - px, z - pz);
          if (d <= maxD && (!best || d < best.d)) best = { si, t, d, x: px, z: pz, road: roads[s[2]] };
        }
      }
      return best;
    };
    city.inside = (x, z) => x > mnx - 300 && x < mxx + 300 && z > mnz - 300 && z < mxz + 300;
    city.roadName = r => r ? (r.en || r.bn || 'Unnamed lane') : '';

    /* Dijkstra from a snapped point; returns a function that gives the street path to any other snapped point */
    city.paths = (from, limit) => {
      limit = limit || 9000;
      const n = nx.length, dist = new Float64Array(n).fill(Infinity), prev = new Int32Array(n).fill(-1), pseg = new Int32Array(n).fill(-1);
      const heap = []; // [d, node]
      const push = (d, v) => { heap.push([d, v]); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
      const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
      const s = segs[from.si];
      const seed = (v, d) => { if (d < dist[v]) { dist[v] = d; prev[v] = -2; pseg[v] = from.si; push(d, v); } };
      seed(s[0], from.t * s[3]); seed(s[1], (1 - from.t) * s[3]);
      while (heap.length) {
        const [d, v] = pop(); if (d > dist[v]) continue; if (d > limit) break;
        const a = adj[v];
        for (let i = 0; i < a.length; i += 3) { const w = a[i], nd = d + a[i + 1]; if (nd < dist[w]) { dist[w] = nd; prev[w] = v; pseg[w] = a[i + 2]; push(nd, w); } }
      }
      const api = {
        cost(to) { const t = segs[to.si]; if (to.si === from.si) return Math.abs(to.t - from.t) * t[3]; return Math.min(dist[t[0]] + to.t * t[3], dist[t[1]] + (1 - to.t) * t[3]); },
        path(to) {
          // street path: [[x,z], ...] with road index per leg, from the start point to the target point
          const t = segs[to.si];
          if (to.si === from.si) return { xy: [[from.x, from.z], [to.x, to.z]], legs: [t[2]], len: Math.abs(to.t - from.t) * t[3] };
          const viaA = dist[t[0]] + to.t * t[3], viaB = dist[t[1]] + (1 - to.t) * t[3];
          let v = viaA <= viaB ? t[0] : t[1]; if (!isFinite(dist[v])) return null;
          const nodes = [], rd = [];
          while (v >= 0) { nodes.push(v); rd.push(pseg[v] >= 0 ? segs[pseg[v]][2] : -1); if (prev[v] === -2) break; v = prev[v]; }
          nodes.reverse(); rd.reverse();
          const xy = [[from.x, from.z]], legs = [];
          legs.push(segs[from.si][2]);
          nodes.forEach((v, i) => { xy.push([nx[v], nz[v]]); if (i > 0) legs.push(rd[i]); });
          xy.push([to.x, to.z]); legs.push(t[2]);
          return { xy, legs, len: Math.min(viaA, viaB) };
        }
      };
      return api;
    };

    /* turn a street path into steps with road names (for the cue engine) */
    city.steps = (p) => {
      const steps = []; let d = 0;
      for (let i = 0; i < p.xy.length - 1; i++) {
        const L = Math.hypot(p.xy[i + 1][0] - p.xy[i][0], p.xy[i + 1][1] - p.xy[i][1]);
        const r = roads[p.legs[i]] || {}, nm = r.en || r.bn || 'unnamed lane';
        const last = steps[steps.length - 1];
        if (last && last.road === nm) last.m += L; else steps.push({ d, m: L, road: nm, en: r.en || (r.bn ? '' : 'unnamed lane') || nm, area: r.area || '' });
        d += L;
      }
      steps.forEach(s => { if (!s.en) s.en = s.road; });
      return steps;
    };
    return city;
  }
  const API = { load };
  if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.City = API;
})(typeof self !== 'undefined' ? self : this);
