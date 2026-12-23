/* JEBA live run guide: GPS, street-by-street directions, turn cues, HUD, simulation, GPX loading. */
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
const km = m => (Math.max(0, m) / 1000).toFixed(2);
const fmtT = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
const fmtPace = spk => (!isFinite(spk) || spk <= 0 || spk > 1800) ? '–' : Math.floor(spk / 60) + ':' + String(Math.round(spk % 60) % 60).padStart(2, '0');
const fmtD = m => m >= 1000 ? [(m / 1000).toFixed(m >= 10000 ? 0 : 1), 'km'] : [String(m < 100 ? Math.max(0, Math.round(m / 5) * 5) : Math.round(m / 10) * 10), 'm'];
const CPROJ = Nav.projector(23.867, 90.38); // one map frame for all of Uttara

/* ---------------- state ---------------- */
let base = null, route = null, city = null, cityData = null, routeId = 'jeba', custom = false;
const S = {
  mode: 'intro', src: null, started: false, paused: false, finished: false, counting: false,
  startD: 0, startNear: false, t0: 0, tPaused: 0, pauseAt: 0,
  tracker: null, prog: 0, fix: null, off: false, plan: null, planAt: 0,
  track: [], said: {}, lastSay: {}, fixes: [], walked: 0,
  voice: store.get('voice') !== false, simMult: 8, watch: null, wake: null, kf: null
};
const WS = World.state;

/* ---------------- GPS clean-up ---------------- */
// A small Kalman-style filter: weights each fix by its accuracy and throws out impossible jumps.
function filterFix(x, z, acc, t) {
  // Position + velocity filter: smooths GPS scatter without lagging behind a runner.
  const k = S.kf;
  if (!k || t - k.t > 30000) { S.kf = { x, z, vx: 0, vz: 0, P: acc * acc, t, rej: 0 }; return { x, z, acc }; }
  const dt = Math.min(10, Math.max(.2, (t - k.t) / 1000)), jump = Math.hypot(x - k.x, z - k.z), v = jump / dt;
  if (v > 10 && jump > acc + 25 && k.rej < 3) { k.rej++; return null; } // >36 km/h: a GPS jump, not a runner
  k.rej = 0;
  const px = k.x + k.vx * dt, pz = k.z + k.vz * dt;
  const P = k.P + (2.5 * dt) ** 2 + 4, K = P / (P + acc * acc), B = K * K / (2 - K) / dt;
  const ex = x - px, ez = z - pz;
  k.x = px + ex * K; k.z = pz + ez * K; k.vx += ex * B; k.vz += ez * B;
  const sp = Math.hypot(k.vx, k.vz); if (sp > 7) { k.vx *= 7 / sp; k.vz *= 7 / sp; }
  k.P = (1 - K) * P; k.t = t;
  return { x: k.x, z: k.z, acc: Math.sqrt(k.P) };
}

/* ---------------- each GPS fix ---------------- */
function onFix(f) {
  if (!route) return;
  const t = f.t || Date.now();
  const [rx, rz] = f.x != null ? [f.x, f.z] : route.proj.fwd(f.lat, f.lon);
  const rawAcc = f.acc || 10;
  gpsBadge(rawAcc);
  if (rawAcc > 100 && S.src === 'gps') { World.runner(rx, rz, rawAcc, true); WS.showAcc = true; banner('Weak GPS (±' + Math.round(rawAcc) + ' m). Step into the open for a moment…', 'info', 'gps'); return; }
  if (S.gpsMsg) clearBanner('gps');
  const ff = filterFix(rx, rz, rawAcc, t); if (!ff) return;
  const fix = { x: ff.x, z: ff.z, acc: Math.max(ff.acc, 4), t, lat: f.lat, lon: f.lon, spd: 0 };
  const prev = S.fix; S.fix = fix;
  if (prev) { const d = Math.hypot(fix.x - prev.x, fix.z - prev.z); fix.spd = d / Math.max(.2, (t - prev.t) / 1000); if (d < 80) S.walked += d; }
  World.runner(fix.x, fix.z, rawAcc, true); WS.showAcc = S.src === 'gps';
  if (fix.spd > 1.2 && prev) S.course = Nav.bearing(prev.x, prev.z, fix.x, fix.z);
  S.fixes.push(fix); while (S.fixes.length > 2 && t - S.fixes[0].t > 30000) S.fixes.shift();
  roadChip(fix);
  if (S.mode === 'explore') return explore(fix);
  if (S.counting) return;
  if (!S.started) return preStart(fix);
  if (S.paused || S.finished) return;
  addTrail(fix);
  const r = S.tracker.update(fix.x, fix.z, rawAcc);
  S.prog = S.tracker.prog; World.U.uProg.value = S.prog;
  for (const ev of r.ev) handleEvent(ev);
  S.off = r.off;
  if (S.off) {
    const p = ensurePlan('rejoin', fix);
    if (p) WS.heading = Nav.headingAround(p.route, p.tracker.prog + 12, 12);
    else if (r.rejoin) WS.heading = Nav.bearing(fix.x, fix.z, r.rejoin.x, r.rejoin.z);
  } else {
    if (S.plan) dropPlan();
    WS.heading = Nav.headingAround(route, S.prog + 12, 12);
  }
  cues();
  saveRun();
}

