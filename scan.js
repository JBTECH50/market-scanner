#!/usr/bin/env node
// Forex / crypto / commodity scanner that sends Telegram alerts with entry, take profit and stop loss.
// Runs without a browser. Needs Node 22 or newer (built-in WebSocket and fetch). No packages to install.
//   node scan.js            scan once (used by GitHub Actions)
//   node scan.js --loop     scan again and again (for a VPS, Raspberry Pi, Render, Railway ...)
//   node scan.js --test     send a test message to Telegram and stop
"use strict";
const fs = require("fs");
const ENV = process.env;
const num = (v, d) => (v === undefined || v === "" || isNaN(+v) ? d : +v);
const WS_URL = ENV.DERIV_WS || "wss://api.derivws.com/trading/v1/options/ws/public";
const TG = ENV.TELEGRAM_API || "https://api.telegram.org";
const TOKEN = ENV.TELEGRAM_TOKEN, CHAT = ENV.TELEGRAM_CHAT_ID;
const GRAN = num(ENV.TIMEFRAME, 3600);               // seconds: 300 M5, 900 M15, 1800 M30, 3600 H1, 14400 H4, 86400 D1
const MARKETS = new RegExp(ENV.MARKETS || "forex|crypto|commodit", "i");
const MIN_Q = num(ENV.MIN_QUALITY, 65);              // pattern quality filter (smart-money setups are not scored)
const MAX_SEND = num(ENV.MAX_PER_RUN, 10);           // most messages sent in one scan
const POLL = num(ENV.POLL_SECS, 120);                // seconds between scans in --loop mode
const STATE = ENV.STATE_FILE || "state.json";
const TZ = ENV.TIMEZONE || "Africa/Lagos";
const FIRST_SEND = ENV.FIRST_RUN_SEND === "1";       // by default the first run only records what already exists
const LOOP = process.argv.includes("--loop"), TEST = process.argv.includes("--test");
const TFNAME = { 60: "M1", 300: "M5", 900: "M15", 1800: "M30", 3600: "H1", 7200: "H2", 14400: "H4", 86400: "D1" }[GRAN] || GRAN + "s";
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- pattern + smart-money engine (same code as the browser scanner) ----------

const K = 4, EXT = 10;
const TYPES0 = ["Ascending triangle","Descending triangle","Symmetrical triangle","Rising wedge","Falling wedge","Channel up","Channel down","Rectangle","Double top","Double bottom","Head & shoulders","Inverse head & shoulders","Resistance level","Support level"];