/* ---------------- street plans: to the start, or back to the route ---------------- */
function makePlan(kind, fix) {
  if (!city || !city.inside(fix.x, fix.z)) return null;
  const from = city.snap(fix.x, fix.z, 150, true); if (!from) return null;
  const P = city.paths(from, 15000);
  let to = null, targetD = S.startD;
  if (kind === 'rejoin') {
    let best = null;
    for (let d = Math.max(0, S.prog - 20); d <= Math.min(route.total, S.prog + 700); d += 15) {
      const p = route.at(d), s = city.snap(p.x, p.z, 25, true); if (!s) continue;
      const c = P.cost(s) + Math.max(0, d - S.prog) * .35; if (isFinite(c) && (!best || c < best.c)) best = { c, s, d };
    }
    if (!best) return null; to = best.s; targetD = best.d;
  } else {
    const p = route.at(S.startD); to = city.snap(p.x, p.z, 60, true); if (!to) return null;
  }
  const path = P.path(to); if (!path || path.len > 15000 || path.xy.length < 2) return null;
  const xy = [[fix.x, fix.z]].concat(path.xy);
  const steps = city.steps({ xy, legs: [path.legs[0]].concat(path.legs) });
  const r = Nav.build({ xy, proj: CPROJ, steps, name: kind, start: '', finish: '' });
  if (r.total < 5) return null;
  const tr = new Nav.Tracker(r, 0); tr.locked = true;
  return { route: r, tracker: tr, said: {}, kind, targetD, t: Date.now(), offN: 0 };
}
function ensurePlan(kind, fix) {
  let p = S.plan;
  if (p && p.kind === kind) {
    const u = p.tracker.update(fix.x, fix.z, fix.acc);
    World.U.uPlanProg.value = p.tracker.prog;
    const stale = u.off || (kind === 'rejoin' && Date.now() - p.t > 60000);
    if (!stale) return p;
    if (Date.now() - S.planAt < 6000) return p;
  } else if (p && Date.now() - S.planAt < 1500) return p;
  S.planAt = Date.now();
  p = makePlan(kind, fix);
  S.plan = p; World.setPlan(p ? p.route : null); World.U.uPlanProg.value = 0;
  if (p) { p.tracker.update(fix.x, fix.z, fix.acc); World.U.uPlanProg.value = p.tracker.prog; if (kind === 'rejoin') say('Off route. Follow the cyan path back. ' + spokenTotal(p.route.total)); }
  return p;
}
function dropPlan() { S.plan = null; World.setPlan(null); }
const spokenTotal = m => m >= 1000 ? (m / 1000).toFixed(1) + ' kilometers to go.' : Math.round(m / 10) * 10 + ' meters to go.';

/* ---------------- before the start ---------------- */
function preStart(fix) {
  if (S.startNear) {
    const t = new Nav.Tracker(route, 0), m = t.match(fix.x, fix.z);
    // start at the nearest point of the route; snap to a letter start if one is within 150 m ahead
    let d = m ? m.along : 0; const l = route.letters.find(l => l.d0 >= d - 5 && l.d0 - d < 150); if (l) d = l.d0;
    S.startD = d; S.startNear = false; toast('Starting at the ' + km(d) + ' km mark' + (l ? ', the start of letter ' + l.letter : ''));
  }
  const tgt = route.at(S.startD), d = Math.hypot(fix.x - tgt.x, fix.z - tgt.z);
  if (d <= Math.max(35, Math.min(60, fix.acc * 1.2))) { dropPlan(); World.guide(null); return countdown(); }
  const p = ensurePlan('start', fix);
  if (p) {
    World.guide(null);
    WS.heading = Nav.headingAround(p.route, p.tracker.prog + 12, 12);
    if (!S.said.goStart) { S.said.goStart = 1; say(`The start is ${spokenTotal(p.route.total - p.tracker.prog).replace(' to go.', '')} away by road. Follow the cyan path.`); }
    cueCtx({ r: p.route, prog: p.tracker.prog, said: p.said, plan: p });
  } else {
    // outside the street map: point straight at the start
    WS.heading = Nav.bearing(fix.x, fix.z, tgt.x, tgt.z); World.guide(fix, tgt);
    const [dv, du] = fmtD(d);
    setTurn({ icon: 'go', dist: dv, unit: du, text: 'Go to the start', road: startLabel(), next: 'Head ' + Nav.compass(WS.heading), p: 0 });
    if (!S.said.goStart) { S.said.goStart = 1; say(`The start is ${du === 'km' ? dv + ' kilometers' : dv + ' meters'} to the ${Nav.compass(WS.heading)}.`); }
  }
  setWhere('Not started · ' + startLabel());
}
function startLabel() { if (S.startD <= 0) return route.start; const p = route.parts.find(p => Math.abs(p.d0 - S.startD) < 1); return p && p.letter ? 'start of letter ' + p.letter : 'the ' + km(S.startD) + ' km mark'; }
function countdown() {
  if (S.counting) return; S.counting = true;
  const c = $('count'), seq = ['3', '2', '1', 'GO'];
  say('Three. Two. One. Go!');
  seq.forEach((s, i) => setTimeout(() => {
    c.innerHTML = `<b class="a${s === 'GO' ? ' go' : ''}">${s}</b>`; vibrate(s === 'GO' ? [300] : [60]);
    if (s === 'GO') { setTimeout(() => { c.innerHTML = ''; }, 800); S.counting = false; beginRun(); }
  }, RM ? 0 : i * 800));
}
function beginRun() {
  S.started = true; S.t0 = Date.now(); S.tPaused = 0;
  S.tracker = new Nav.Tracker(route, S.startD); S.tracker.locked = true;
  S.prog = S.startD; World.U.uProg.value = S.prog;
  route.maneuvers.forEach(m => { if (m.d <= S.startD + 2 && !(m.type === 'letter-start' && Math.abs(m.d - S.startD) < 2)) S.said[m.id] = 3; });
  World.guide(null); dropPlan();
  const st = route.stepAt ? route.stepAt(S.startD + 5) : null, dir = Nav.compass(Nav.headingAround(route, S.startD + 15, 12));
  setTimeout(() => say(`Head ${dir}${st && enName(st.en) ? ' on ' + st.en : ''}.`), 900);
  flashCard(); World.shock(WS.runner.x, WS.runner.z, 0x36f1cd); saveRun(); cues();
}

/* ---------------- events from the route tracker ---------------- */
function handleEvent(ev) {
  if (ev.type === 'off') { vibrate([300, 120, 300]); banner('Off route. Follow the cyan path back to the route.', '', 'off'); }
  if (ev.type === 'back-on') { clearBanner('off'); dropPlan(); say('Back on route.'); toast('Back on route'); }
  if (ev.type === 'short-turn') {
    banner(`You turned back about ${ev.by} m before the end of that stroke. Go back to the ring if you can, so the line is not short on the map.`, '', 'short');
    setTimeout(() => clearBanner('short'), 15000);
    sayOnce('short' + ev.m.id, 'You turned back early. Go back to the end of the stroke if you can.', 0); vibrate([200, 100, 200, 100, 200]);
  }
}

/* ---------------- cue engine ---------------- */
const cue = m => m.type !== 'letter-end' && !m.merged;
const enName = r => r && r !== 'unnamed lane' && /^[\x00-\x7F–]+$/.test(r) ? r : '';
function cues() {
  const p = S.prog;
  for (const m of route.maneuvers) {
    if (m.d > p + 15) break;
    if (m.d > p + 4 && m.type !== 'finish') continue;
    if ((m.type === 'letter-end' || m.type === 'finish') && !S.said[m.id] && m.d > S.startD + 2) {
      S.said[m.id] = 3;
      if (m.type === 'letter-end') letterDone(m);
      if (m.type === 'finish') return finishRun();
    }
  }
  updateTiles();
  if (S.off) {
    if (S.plan) return cueCtx({ r: S.plan.route, prog: S.plan.tracker.prog, said: S.plan.said, plan: S.plan });
    const rj = S.tracker.match(S.fix.x, S.fix.z, { window: 600 }), f = S.fix;
    if (rj) { const dir = Nav.compass(Nav.bearing(f.x, f.z, rj.x, rj.z)); setTurn({ icon: 'off', dist: String(Math.round(rj.d)), unit: 'm', text: 'Off route', road: 'Rejoin to the ' + dir, next: '', p: 0 }); World.guide(f, rj); }
    return;
  }
  World.guide(null);
  cueCtx({ r: route, prog: p, said: S.said, plan: null });
  setWhereFromProg();
}
function cueCtx(c) {
  const { r, prog, said, plan } = c;
  const m = r.maneuvers.find(x => x.d > prog + 3 && cue(x)); if (!m) return;
  const dist = m.d - prog, [dv, du] = fmtD(dist);
  const after = r.maneuvers.find(n => n.d > m.d + 1 && cue(n));
  const thenTxt = after && after.d - m.d < 150 ? 'Then ' + shortText(after, plan).toLowerCase() : '';
  setTurn({ icon: plan && m.type === 'finish' ? 'arrive' : m, dist: dv, unit: du, text: longText(m, plan), road: roadText(m, plan), next: thenTxt, p: clamp(1 - dist / 200, 0, 1) * 100, plan: !!plan });
  World.beacon({ ...m, plan: !!plan });
  const st = said[m.id] || 0, prevM = r.maneuvers.filter(n => n.d < m.d - 1 && cue(n)).pop();
  const gapBefore = m.d - (prevM ? prevM.d : -1e9), nearAt = m.type === 'uturn' ? 70 : 120;
  if (st < 2 && dist <= nearAt && dist > 30 && gapBefore > 60) { said[m.id] = 2; say(`In ${Math.round(dist / 10) * 10} meters, ${spoken(m, plan)}${thenTxt ? '. ' + thenTxt : ''}.`); }
  if (st < 3 && dist <= (m.type === 'uturn' ? 12 : 22)) {
    said[m.id] = 3;
    say(nowText(m, plan) + (thenTxt && after.d - m.d < 60 ? '. ' + thenTxt : ''));
    vibrate(m.type === 'uturn' ? [400, 100, 400] : [250]); flashCard();
  }
}
function shortText(m, plan) {
  if (m.type === 'letter-start') return 'Start letter ' + m.letter;
  if (m.type === 'finish') return plan ? (plan.kind === 'start' ? 'Arrive at the start' : 'Rejoin the route') : 'Finish';
  return m.text;
}
function longText(m, plan) {
  if (m.type === 'letter-start') return `Start letter ${m.letter} · ` + (m.turn ? (m.turn.type === 'uturn' ? 'turn around' : m.turn.text.toLowerCase()) : 'head ' + m.dir);
  if (m.type === 'finish') return plan ? (plan.kind === 'start' ? 'Arrive at the start' : 'Rejoin the route here') : route.letters.length ? 'Finish · last stroke' : 'Finish';
  if (m.type === 'uturn') return plan ? 'Turn around' : 'Turn around at the ring';
  const n = enName(m.road);
  return m.text + (n ? ' onto ' + n : m.road === 'unnamed lane' ? ' into the lane' : '');
}
function roadText(m, plan) {
  if (plan && m.type === 'finish') return plan.kind === 'start' ? startLabel() : 'Then carry on with the route';
  if (m.type === 'uturn') return plan ? 'Head ' + m.dir : 'Run right to the end first';
  if (m.type === 'letter-start') return (m.turn && m.turn.type === 'uturn' ? 'Run to the ring, turn, ' : '') + 'head ' + m.dir + ' · keep recording';
  if (m.type === 'finish') return route.finish;
  const n = enName(m.road), bits = [];
  if (m.roadLocal) bits.push(m.roadLocal); else if (m.road && !n) bits.push(m.road === 'unnamed lane' ? 'Unnamed lane' : m.road);
  if (m.area) bits.push(m.area);
  bits.push('heading ' + m.dir);
  return bits.join(' · ');
}
function spoken(m, plan) {
  if (m.type === 'letter-start') return (m.turn ? spoken(m.turn) + '. ' : '') + `Letter ${m.letter} starts there. Then head ${m.dir}`;
  if (m.type === 'finish') return plan ? (plan.kind === 'start' ? 'you reach the start' : 'you are back on the route') : 'you finish';
  if (m.type === 'uturn') return plan ? 'turn around' : 'turn around. Run all the way to the end first';
  const n = enName(m.road); return m.text.toLowerCase() + (n ? ' onto ' + n : '');
}
function nowText(m, plan) {
  if (m.type === 'letter-start') return (m.turn ? nowText(m.turn) + '. ' : '') + `Letter ${m.letter} starts now. Head ${m.dir}`;
  if (m.type === 'finish') return plan ? (plan.kind === 'start' ? 'You are at the start' : 'Back on the route') : 'Almost there';
  if (m.type === 'uturn') return 'Turn around now';
  return m.text + ' now';
}
function setWhereFromProg() {
  const p = S.prog, part = route.parts.find(q => p >= q.d0 - .1 && p < q.d1) || route.parts[route.parts.length - 1];
  const pct = clamp(Math.round((p - part.d0) / (part.d1 - part.d0) * 100), 0, 100);
  const nextL = route.letters.find(l => l.d0 >= part.d1 - 1);
  setWhere(part.kind === 'letter' ? `Letter ${part.letter} · ${pct}%` : part.kind === 'connector' ? (nextL ? 'Link to letter ' + nextL.letter : 'Link') : Math.round(p / route.total * 100) + '% of the route');
}
function letterDone(m) {
  const left = route.letters.filter(l => l.d1 > m.d + 1).length;
  stamp(m.letter, left ? `${left} to go` : 'Word complete');
  World.burst(m.x, m.z, 0xffd28a); World.burst(m.x, m.z, 0xff5a1f, 120); World.shock(m.x, m.z, 0xffb347);
  vibrate([100, 50, 100, 50, 400]); say(`Letter ${m.letter} done!` + (left ? ` ${left} to go.` : ''));
}