function calcATR(c) {
  let a = 0;
  return c.map((k, i) => {
    const pc = i ? c[i - 1].close : k.open;
    const tr = Math.max(k.high - k.low, Math.abs(k.high - pc), Math.abs(k.low - pc));
    return a += (tr - a) / Math.min(i + 1, 14);
  });
}
// Swing highs/lows, each confirmed K candles later (nothing from the future is used)
function pivots(c) {
  const hi = [], lo = [];
  for (let p = K; p < c.length - K; p++) {
    let h = true, l = true;
    for (let j = p - K; j <= p + K; j++) {
      if (j === p) continue;
      if (j < p) { if (c[j].high >= c[p].high) h = false; if (c[j].low <= c[p].low) l = false; }
      else { if (c[j].high > c[p].high) h = false; if (c[j].low < c[p].low) l = false; }
    }
    if (h) hi.push(p);
    if (l) lo.push(p);
  }
  return { hi, lo };
}
const upto = (list, e) => { let n = list.length; while (n && list[n - 1] + K > e) n--; return list.slice(Math.max(0, n - 8), n); };
function fit(pts) {
  const n = pts.length; let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const [x, y] of pts) { sx += x; sy += y; sxx += x * x; sxy += x * y; }
  const d = n * sxx - sx * sx, m = d ? (n * sxy - sx * sy) / d : 0;
  return { m, b: (sy - m * sx) / n };
}
// Adds entry, target and stop. Target = pattern height projected from the line; stop = half the height back inside.
function finish(c, e, o) {
  const entry = o.status === "Breakout" ? c[o.breakBar].close : o.level;
  const tp = o.level + o.dir * o.H, sl = o.level - o.dir * 0.5 * o.H;
  const risk = o.dir * (entry - sl), reward = o.dir * (tp - entry);
  if (!(risk > 0) || !(reward > 0)) return null;
  if (o.status === "Breakout" && (o.dir * (c[e].close - tp) >= 0 || o.dir * (c[e].close - sl) <= 0)) return null;
  return { ...o, entry, tp, sl, rr: reward / risk, end: e, quality: Math.round(Math.max(0, Math.min(100, o.quality))) };
}
function linePattern(c, H, L, e, atr) {
  const s = Math.min(H[0], L[0]), span = e - s;
  if (span < 15 || span > 250 || e - Math.max(H.at(-1), L.at(-1)) > 40) return null;
  const U = fit(H.map(i => [i, c[i].high])), D = fit(L.map(i => [i, c[i].low]));
  const up = x => U.m * x + U.b, lo = x => D.m * x + D.b;
  const w0 = up(s) - lo(s), w1 = up(e) - lo(e);
  if (w0 <= 0 || w1 <= 0) return null;
  const W = (w0 + w1) / 2;
  if (W < 1.5 * atr || W > 14 * atr) return null;
  const conv = w1 / w0, flat = 0.22 * W, kind = d => Math.abs(d) < flat ? 0 : d > 0 ? 1 : -1;
  const ku = kind(U.m * span), kl = kind(D.m * span);
  let type = null, bias = 0;
  if (ku === 0 && kl === 0) type = "Rectangle";
  else if (ku === 0 && kl === 1 && conv < 0.85) { type = "Ascending triangle"; bias = 1; }
  else if (ku === -1 && kl === 0 && conv < 0.85) { type = "Descending triangle"; bias = -1; }
  else if (ku === -1 && kl === 1 && conv < 0.85) type = "Symmetrical triangle";
  else if (ku === 1 && kl === 1) { if (conv < 0.75) { type = "Rising wedge"; bias = -1; } else if (conv > 0.85) type = "Channel up"; }
  else if (ku === -1 && kl === -1) { if (conv < 0.75) { type = "Falling wedge"; bias = 1; } else if (conv > 0.85) type = "Channel down"; }
  if (!type) return null;
  let resid = 0;
  for (const i of H) resid += Math.abs(c[i].high - up(i));
  for (const i of L) resid += Math.abs(c[i].low - lo(i));
  resid /= (H.length + L.length) * W;
  if (resid > 0.18) return null;
  let viol = 0;
  for (let j = s; j <= e - 3; j++) if (c[j].close > up(j) + 0.3 * atr || c[j].close < lo(j) - 0.3 * atr) viol++;
  if (viol / span > 0.06) return null;
  const quality = 100 * (0.3 * Math.min(1, (H.length + L.length - 2) / 4) + 0.3 * (1 - Math.min(1, resid / 0.12)) + 0.25 * (1 - Math.min(1, viol / span / 0.06)) + 0.15 * Math.min(1, span / 30));
  const lines = [{ pts: [[s, up(s)], [e + EXT, up(e + EXT)]], role: "u" }, { pts: [[s, lo(s)], [e + EXT, lo(e + EXT)]], role: "l" }];
  const Hh = Math.min(w0, 8 * atr), base = { type, quality, lines, start: s };
  let dir = 0, b = -1;
  for (let j = e - 2; j <= e; j++) {
    if (c[j].close > up(j) + 0.1 * atr) { dir = 1; b = j; break; }
    if (c[j].close < lo(j) - 0.1 * atr) { dir = -1; b = j; break; }
  }
  if (dir) {
    if (dir * (c[e].close - (dir > 0 ? up(e) : lo(e))) <= 0) return null; // fell back inside
    return finish(c, e, { ...base, dir, status: "Breakout", breakBar: b, level: dir > 0 ? up(b) : lo(b), H: Hh });
  }
  const cl = c[e].close;
  dir = bias || (up(e) - cl < cl - lo(e) ? 1 : -1);
  if ((dir > 0 ? up(e) - cl : cl - lo(e)) > 0.4 * w1) return null;
  return finish(c, e, { ...base, dir, status: "Approaching", level: dir > 0 ? up(e + 1) : lo(e + 1), H: Hh });
}
// g = 1 looks at tops, g = -1 at bottoms (prices are flipped so one routine serves both)
function dbl(c, hs, ls, e, atr, g) {
  const idx = g > 0 ? hs : ls;
  if (idx.length < 2) return null;
  const V = i => g * (g > 0 ? c[i].high : c[i].low), O = i => g * (g > 0 ? c[i].low : c[i].high), CL = i => g * c[i].close;
  const a = idx.at(-2), b = idx.at(-1);
  if (b - a < 8 || b - a > 120 || e - b > 40) return null;
  let t = a;
  for (let j = a; j <= b; j++) if (O(j) < O(t)) t = j;
  const T = O(t), pa = V(a), pb = V(b), Hh = Math.max(pa, pb) - T;
  if (Hh < 2 * atr || Math.abs(pa - pb) > 0.25 * Hh) return null;
  for (let j = b + 1; j <= e; j++) if (CL(j) > Math.max(pa, pb) + 0.3 * atr) return null;
  for (let j = b + 1; j <= e - 3; j++) if (CL(j) < T - 0.1 * atr) return null;
  const quality = 100 * (0.4 * (1 - Math.abs(pa - pb) / (0.25 * Hh)) + 0.3 * Math.min(1, Hh / (4 * atr)) + 0.3 * Math.min(1, (b - a) / 25));
  const lines = [{ pts: [[a, g * pa], [t, g * T], [b, g * pb]], role: "p" }, { pts: [[a, g * T], [e + EXT, g * T]], role: "n" }];
  const base = { type: g > 0 ? "Double top" : "Double bottom", dir: -g, quality, lines, start: a, H: Hh };
  let bb = -1;
  for (let j = e - 2; j <= e; j++) if (CL(j) < T - 0.1 * atr) { bb = j; break; }
  if (bb >= 0) return CL(e) < T ? finish(c, e, { ...base, status: "Breakout", breakBar: bb, level: g * T }) : null;
  if (CL(e) > T && CL(e) - T <= 0.35 * Hh) return finish(c, e, { ...base, status: "Approaching", level: g * T });
  return null;
}
function hns(c, hs, ls, e, atr, g) {
  const idx = g > 0 ? hs : ls;
  if (idx.length < 3) return null;
  const V = i => g * (g > 0 ? c[i].high : c[i].low), O = i => g * (g > 0 ? c[i].low : c[i].high), CL = i => g * c[i].close;
  const l = idx.at(-3), h = idx.at(-2), r = idx.at(-1);
  if (r - l > 200 || e - r > 40) return null;
  const pl = V(l), ph = V(h), pr = V(r);
  if (ph - Math.max(pl, pr) < atr) return null;
  let i1 = l, i2 = h;
  for (let j = l; j <= h; j++) if (O(j) < O(i1)) i1 = j;
  for (let j = h; j <= r; j++) if (O(j) < O(i2)) i2 = j;
  const T1 = O(i1), T2 = O(i2), Hh = ph - (T1 + T2) / 2;
  if (Hh < 2 * atr || Math.abs(pl - pr) > 0.35 * Hh || Math.abs(T1 - T2) > 0.5 * Hh || i2 <= i1) return null;
  const neck = x => T1 + (T2 - T1) * (x - i1) / (i2 - i1);
  for (let j = r + 1; j <= e; j++) if (CL(j) > ph) return null;
  for (let j = r + 1; j <= e - 3; j++) if (CL(j) < neck(j) - 0.1 * atr) return null;
  const quality = 100 * (0.35 * (1 - Math.abs(pl - pr) / (0.35 * Hh)) + 0.25 * (1 - Math.abs(T1 - T2) / (0.5 * Hh)) + 0.2 * Math.min(1, Hh / (4 * atr)) + 0.2 * Math.min(1, (r - l) / 40));
  const lines = [{ pts: [[l, g * pl], [i1, g * T1], [h, g * ph], [i2, g * T2], [r, g * pr]], role: "p" }, { pts: [[i1, g * neck(i1)], [e + EXT, g * neck(e + EXT)]], role: "n" }];
  const base = { type: g > 0 ? "Head & shoulders" : "Inverse head & shoulders", dir: -g, quality, lines, start: l, H: Hh };
  let bb = -1;
  for (let j = e - 2; j <= e; j++) if (CL(j) < neck(j) - 0.1 * atr) { bb = j; break; }
  if (bb >= 0) return CL(e) < neck(e) ? finish(c, e, { ...base, status: "Breakout", breakBar: bb, level: g * neck(bb) }) : null;
  if (CL(e) > neck(e) && CL(e) - neck(e) <= 0.35 * Hh) return finish(c, e, { ...base, status: "Approaching", level: g * neck(e + 1) });
  return null;
}
// Support / resistance: a price area touched by 3+ swing points
function keys(c, P, e, atr) {
  const from = Math.max(0, e - 300), pts = [];
  for (const i of P.hi) if (i >= from && i + K <= e) pts.push([i, c[i].high]);
  for (const i of P.lo) if (i >= from && i + K <= e) pts.push([i, c[i].low]);
  const found = [];
  for (const seed of pts) {
    const m = pts.filter(q => Math.abs(q[1] - seed[1]) <= 0.3 * atr);
    if (m.length >= 3) found.push({ level: m.reduce((t, q) => t + q[1], 0) / m.length, n: m.length, first: Math.min(...m.map(q => q[0])), last: Math.max(...m.map(q => q[0])) });
  }
  found.sort((a, b) => b.n - a.n);
  const used = [], out = [], price = c[e].close;
  for (const f of found) {
    if (used.some(u => Math.abs(u - f.level) < 0.6 * atr)) continue;
    used.push(f.level);
    const quality = 100 * (0.6 * Math.min(1, (f.n - 2) / 4) + 0.4 * Math.min(1, (f.last - f.first) / 150));
    const lines = [{ pts: [[f.first, f.level], [e + EXT, f.level]], role: "k" }];
    let dir = 0, b = -1;
    for (let j = e - 2; j <= e; j++) {
      if (c[j - 1].close <= f.level && c[j].close > f.level + 0.1 * atr) { dir = 1; b = j; break; }
      if (c[j - 1].close >= f.level && c[j].close < f.level - 0.1 * atr) { dir = -1; b = j; break; }
    }
    const base = { quality, lines, start: f.first, level: f.level, H: 2.5 * atr };
    if (dir) {
      if (dir * (price - f.level) > 0) out.push(finish(c, e, { ...base, type: dir > 0 ? "Resistance level" : "Support level", dir, status: "Breakout", breakBar: b }));
    } else if (Math.abs(price - f.level) <= 0.8 * atr) {
      out.push(finish(c, e, { ...base, type: f.level > price ? "Resistance level" : "Support level", dir: f.level > price ? 1 : -1, status: "Approaching" }));
    }
  }
  return out.filter(Boolean);
}
function detect(c, P, A, e) {
  const atr = A[e];
  if (!(atr > 0) || e < 60) return [];
  const hs = upto(P.hi, e), ls = upto(P.lo, e), best = {};
  const keep = p => { if (p && (!best[p.type] || p.quality > best[p.type].quality)) best[p.type] = p; };
  for (const k of [3, 2]) if (hs.length >= k && ls.length >= k) keep(linePattern(c, hs.slice(-k), ls.slice(-k), e, atr));
  for (const g of [1, -1]) { keep(dbl(c, hs, ls, e, atr, g)); keep(hns(c, hs, ls, e, atr, g)); }
  keys(c, P, e, atr).forEach(keep);
  return Object.values(best);
}
const detectAll = c => detect(c, pivots(c), calcATR(c), c.length - 1);
// Past test: every confirmed breakout in the loaded history, followed forward until target or stop
function backtest(c) {
  const P = pivots(c), A = calcATR(c), ev = [], last = {};
  for (let e = 80; e < c.length - 1; e++) {
    for (const p of detect(c, P, A, e)) {
      if (p.status !== "Breakout" || p.breakBar !== e) continue;
      const key = p.type + p.dir;
      if (e - (last[key] ?? -99) < 15) continue;
      last[key] = e;
      for (let j = e + 1; j <= Math.min(c.length - 1, e + 150); j++) {
        const sl = p.dir > 0 ? c[j].low <= p.sl : c[j].high >= p.sl, tp = p.dir > 0 ? c[j].high >= p.tp : c[j].low <= p.tp;
        if (sl) { ev.push({ type: p.type, r: -1 }); break; }
        if (tp) { ev.push({ type: p.type, r: p.rr }); break; }
      }
    }
  }
  return ev;
}
function wilson(w, n) {
  if (!n) return [0, 0];
  const z = 1.96, p = w / n, d = 1 + z * z / n, m = p + z * z / (2 * n), s = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [(m - s) / d, (m + s) / d];
}