/* ---------------- explore: just show me where I am ---------------- */
function explore(fix) {
  addTrail(fix);
  WS.heading = S.course ?? WS.heading;
  const s = city && city.snap(fix.x, fix.z, 45);
  const name = s ? city.roadName(s.road) : (city && city.inside(fix.x, fix.z) ? 'Off the mapped streets' : 'Outside Uttara');
  const st = route.at(0), d = Math.hypot(fix.x - st.x, fix.z - st.z);
  setTurn({ icon: 'explore', dist: '', unit: '', text: name, road: (s && s.road.area ? s.road.area + ' · ' : '') + 'heading ' + Nav.compass(WS.heading), next: '', p: 0, name: true });
  $('tdist').textContent = s && s.road.bn && s.road.en ? s.road.bn : '';
  setWhere('JEBA start is ' + fmtD(d).join(' ') + ' away (straight line)');
}

/* ---------------- HUD ---------------- */
function iconSvg(m) {
  if (m === 'go') return '<svg viewBox="0 0 60 60" fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"><circle cx="30" cy="30" r="22" stroke-width="4"/><path d="M30 42V18M20 28l10-10 10 10"/></svg>';
  if (m === 'off') return '<svg viewBox="0 0 60 60" fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round"><path d="M30 14v20"/><circle cx="30" cy="45" r="2" fill="currentColor"/></svg>';
  if (m === 'explore') return '<svg viewBox="0 0 60 60" fill="none" stroke="currentColor" stroke-width="4"><circle cx="30" cy="30" r="22"/><path d="M30 12l6 18-6 18-6-18z" fill="currentColor" stroke="none"/></svg>';
  if (m === 'arrive') return '<svg viewBox="0 0 60 60" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"><circle cx="30" cy="26" r="10"/><path d="M30 36v16"/><path d="M18 52h24"/></svg>';
  if (m.type === 'letter-start') return '<b>' + esc(m.letter) + '</b>';
  if (m.type === 'finish') return '<svg viewBox="0 0 60 60" fill="currentColor"><path d="M16 8h4v46h-4z"/><path d="M20 10h28l-6 9 6 9H20z"/></svg>';
  if (m.type === 'uturn') { const f = m.side === 'right' ? 1 : -1; return `<svg viewBox="0 0 60 60" fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"><path d="M${30 - 9 * f} 52V24a9 9 0 0 1 ${18 * f} 0v18"/><path d="M${30 + 9 * f - 8} 34l8 9 8-9"/></svg>`; }
  const a = clamp(m.ang, -120, 120) * D2R, ex = 30 + Math.sin(a) * 20, ey = 26 - Math.cos(a) * 20, hx = Math.sin(a), hy = -Math.cos(a), px = -hy, py = hx;
  return `<svg viewBox="0 0 60 60" fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"><path d="M30 54V30Q30 26 ${30 + Math.sin(a) * 4} ${26 - Math.cos(a) * 4}L${ex} ${ey}"/><path d="M${ex - hx * 10 + px * 8} ${ey - hy * 10 + py * 8}L${ex} ${ey}L${ex - hx * 10 - px * 8} ${ey - hy * 10 - py * 8}"/></svg>`;
}
let lastKey = '';
function setTurn(o) {
  const key = typeof o.icon === 'string' ? o.icon : o.icon.type + o.icon.id + (o.plan ? 'p' : '');
  const ic = $('ticon');
  if (key !== lastKey) {
    lastKey = key; ic.innerHTML = iconSvg(o.icon);
    ic.className = typeof o.icon === 'string' ? ({ off: 'off', explore: 'E', arrive: 'P', go: '' }[o.icon] || '') : o.plan ? 'P' : o.icon.type === 'uturn' ? 'U' : (o.icon.type === 'letter-start' || o.icon.type === 'finish') ? 'L' : '';
    if (ic.animate && !RM) ic.animate([{ transform: 'rotateY(90deg) scale(.6)' }, { transform: 'none' }], { duration: 500, easing: 'cubic-bezier(.3,1.5,.5,1)' });
  }
  $('tiw').style.setProperty('--p', Math.round(o.p || 0));
  $('tiw').style.setProperty('--ring', o.plan ? '#36f1cd' : typeof o.icon === 'object' && o.icon.type === 'letter-start' ? '#ffb347' : '#36f1cd');
  $('tdist').innerHTML = esc(o.dist) + (o.unit ? '<small>' + esc(o.unit) + '</small>' : '');
  $('tdist').style.fontSize = o.name ? '18px' : '';
  $('ttext').textContent = o.text; $('ttext').style.fontSize = o.name ? '26px' : '';
  $('troadN').textContent = o.road || ''; $('tnext').textContent = o.next || '';
}
function flashCard() { const t = $('turn'); t.classList.remove('flash'); void t.offsetWidth; t.classList.add('flash'); }
const banners = {};
function banner(txt, cls, key) { banners[key || 'x'] = 1; const b = $('banner'); b.textContent = txt; b.className = cls || ''; b.hidden = false; if (key === 'gps') S.gpsMsg = true; }
function clearBanner(key) { if (key && !banners[key]) return; for (const k in banners) delete banners[k]; $('banner').hidden = true; if (key === 'gps') S.gpsMsg = false; }
function setWhere(a) { $('sDoneL').dataset.where = a; $('rcArea').dataset.where = a; WS.where = a; whereText = a; }
let whereText = '';
function gpsBadge(acc) {
  const g = $('gpsdot'); g.className = 'glass ' + (S.src !== 'gps' ? 'ok' : acc <= 20 ? 'ok' : acc <= 50 ? 'weak' : 'bad');
  $('gpsTxt').textContent = S.src === 'gps' ? 'GPS ±' + Math.round(acc) + ' m' : S.src === 'fly' ? 'Fly-through' : 'Simulated';
}
function roadChip(fix) {
  if (!city) { $('roadchip').hidden = true; return; }
  const s = city.snap(fix.x, fix.z, 40);
  $('roadchip').hidden = S.mode === 'explore' || !s;
  if (s) { const nm = city.roadName(s.road); $('rcName').textContent = nm; $('rcArea').textContent = [nm.includes(s.road.area || '\u0000') ? '' : s.road.area, whereText].filter(Boolean).join(' · '); }
}
function tilesHTML(cls) { return route.letters.map((l, i) => `<div class="tile" data-i="${i}"><u></u><b>${esc(l.letter)}</b>${cls ? `<small>${km(l.d1 - l.d0)}</small>` : ''}</div>`).join(''); }
function updateTiles() {
  const tl = $('ptiles').children;
  route.letters.forEach((l, i) => {
    const f = clamp((S.prog - l.d0) / (l.d1 - l.d0), 0, 1), el = tl[i]; if (!el) return;
    el.firstChild.style.height = (f * 100) + '%'; el.classList.toggle('done', f >= .999); el.classList.toggle('now', f > 0 && f < .999);
  });
  const us = $('pbar').querySelectorAll('u');
  route.parts.forEach((p, i) => { if (us[i]) us[i].style.width = clamp((S.prog - p.d0) / (p.d1 - p.d0) * 100, 0, 100) + '%'; });
}
function updateStats() {
  if (S.mode === 'explore') {
    const el = (Date.now() - S.t0) / 1000;
    $('sDone').textContent = km(S.walked); $('sDoneL').textContent = 'km moved'; $('sLeft').textContent = S.fix ? (S.fix.spd * 3.6).toFixed(1) : '–'; $('sLeftL').textContent = 'km/h';
    $('sTime').textContent = fmtT(el); $('sPace').textContent = fmtPace(S.walked > 20 ? el / S.walked * 1000 : NaN); return;
  }
  $('sDoneL').textContent = 'km done'; $('sLeftL').textContent = 'km left';
  if (!S.started) { $('sDone').textContent = '0.00'; $('sLeft').textContent = km(route.total - S.startD); return; }
  const mult = S.src === 'gps' ? 1 : S.simMult, el = ((S.paused ? S.pauseAt : Date.now()) - S.t0 - S.tPaused) / 1000 * mult;
  $('sDone').textContent = km(S.prog - S.startD); $('sLeft').textContent = km(route.total - S.prog); $('sTime').textContent = fmtT(el);
  let pace = NaN; const F = S.fixes;
  if (F.length > 3) { let d = 0; for (let i = 1; i < F.length; i++) d += Math.hypot(F[i].x - F[i - 1].x, F[i].z - F[i - 1].z); const dt = (F[F.length - 1].t - F[0].t) / 1000; if (d > 15) pace = dt / d * 1000; }
  $('sPace').textContent = fmtPace(pace);
}
function stamp(big, small) {
  const s = $('stamp'); $('stampB').textContent = big; $('stampS').textContent = small;
  s.classList.remove('on'); void s.offsetWidth; s.classList.add('on');
  const f = $('flashv'); f.classList.remove('on'); void f.offsetWidth; f.classList.add('on');
}
function toast(t) { const e = $('toast'); e.textContent = t; e.classList.add('on'); clearTimeout(toast.h); toast.h = setTimeout(() => e.classList.remove('on'), 2600); }