const TYPES = [...TYPES0, "SMC order block", "ICT sweep + OTE", "SMC trend (BOS)", "SMC reversal (CHoCH)"];
function atr(c, n = 14) {
  let a = 0;
  return c.map((k, i) => {
    const pc = i ? c[i - 1].close : k.open;
    const tr = Math.max(k.high - k.low, Math.abs(k.high - pc), Math.abs(k.low - pc));
    return a += (tr - a) / Math.min(i + 1, n);
  });
}
const PIVOT = 3;    // candles each side that confirm a swing high/low
const EXPIRY = 30;  // candles a limit order stays valid
const STRATS = ["SMC", "ICT", "Trend", "Reversal"];
const WHY = { SMC: "Order block retest after structure break", ICT: "Liquidity sweep + FVG + OTE entry",
  Trend: "Break of structure, fair value gap entry", Reversal: "Sweep + change of character, fair value gap entry" };

// Walks the candles once, using only what was known at each candle.
function findSetups(c) {
  const a = atr(c), setups = [];
  let high = null, low = null, trend = 0, prevHigh = null, prevLow = null;
  for (let i = 2 * PIVOT; i < c.length; i++) {
    // Confirm the swing that formed PIVOT candles ago
    const p = i - PIVOT, around = c.slice(p - PIVOT, i + 1);
    if (around.every(k => k.high <= c[p].high)) { prevHigh = high; high = { i: p, price: c[p].high, broken: false }; }
    if (around.every(k => k.low >= c[p].low)) { prevLow = low; low = { i: p, price: c[p].low, broken: false }; }
    for (const d of [1, -1]) {
      const level = d > 0 ? high : low, origin = d > 0 ? low : high, before = d > 0 ? prevLow : prevHigh;
      if (!level || level.broken || d * (c[i].close - level.price) <= 0) continue;
      level.broken = true;
      const reversal = trend === -d; // break against the trend = CHoCH
      trend = d;
      if (!origin || i < 60) continue;
      // Start of the impulse leg: its most extreme candle
      let start = origin.i;
      for (let j = origin.i; j < i; j++) if (d > 0 ? c[j].low <= c[start].low : c[j].high >= c[start].high) start = j;
      const extreme = d > 0 ? c[start].low : c[start].high;
      const swept = !!(before && d * (before.price - extreme) > 0); // ran the previous swing
      // Order block: last opposite candle at the start of the leg
      let ob = start;
      while (ob > Math.max(0, start - 5) && d * (c[ob].close - c[ob].open) >= 0) ob--;
      const leg = c.slice(start, i + 1);
      const tip = d > 0 ? Math.max(...leg.map(k => k.high)) : Math.min(...leg.map(k => k.low));
      // Fair value gaps in the leg: any one, and the nearest in discount (buy) / premium (sell)
      let gap = false, zone = null;
      for (let j = i; j >= start + 2; j--) {
        const near = d > 0 ? c[j].low : c[j].high, far = d > 0 ? c[j - 2].high : c[j - 2].low;
        if (d * (near - far) <= 0) continue;
        gap = true;
        const entry = (near + far) / 2;
        if (d * ((tip + extreme) / 2 - entry) >= 0) { zone = { near, far, entry, from: j - 2 }; break; }
      }
      const stopBase = d > 0 ? Math.min(extreme, c[ob].low) : Math.max(extreme, c[ob].high);
      const sl = stopBase - d * 0.2 * a[i];
      const add = (strat, z) => {
        const risk = d * (z.entry - sl);
        if (risk <= 0 || d * (c[i].close - z.entry) <= 0) return;
        setups.push({ i, d, strat, reversal, side: d > 0 ? "BUY" : "SELL", type: WHY[strat],
          entry: z.entry, sl, tp: z.entry + d * 2 * risk, zone: z, time: c[i].epoch });
      };
      // SMC: retest of the order block
      if (d * (c[ob].close - c[ob].open) < 0) {
        const near = d > 0 ? c[ob].high : c[ob].low, far = d > 0 ? c[ob].low : c[ob].high;
        add("SMC", { near, far, entry: near, from: ob });
      }
      // ICT: liquidity sweep + displacement (gap) + optimal trade entry 62-79%
      if (swept && gap) add("ICT", { near: tip + (extreme - tip) * 0.62, far: tip + (extreme - tip) * 0.79, entry: tip + (extreme - tip) * 0.705, from: start });
      if (zone && !reversal) add("Trend", zone);
      if (zone && reversal && swept) add("Reversal", zone);
    }
  }
  return setups;
}
// Limit order: wait for the fill, then see which of stop or target comes first.
function outcome(c, s) {
  let filled = false;
  for (let j = s.i + 1; j < c.length; j++) {
    const buy = s.d > 0, worst = buy ? c[j].low : c[j].high, best = buy ? c[j].high : c[j].low;
    const onFill = !filled;
    if (!filled) {
      if (s.d * (worst - s.entry) <= 0) filled = true;
      else if (s.d * (best - s.tp) >= 0 || j - s.i >= EXPIRY) return { state: "CANCELLED", r: 0, end: j };
      else continue;
    }
    if (s.d * (worst - s.sl) <= 0) return { state: "DONE", r: -1, end: j };
    // On the fill candle we can't know if target came after entry, so don't count it
    if (!onFill && s.d * (best - s.tp) >= 0) return { state: "DONE", r: 2, end: j };
  }
  return { state: filled ? "ACTIVE" : "PENDING", r: 0, end: c.length };
}

const SMC_LABEL = { SMC: "SMC order block", ICT: "ICT sweep + OTE", Trend: "SMC trend (BOS)", Reversal: "SMC reversal (CHoCH)" };
const SMC_TYPES = Object.values(SMC_LABEL);
// Latest still-open limit setup for each smart-money strategy
function smcLive(c) {
  const all = findSetups(c), out = [], e = c.length - 1;
  for (const st of STRATS) {
    const mine = all.filter(s => s.strat === st), s = mine[mine.length - 1];
    if (!s || outcome(c, s).state !== "PENDING") continue;
    out.push({ type: SMC_LABEL[st], why: WHY[st], kind: "smc", dir: s.d, status: "Pending", entry: s.entry, tp: s.tp, sl: s.sl, rr: 2,
      quality: null, level: s.entry, lines: [], zone: { from: s.zone.from, near: s.zone.near, far: s.zone.far }, start: Math.max(0, Math.min(s.zone.from, s.i)), end: e, breakBar: s.i });
  }
  return out;
}
function smcBacktest(c) {
  const all = findSetups(c), ev = [];
  for (const st of STRATS) {
    let free = 0;
    for (const s of all.filter(x => x.strat === st)) {
      if (s.i < free) continue;
      const o = outcome(c, s);
      free = o.end;
      if (o.r) ev.push({ type: SMC_LABEL[st], r: o.r > 0 ? 2 : -1 });
    }
  }
  return ev;
}