/* voice + haptics */
function say(text) {
  if (!S.voice || !('speechSynthesis' in window)) return;
  try { speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(text); u.lang = 'en-US'; u.rate = 1.02; speechSynthesis.speak(u); } catch (e) {}
}
function sayOnce(key, text, every) { const now = Date.now(); if (S.lastSay[key] && (!every || now - S.lastSay[key] < every)) return; S.lastSay[key] = now; say(text); }
function vibrate(p) { try { navigator.vibrate && navigator.vibrate(p); } catch (e) {} }

function addTrail(f) {
  const last = S.track[S.track.length - 1];
  if (last && Math.hypot(last.x - f.x, last.z - f.z) < 3) return;
  const [lat, lon] = f.lat != null ? [f.lat, f.lon] : route.proj.inv(f.x, f.z);
  S.track.push({ x: f.x, z: f.z, lat: +lat.toFixed(6), lon: +lon.toFixed(6), t: f.t });
  World.trailAdd(f.x, f.z);
}

/* ---------------- sources ---------------- */
function startGPS() {
  const w = $('gpsWarn');
  if (!('geolocation' in navigator)) { w.textContent = 'This browser has no GPS access. Try Chrome or Safari on your phone.'; w.hidden = false; return false; }
  if (!window.isSecureContext) { w.textContent = 'GPS needs a secure (https) link. Open https://safayet-abir.github.io/jeba-run/ on your phone.'; w.hidden = false; return false; }
  S.watch = navigator.geolocation.watchPosition(
    p => onFix({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, t: p.timestamp }),
    err => {
      if (err.code === 1) {
        stopSources(); exitRun(true);
        w.innerHTML = 'Location is blocked. Allow location for this site (browser settings, and on iPhone: Settings › Privacy › Location Services › Safari Websites), then tap Start again.' + (window.top !== window.self ? '<br><br>This preview runs inside a frame that cannot read GPS. Open https://safayet-abir.github.io/jeba-run/ on your phone.' : '');
        w.hidden = false;
      } else if (!S.fix || Date.now() - S.fix.t > 15000) banner(err.code === 3 ? 'Still looking for GPS… stand in the open for a moment.' : 'GPS is not available right now. Is location turned on?', 'info', 'gps');
    },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
  return true;
}
let simTimer = null, simD = 0, simPlanD = 0, simPlan = null, simClock = 0;
function startSim(fly) {
  simD = S.startD; simPlanD = 0; simPlan = null; simClock = Date.now();
  const gauss = () => (Math.random() + Math.random() + Math.random() - 1.5) * 2;
  // a simulated runner starts ~700 m away on a street, to show the street-by-street walk to the start
  let pos = null;
  if (!fly && city) { const st = route.at(S.startD), s = city.snap(st.x - 420, st.z + 520, 250, true); pos = s ? { x: s.x, z: s.z } : null; }
  const tick = () => {
    if (S.paused || S.finished) return;
    const dt = .25 * S.simMult; simClock += dt * 1000; const sp = fly ? 3 : 2.9 + Math.sin(Date.now() / 7000) * .25, n = fly ? 0 : 2.2;
    let p;
    if (!S.started && !fly && pos) {
      if (S.plan) { if (simPlan !== S.plan) { simPlan = S.plan; simPlanD = S.plan.tracker.prog || 0; } simPlanD = Math.min(S.plan.route.total, simPlanD + sp * dt); p = S.plan.route.at(simPlanD); }
      else p = pos;
      if (S.counting) p = route.at(S.startD);
    } else { if (S.started) simD = Math.min(route.total, simD + sp * dt); p = route.at(simD); }
    onFix({ x: p.x + gauss() * n, z: p.z + gauss() * n, acc: fly ? 3 : 7, t: simClock });
  };
  simTimer = setInterval(tick, 250); tick();
}
function stopSources() { if (S.watch != null) { navigator.geolocation.clearWatch(S.watch); S.watch = null; } clearInterval(simTimer); simTimer = null; }
async function keepAwake() { try { if ('wakeLock' in navigator && !S.wake) { S.wake = await navigator.wakeLock.request('screen'); S.wake.addEventListener('release', () => { S.wake = null; }); } } catch (e) {} }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.mode !== 'intro' && S.src === 'gps') keepAwake(); });

/* ---------------- lifecycle ---------------- */
function resetRunState(src) {
  Object.assign(S, { src, started: false, paused: false, finished: false, counting: false, said: {}, lastSay: {}, fixes: [], off: false, track: [], walked: 0, kf: null, fix: null, course: null });
  dropPlan(); World.trailReset(); World.runner(0, 0, 0, false); World.beacon(null); World.guide(null);
}
function showHud(explore) {
  $('intro').classList.add('gone'); $('hud').hidden = false; $('gpsWarn').hidden = true; clearBanner();
  $('ptiles').innerHTML = explore ? '' : tilesHTML(false); $('ptiles').hidden = explore || !route.letters.length;
  $('pbar').innerHTML = explore || route.letters.length ? '' : route.parts.map(p => `<i class="${p.kind === 'connector' ? '' : 'L'}" style="flex:${(p.d1 - p.d0).toFixed(0)}"><u></u></i>`).join('');
  $('bPause').textContent = explore ? 'Guide me to the start' : 'Pause';
}
function enterRun(src) {
  S.mode = 'run'; WS.mode = 'run'; resetRunState(src);
  World.U.uRun.value = 1; World.U.uProg.value = S.startD; World.U.uReveal.value = 1e9; WS.introT = 0;
  showHud(false);
  $('simbar').hidden = src === 'gps'; $('simLbl').textContent = src === 'fly' ? 'Fly-through' : 'Simulated run';
  S.simMult = src === 'fly' ? 40 : 8; renderSim();
  World.setCam('follow');
  setTurn({ icon: 'go', dist: '–', unit: '', text: src === 'gps' ? 'Finding you…' : 'Getting ready…', road: '', next: '', p: 0 });
  updateStats(); updateTiles();
  say(' ');
  if (src === 'gps') { keepAwake(); if (!startGPS()) { exitRun(true); return; } }
  else startSim(src === 'fly');
}
function enterExplore() {
  S.mode = 'explore'; WS.mode = 'explore'; resetRunState('gps'); S.t0 = Date.now();
  World.U.uRun.value = 0; showHud(true); $('simbar').hidden = true;
  World.setCam('follow');
  setTurn({ icon: 'explore', dist: '', unit: '', text: 'Finding you…', road: 'Your road and area will show here', next: '', p: 0, name: true });
  say(' '); keepAwake(); if (!startGPS()) exitRun(true);
}
function exitRun(keep) {
  stopSources(); S.mode = 'intro'; WS.mode = 'intro'; S.started = false; S.counting = false;
  if (S.wake) { S.wake.release().catch(() => {}); S.wake = null; }
  try { speechSynthesis.cancel(); } catch (e) {}
  $('hud').hidden = true; $('intro').classList.remove('gone'); $('count').innerHTML = '';
  World.beacon(null); World.guide(null); World.runner(0, 0, 0, false); dropPlan(); World.U.uRun.value = 0; World.U.uProg.value = -1;
  if (!keep) store.del('run:' + routeId);
  World.setCam('overview'); refreshResume(); measureView();
}
function finishRun() {
  S.finished = true; stopSources(); World.beacon(null);
  const mult = S.src === 'gps' ? 1 : S.simMult, el = (Date.now() - S.t0 - S.tPaused) / 1000 * mult, dm = route.total - S.startD;
  $('finTitle').textContent = route.letters.length ? 'You wrote ' + route.name : 'Route complete';
  $('finKick').textContent = S.src === 'gps' ? 'Finished' : 'Finished (' + (S.src === 'fly' ? 'fly-through' : 'simulated') + ')';
  $('finFigs').innerHTML = [[km(dm), 'km'], [fmtT(el), 'time'], [fmtPace(el / dm * 1000), 'avg pace /km']].map(([a, b]) => `<div><b>${esc(a)}</b><span>${esc(b)}</span></div>`).join('');
  $('finNote').textContent = 'Your track glows cyan on the map. Save the GPX now; it stays on this phone only until you start a new run.';
  setTimeout(() => { $('finish').hidden = false; }, RM ? 0 : 1800);
  say(route.letters.length ? `Finished! You wrote ${route.name}.` : 'Finished!');
  const p = WS.runner; World.burst(p.x, p.z, 0xff5a1f); World.burst(p.x, p.z, 0x36f1cd); World.burst(p.x, p.z, 0xffd28a); World.shock(p.x, p.z, 0xff5a1f);
  vibrate([200, 80, 200, 80, 600]); World.setCam('overview');
  store.set('run:' + routeId, { ...runSnap(), finished: true });
}
function runSnap() { return { prog: S.prog, startD: S.startD, t0: S.t0, tPaused: S.tPaused, saved: Date.now(), track: S.track.slice(-4000).map(p => [p.lat, p.lon, p.t]), src: S.src }; }
let lastSave = 0;
function saveRun() { if (S.src !== 'gps' || !S.started) return; const n = Date.now(); if (n - lastSave < 5000) return; lastSave = n; store.set('run:' + routeId, runSnap()); }
function refreshResume() {
  const r = store.get('run:' + routeId);
  const ok = r && !r.finished && Date.now() - r.saved < 10 * 3600e3 && r.prog > r.startD + 20;
  $('resume').hidden = !ok; if (ok) $('resumeTxt').textContent = `Unfinished run: ${km(r.prog - r.startD)} km done, ${km(route.total - r.prog)} km left.`;
}
function resumeRun() {
  const r = store.get('run:' + routeId); if (!r) return;
  S.startD = r.startD; enterRun('gps');
  S.started = true; S.t0 = r.t0; S.tPaused = r.tPaused + Math.max(0, Date.now() - r.saved);
  S.tracker = new Nav.Tracker(route, r.prog); S.prog = r.prog; World.U.uProg.value = r.prog;
  route.maneuvers.forEach(m => { if (m.d <= r.prog + 2) S.said[m.id] = 3; });
  (r.track || []).forEach(([lat, lon, t]) => { const [x, z] = route.proj.fwd(lat, lon); addTrail({ x, z, lat, lon, t }); });
  say('Resuming your run.');
}
function gpxOf(points, name) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="GPS art run guide" xmlns="http://www.topografix.com/GPX/1/1">\n<trk><name>${esc(name)}</name><trkseg>\n` +
    points.map(p => `<trkpt lat="${p.lat}" lon="${p.lon}"><time>${new Date(p.t).toISOString()}</time></trkpt>`).join('\n') + '\n</trkseg></trk></gpx>\n';
}

/* ---------------- GPX loading ---------------- */
function parseGPX(text, fname) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('This file is not a valid GPX file.');
  let nodes = [...doc.getElementsByTagName('trkpt')]; if (!nodes.length) nodes = [...doc.getElementsByTagName('rtept')];
  const pts = nodes.map(n => [+n.getAttribute('lat'), +n.getAttribute('lon')]).filter(p => isFinite(p[0]) && isFinite(p[1]));
  if (pts.length < 2) throw new Error('No track or route points found in this GPX file.');
  const nm = (doc.querySelector('metadata > name') || doc.querySelector('trk > name') || doc.querySelector('rte > name'))?.textContent?.trim() || fname.replace(/\.gpx$/i, '');
  return { name: nm.slice(0, 40), title: nm, pts, start: 'Start of the route', finish: 'End of the route' };
}
async function loadFile(file) {
  try {
    const text = await file.text(), data = parseGPX(text, file.name);
    try { localStorage.setItem('gpsrun:gpx', text); localStorage.setItem('gpsrun:gpxname', file.name); } catch (e) {}
    useRoute(data, true); $('gpsWarn').hidden = true;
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

/* ---------------- intro ---------------- */
function useRoute(data, isCustom) {
  custom = isCustom;
  // routes inside Uttara share the city's map frame, so the streets and directions line up
  let la = 0, lo = 0; data.pts.forEach(p => { la += p[0]; lo += p[1]; }); la /= data.pts.length; lo /= data.pts.length;
  const [cx, cz] = CPROJ.fwd(la, lo), inCity = city && city.inside(cx, cz);
  route = Nav.build({ ...data, proj: inCity || !isCustom ? CPROJ : undefined });
  World.setCity(inCity || !isCustom ? city : null);
  routeId = isCustom ? 'gpx:' + route.name + ':' + Math.round(route.total) : 'jeba';
  S.startD = 0; S.startNear = false;
  World.setRoute(route);
  const nm = route.name;
  $('rname').innerHTML = [...nm].map((c, i) => `<span style="animation-delay:${(.15 + i * .12).toFixed(2)}s">${c === ' ' ? '&nbsp;' : esc(c)}</span>`).join('');
  $('rname').classList.toggle('long', nm.length > 8); $('rname').setAttribute('aria-label', nm);
  $('kickT').textContent = isCustom ? 'Your route' + (inCity ? ' · Uttara' : '') : 'GPS art run · Uttara, Dhaka';
  document.title = nm + ' run guide';
  const nL = route.letters.length, uN = route.maneuvers.filter(m => m.type === 'uturn').length;
  $('figs').innerHTML = [[km(route.total), 'km'], nL ? [nL, nL === 1 ? 'letter' : 'letters'] : [route.maneuvers.filter(m => m.type === 'turn' || m.type === 'uturn').length, 'turns'], ['~' + Math.round(route.total / 1000 * 6), 'min at 6:00/km']]
    .map(([a, b]) => `<div><b>${esc(a)}</b><span>${esc(b)}</span></div>`).join('');
  $('itiles').innerHTML = tilesHTML(true); $('itiles').hidden = !nL;
  $('ends').innerHTML = `<i></i><span><b>Start</b> · ${esc(route.start)}</span><i class="f"></i><span><b>Finish</b> · ${esc(route.finish)}</span>` + (uN ? `<i class="u"></i><span><b>${uN} turnaround rings</b> · run right up to them</span>` : '') + (city && World ? `<i style="background:#4aa8ff"></i><span><b>${city.roads.length.toLocaleString()} Uttara streets</b> · directions anywhere in the city</span>` : '');
  const opts = [{ d: 0, t: nL ? 'The very start' : 'Start' }, { d: -1, t: 'Nearest point to me' }].concat(route.letters.map(l => ({ d: l.d0, t: 'Letter ' + l.letter + ' · ' + km(route.total - l.d0) + ' km' })));
  $('startAt').innerHTML = opts.map((o, i) => `<button class="chip" data-d="${o.d}" aria-pressed="${i === 0}">${esc(o.t)}</button>`).join('');
  $('bBack').hidden = !isCustom; $('bLoadTxt').textContent = isCustom ? 'Other GPX' : 'Load GPX';
  $('bExplore').hidden = !(inCity || !isCustom);
  refreshResume(); World.setCam('overview'); measureView();
  World.U.uReveal.value = 0; revealT = 0; World.intro();
}
$('startAt').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const d = +b.dataset.d; [...$('startAt').children].forEach(c => c.setAttribute('aria-pressed', c === b));
  S.startNear = d < 0; S.startD = d < 0 ? 0 : d;
  if (d > 0) { const p = route.at(d); World.setCam('free'); Object.assign(World.goal, { tx: p.x, tz: p.z, dist: 900, pitch: 50 }); WS.lastTouch = performance.now(); setTimeout(() => S.mode === 'intro' && World.setCam('overview'), 4000); }
});
$('bStart').addEventListener('click', () => { const near = S.startNear; enterRun('gps'); S.startNear = near; });
$('bSim').addEventListener('click', () => { S.startNear = false; enterRun('sim'); });
$('bFly').addEventListener('click', () => { S.startNear = false; enterRun('fly'); });
$('bExplore').addEventListener('click', enterExplore);
$('bResume').addEventListener('click', resumeRun);
$('bPause').addEventListener('click', () => {
  if (S.mode === 'explore') { const f = S.fix; stopSources(); S.mode = 'run'; enterRun('gps'); if (f) setTimeout(() => onFix({ x: f.x, z: f.z, acc: f.acc, t: Date.now() }), 50); return; }
  if (!S.started) return;
  S.paused = !S.paused;
  if (S.paused) { S.pauseAt = Date.now(); $('bPause').textContent = 'Resume'; banner('Paused. Your position still shows; progress and time are on hold.', 'info', 'pause'); }
  else { S.tPaused += Date.now() - S.pauseAt; $('bPause').textContent = 'Pause'; clearBanner('pause'); }
});
$('bEnd').addEventListener('click', () => { if (S.mode === 'explore' || S.src !== 'gps' || !S.started) { exitRun(false); return; } $('mEnd').hidden = false; });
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
World.onCam = m => { $('camTxt').textContent = { follow: '3D', overview: 'Word', top: '2D', free: '3D' }[m]; $('recenter').hidden = m !== 'free' || S.mode === 'intro'; };
$('bCam').addEventListener('click', () => { const o = ['follow', 'overview', 'top'], cur = WS.cam === 'free' ? WS.camPrev : WS.cam; World.setCam(o[(o.indexOf(cur) + 1) % 3]); });
$('recenter').addEventListener('click', () => World.setCam(WS.camPrev === 'free' ? 'follow' : WS.camPrev));
$('bVoice').addEventListener('click', () => { S.voice = !S.voice; store.set('voice', S.voice); voiceUI(); if (S.voice) say('Voice on.'); else try { speechSynthesis.cancel(); } catch (e) {} });
function voiceUI() { $('bVoice').setAttribute('aria-pressed', S.voice); $('vwave').style.display = S.voice ? '' : 'none'; }
voiceUI();
function renderSim() { const sp = S.src === 'fly' ? [20, 40, 80] : [1, 4, 8, 16]; $('simSpd').innerHTML = sp.map(v => `<button class="chip" data-v="${v}" aria-pressed="${v === S.simMult}">${v}×</button>`).join(''); }
$('simSpd').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; S.simMult = +b.dataset.v; renderSim(); });

/* the part of the screen not under panels: the 3D view centres itself there */
function measureView() {
  const w = innerWidth, h = innerHeight, v = WS.view; let top = 0, bottom = h, left = 0, right = w;
  if (S.mode === 'intro') { const r = $('intro').getBoundingClientRect(); if (w < 900) bottom = Math.max(h * .3, r.top); else left = r.right; }
  else if (!$('hud').hidden) {
    const a = $('turn').getBoundingClientRect(), b = $('panel').getBoundingClientRect(), bn = $('banner');
    const root = document.documentElement.style;
    root.setProperty('--tb', Math.round(a.bottom) + 'px');
    root.setProperty('--fb', (bn.hidden || w >= 900 ? Math.round(a.bottom) : Math.round(bn.getBoundingClientRect().bottom)) + 'px');
    root.setProperty('--pb', Math.round(h - b.top) + 'px');
    if (w < 900) { top = a.bottom; bottom = Math.max(top + 120, b.top); } else right = Math.min(a.left, b.left);
  }
  v.tdx = w / 2 - (left + right) / 2; v.tdy = h / 2 - (top + bottom) / 2; v.vw = (right - left) / h; v.vh = (bottom - top) / h;
}
addEventListener('resize', measureView);

/* ---------------- frame loop ---------------- */
let lastT = performance.now(), revealT = 0, slowT = 0;
function frame(t) {
  const dt = Math.min(.1, (t - lastT) / 1000); lastT = t;
  if (route) {
    if (World.U.uReveal.value < 1e8) { revealT += dt; const k = RM ? 1 : clamp((revealT - .6) / 4.5, 0, 1), e = 1 - (1 - k) ** 3; World.U.uReveal.value = k >= 1 ? 1e9 : e * route.total; }
    if (t - slowT > 500) {
      slowT = t; measureView();
      if (S.mode !== 'intro') { updateStats(); if (S.started && !S.finished && S.fix && !S.counting) cues(); }
    }
  }
  World.frame(t, dt);
  requestAnimationFrame(frame);
}

/* ---------------- boot ---------------- */
async function getJSON(url, part, of) {
  const res = await fetch(url); if (!res.ok) throw new Error(url);
  const reader = res.body && res.body.getReader ? res.body.getReader() : null;
  if (!reader) return res.json();
  const chunks = []; let got = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); got += value.length; $('loadbar').style.width = Math.min(100, (part + Math.min(1, got / 300000)) / of * 100) + '%'; }
  return JSON.parse(new TextDecoder().decode(await new Blob(chunks).arrayBuffer()));
}
(async () => {
  World.init($('gl'));
  try {
    const [b, c] = await Promise.all([getJSON('jeba.json', 0, 2), getJSON('uttara.json', 1, 2)]);
    base = b; cityData = c;
  } catch (e) { $('loadtxt').textContent = 'Could not load the map. Check your connection and reload.'; return; }
  $('loadtxt').textContent = 'Building Uttara in 3D…';
  try { await Promise.race([document.fonts.load('900 100px Archivo'), new Promise(r => setTimeout(r, 2500))]); } catch (e) {}
  city = City.load(cityData, CPROJ);
  let saved = null; try { saved = localStorage.getItem('gpsrun:gpx'); } catch (e) {}
  let ok = false;
  if (saved) { try { useRoute(parseGPX(saved, localStorage.getItem('gpsrun:gpxname') || 'route.gpx'), true); ok = true; } catch (e) {} }
  if (!ok) useRoute(base, false);
  $('load').classList.add('gone');
  requestAnimationFrame(frame);
  if (window.top !== window.self) $('introNote').textContent += ' This preview cannot read GPS; open https://safayet-abir.github.io/jeba-run/ on your phone, or use Simulate here.';
  if ('serviceWorker' in navigator && location.protocol === 'https:' && window.top === window.self) navigator.serviceWorker.register('sw.js').catch(() => {});
  window.__app = { S, route: () => route, city: () => city, onFix, World };
})();
}