// ---------- Deriv feed ----------
function open() {
  return new Promise((ok, fail) => {
    const ws = new WebSocket(WS_URL), pend = new Map();
    let id = 0;
    ws.onmessage = e => {
      const m = JSON.parse(typeof e.data === "string" ? e.data : e.data.toString());
      const p = pend.get(m.req_id);
      if (!p) return;
      pend.delete(m.req_id);
      m.error ? p.fail(new Error(m.error.message)) : p.ok(m);
    };
    ws.onerror = () => fail(new Error("Could not connect to Deriv"));
    ws.onopen = () => ok({
      ws,
      call: msg => new Promise((res, rej) => {
        const n = ++id;
        pend.set(n, { ok: res, fail: rej });
        ws.send(JSON.stringify({ ...msg, req_id: n }));
        setTimeout(() => { if (pend.delete(n)) rej(new Error("Timed out")); }, 20000);
      }),
    });
  });
}
// ---------- Telegram ----------
async function tgSend(text) {
  try {
    const r = await fetch(`${TG}/bot${TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: CHAT, text }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) { console.error("Telegram refused the message:", j.description || r.status); return false; }
    return true;
  } catch (e) { console.error("Could not reach Telegram:", e.message); return false; }
}
const fmt = (v, dp) => v.toFixed(dp);
const clock = () => new Date().toLocaleString("en-GB", { timeZone: TZ, hour12: false, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
function message(c) {
  const p = c.p, s = p.dir > 0 ? "BUY" : "SELL";
  return `${s === "BUY" ? "🟢" : "🔴"} ${s} ${c.name} (${c.market})\n${p.type} · ${c.state}\nTimeframe: ${TFNAME}\nEntry: ${fmt(p.entry, c.dp)}\nTake profit: ${fmt(p.tp, c.dp)}\nStop loss: ${fmt(p.sl, c.dp)}\nReward:risk 1:${p.rr.toFixed(1)}` +
    (p.quality != null ? `\nQuality: ${p.quality}/100` : "") + (p.kind === "smc" && c.state === "Pending" ? "\nPlace a limit order at the entry." : "") + `\n${clock()} (${TZ})`;
}
// ---------- one scan ----------
async function scanOnce() {
  const d = await open(), cands = [];
  let assets = 0, failed = 0;
  try {
    const list = (await d.call({ active_symbols: "brief" })).active_symbols
      .map(s => ({ code: s.underlying_symbol || s.symbol, market: s.market_display_name || s.market, raw: s.market, name: s.underlying_symbol_name || s.display_name || s.underlying_symbol || s.symbol }))
      .filter(s => MARKETS.test(s.raw));
    if (!list.length) throw new Error("Deriv returned no symbols for these markets");
    for (const s of list) {
      try {
        const m = await d.call({ ticks_history: s.code, style: "candles", granularity: GRAN, count: 1000, end: "latest" });
        const c = m.candles.map(k => ({ epoch: +k.epoch, open: +k.open, high: +k.high, low: +k.low, close: +k.close }));
        if (c.length < 120) continue;
        assets++;
        const cc = c.slice(0, -1), price = c[c.length - 1].close, ps = +m.pip_size;
        const dp = ps >= 1 ? Math.min(ps, 8) : ps > 0 ? Math.round(-Math.log10(ps)) : 2;
        for (const p of [...detectAll(cc), ...smcLive(cc)]) {
          if (p.dir * (price - p.tp) >= 0 || p.dir * (price - p.sl) <= 0) continue;
          let state;
          if (p.kind === "smc") state = p.dir * (price - p.entry) <= 0 ? "At entry now" : "Pending";
          else if (p.status === "Breakout") state = "Breakout";
          else continue;                                             // approaching patterns are not alerted
          if (p.quality != null && p.quality < MIN_Q) continue;
          const key = `${s.code}:${p.type}:${p.dir}:${cc[p.breakBar] ? cc[p.breakBar].epoch : ""}:${state}`;
          cands.push({ key, p, state, dp, name: s.name, market: s.market });
        }
      } catch (e) { failed++; }
      await sleep(120);
    }
  } finally { try { d.ws.close(); } catch (e) {} }
  return { cands, assets, failed };
}
async function run() {
  const { cands, assets, failed } = await scanOnce();
  let st = null;
  try { st = JSON.parse(fs.readFileSync(STATE, "utf8")); } catch (e) {}
  const first = !st;
  st = st || { seen: {} };
  const fresh = cands.filter(c => !st.seen[c.key]);
  let sent = 0;
  if (first && !FIRST_SEND) {
    fresh.forEach(c => { st.seen[c.key] = Date.now(); });
    await tgSend(`✅ Scanner connected. Watching ${assets} assets on ${TFNAME}. ${fresh.length} setup(s) already open were noted and will not be sent. You will get new ones from now on.`);
  } else {
    fresh.sort((a, b) => (b.state === "Pending" ? 0 : 1) - (a.state === "Pending" ? 0 : 1) || (b.p.quality ?? 50) - (a.p.quality ?? 50));
    for (const c of fresh.slice(0, MAX_SEND)) {
      if (await tgSend(message(c))) { st.seen[c.key] = Date.now(); sent++; }
      await sleep(1100);                                              // Telegram: about 1 message a second per chat
    }
    const rest = fresh.slice(MAX_SEND);
    if (rest.length) { rest.forEach(c => { st.seen[c.key] = Date.now(); }); await tgSend(`⚠ ${rest.length} more signal(s) were not sent because too many came at once. Open your scanner to see them.`); }
  }
  for (const k of Object.keys(st.seen)) if (Date.now() - st.seen[k] > 3 * 864e5) delete st.seen[k];
  fs.writeFileSync(STATE, JSON.stringify(st));
  console.log(`${new Date().toISOString()} scanned ${assets} assets (${failed} failed), ${cands.length} open setups, ${fresh.length} new, ${sent} sent`);
  if (!assets) throw new Error("No asset could be loaded");
}
(async () => {
  if (!TOKEN || !CHAT) { console.error("Set TELEGRAM_TOKEN and TELEGRAM_CHAT_ID first."); process.exit(1); }
  if (typeof WebSocket === "undefined" || typeof fetch === "undefined") { console.error("Node 22 or newer is required."); process.exit(1); }
  if (TEST) { const ok = await tgSend("✅ Test from your market scanner. Alerts are connected."); console.log(ok ? "Test message sent." : "Test failed."); process.exit(ok ? 0 : 1); }
  if (!LOOP) { try { await run(); } catch (e) { console.error(e.message); process.exit(1); } return; }
  for (;;) { try { await run(); } catch (e) { console.error(e.message); } await sleep(POLL * 1000); }
})();
