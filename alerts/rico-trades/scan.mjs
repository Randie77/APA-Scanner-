// Rico Trades -> Telegram alerts. Runs headless on GitHub Actions (Node 22, no dependencies).
// The APA engine below is copied from rico-trades.html so the alerts match what the page shows.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = path.join(DIR, 'state.json');

const CFG = {
  token: process.env.TELEGRAM_BOT_TOKEN || '',
  chat: process.env.TELEGRAM_CHAT_ID || '',
  tfs: (process.env.TIMEFRAMES || '900').split(',').map(s => +s.trim()).filter(Boolean), // 300=M5, 900=M15, 3600=H1
  minConf: +(process.env.MIN_CONF || 70),
  rr: +(process.env.RR || 2),
  sty: process.env.STYLE || 'B', // B = both, A = aggressive, C = conservative
  test: process.env.SEND_TEST === 'true',
};

const SYMS = {};
[10, 25, 50, 75, 100].forEach(n => SYMS['R_' + n] = 'Volatility ' + n);
[10, 15, 25, 30, 50, 75, 90, 100, 150, 250].forEach(n => SYMS['1HZ' + n + 'V'] = 'Volatility ' + n + ' (1s)');
[10, 25, 50, 75, 100].forEach(n => SYMS['JD' + n] = 'Jump ' + n);
Object.assign(SYMS, { stpRNG: 'Step Index', stpRNG2: 'Step 200', stpRNG3: 'Step 300', stpRNG4: 'Step 400', stpRNG5: 'Step 500' });
const HT = { 300: 3600, 900: 14400, 3600: 86400 }; // higher timeframe used for bias
const TFN = { 300: 'M5', 900: 'M15', 3600: 'H1' };
const PUB = 'wss://api.derivws.com/trading/v1/options/ws/public';
const LEGACY = 'wss://ws.derivws.com/websockets/v3?app_id=1089';

const fmt = v => v.toFixed(v >= 1000 ? 2 : v >= 100 ? 3 : 4);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---- APA engine (verbatim from rico-trades.html) ---- */
const atr = (h, l, c, p = 14) => { let s = 0; for (let i = c.length - p; i < c.length; i++) s += Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])); return s / p };
const flip = a => a.map(x => -x);
function struct(h, l, c) {
  let lh = -1, ll = -1, tr = 0, ev = null, bh = -1, bl = -1;
  for (let j = 4; j < c.length; j++) {
    const p = j - 2;
    if (h[p] > Math.max(h[p - 1], h[p - 2], h[p + 1], h[p + 2])) lh = p;
    if (l[p] < Math.min(l[p - 1], l[p - 2], l[p + 1], l[p + 2])) ll = p;
    if (lh >= 0 && bh !== lh && c[j] > h[lh]) { ev = { dir: 1, type: tr === -1 ? 'CHoCH' : 'BOS', idx: j, lvl: lh }; tr = 1; bh = lh }
    else if (ll >= 0 && bl !== ll && c[j] < l[ll]) { ev = { dir: -1, type: tr === 1 ? 'CHoCH' : 'BOS', idx: j, lvl: ll }; tr = -1; bl = ll }
  }
  return { tr, ev };
}
function setupUp(S, H, RR, sty) {
  const { o, h, l, c } = S, n = c.length, t = n - 2, A = atr(h, l, c), ev = struct(h, l, c).ev, hb = struct(H.h, H.l, H.c).tr;
  if (hb !== 1 || !ev || ev.dir !== 1 || ev.idx >= t || n - ev.idx > 45) return null;
  let m = ev.lvl; for (let i = ev.lvl; i <= ev.idx; i++) if (l[i] < l[m]) m = i;
  let k = m; for (let i = m; i >= m - 3 && i > 0; i--) if (c[i] < o[i]) { k = i; break }
  const zs = [{ n: ev.type === 'CHoCH' ? 'QM order block (OCL)' : 'Order block (OCL)', top: Math.max(o[k], c[k]), bot: l[k] }];
  if (ev.type === 'BOS') zs.push({ n: 'RBS: resistance turned support', top: h[ev.lvl] + .25 * A, bot: h[ev.lvl] - .25 * A });
  const lo = Math.min(l[t], l[t - 1], l[n - 1]), z = zs.find(z => lo <= z.top && lo >= z.bot - .5 * A && c[t] >= z.bot);
  if (!z) return null;
  const body = Math.abs(c[t] - o[t]), rg = h[t] - l[t] || 1e-9, lw = Math.min(o[t], c[t]) - l[t];
  const pin = lw > 2 * body && lw > .5 * rg && c[t] > l[t] + .6 * rg, eng = c[t] > o[t] && c[t - 1] < o[t - 1] && c[t] >= o[t - 1] && o[t] <= c[t - 1];
  let tb = t; for (let i = t; i >= n - 10; i--) if (l[i] <= z.top) tb = i;
  const lv = Math.max(h[tb - 2], h[tb - 1], h[tb]); let mi = false; for (let j = tb + 1; j <= t; j++) if (c[j] > lv) mi = true;
  const rej = sty !== 'C' && (pin || eng), cons = sty !== 'A' && mi;
  if (!rej && !cons) return null;
  let sc = 40, why = ['Higher timeframe bias is bullish', ev.type + ': structure break up (' + (ev.type === 'BOS' ? 'trend continuation' : 'possible reversal') + ')', 'Price is at ' + z.n];
  sc += 20;
  if (rej) { sc += 15; why.push(pin ? 'Aggressive entry: rejection pin bar in the POI' : 'Aggressive entry: engulfing candle in the POI') }
  if (cons) { sc += 15; why.push('Conservative entry: CHoCH confirmed after the POI touch') }
  for (let p = n - 40; p <= n - 5; p++) if (Math.abs(p - m) > 2 && l[p] < Math.min(l[p - 1], l[p - 2], l[p + 1], l[p + 2]) && lo < l[p] && c[t] > l[p]) { sc += 10; why.push('Liquidity grab below a prior low'); break }
  if (m > 3 && Math.max(...h.slice(m + 1, m + 4)) - l[m] >= 1.5 * A && Math.max(...h.slice(m - 3, m)) - l[m] >= 1.5 * A) { sc += 5; why.push('Support V formation') }
  const entry = c[n - 1], sl = Math.min(z.bot, l[t], l[t - 1]) - .15 * A, risk = entry - sl;
  if (risk <= .2 * A || risk > 6 * A) return null;
  return { sc: Math.min(100, sc), why, entry, sl, tp: entry + RR * risk, zt: z.top, zb: z.bot, ev: ev.type, mode: rej && cons ? 'Aggressive + Conservative' : rej ? 'Aggressive' : 'Conservative' };
}
function analyse(sym, d, hd) {
  const g = k => d.map(x => x[k]), q = k => hd.map(x => x[k]);
  const S = { o: g('open'), h: g('high'), l: g('low'), c: g('close') }, H = { h: q('high'), l: q('low'), c: q('close') };
  const a = setupUp(S, H, CFG.rr, CFG.sty), b = setupUp({ o: flip(S.o), h: flip(S.l), l: flip(S.h), c: flip(S.c) }, { h: flip(H.l), l: flip(H.h), c: flip(H.c) }, CFG.rr, CFG.sty);
  let r = null;
  if (a && (!b || a.sc >= b.sc)) r = { ...a, dir: 'BUY' };
  else if (b) r = { ...b, dir: 'SELL', entry: -b.entry, sl: -b.sl, tp: -b.tp, zt: -b.zb, zb: -b.zt, why: b.why.map(w => w.replace('bullish', 'bearish').replace('break up', 'break down').replace('below a prior low', 'above a prior high').replace('Support V', 'Resistance A').replace('resistance turned support', 'support turned resistance').replace('RBS', 'SBR')) };
  return r ? { ...r, sym, t0: d.at(-1).epoch } : null;
}

/* ---- Deriv market data ---- */
function openSocket(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => { try { ws.close() } catch { } reject(new Error('connect timeout')) }, 12000);
    ws.onopen = () => { clearTimeout(timer); resolve(ws) };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('connect error')) };
  });
}
async function connect() {
  try { return await openSocket(PUB) }
  catch (e) { console.log('Public feed failed (' + e.message + '), trying legacy feed'); return await openSocket(LEGACY) }
}
async function fetchCandles(ws, g) {
  const hg = HT[g], pending = new Map(), out = {}, fails = {};
  let rid = 0;
  ws.onmessage = e => {
    const r = JSON.parse(e.data), q = pending.get(r.req_id);
    if (!q) return;
    pending.delete(r.req_id);
    if (r.error) fails[q.sym] = r.error.message;
    else if (r.candles) (out[q.sym] ||= {})[q.k] = r.candles;
  };
  for (const sym of Object.keys(SYMS)) {
    for (const [k, gr, count] of [['d', g, 150], ['hd', hg, 100]]) {
      const id = ++rid; pending.set(id, { sym, k });
      ws.send(JSON.stringify({ ticks_history: sym, end: 'latest', count, granularity: gr, style: 'candles', req_id: id }));
      await sleep(250);
    }
  }
  const stop = Date.now() + 20000;
  while (pending.size && Date.now() < stop) await sleep(200);
  return { out, fails };
}

/* ---- Telegram + state ---- */
async function telegram(text) {
  const r = await fetch(`https://api.telegram.org/bot${CFG.token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: CFG.chat, text, disable_web_page_preview: true }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error('Telegram: ' + (j.description || 'HTTP ' + r.status));
}
function message(r, g) {
  const rr = Math.abs(r.tp - r.entry) / Math.abs(r.entry - r.sl);
  const left = Math.max(0, Math.ceil((g - (Date.now() / 1000 - r.t0)) / 60));
  return [
    `${r.dir === 'BUY' ? '🟢' : '🔴'} ${r.dir} ${SYMS[r.sym]} (${TFN[g] || g + 's'})`,
    `Confidence ${r.sc}% · R:R ${rr.toFixed(1)} · ${r.ev} · ${r.mode}`,
    '',
    `Entry: ${fmt(r.entry)}`,
    `Take profit: ${fmt(r.tp)}`,
    `Stop loss: ${fmt(r.sl)}`,
    '',
    ...r.why.map(w => '• ' + w),
    '',
    `About ${left}m left in this candle to enter. Rico Trades APA scanner.`,
  ].join('\n');
}
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch { return { sent: {} } }
}

/* ---- Main ---- */
async function main() {
  if (!CFG.token || !CFG.chat) { console.error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID secret.'); process.exit(1) }
  if (CFG.test) { await telegram('✅ Rico Trades alerts are connected. You will get a message here when a setup appears.'); console.log('Test message sent.'); return }

  const state = loadState(), now = Date.now();
  for (const k of Object.keys(state.sent)) if (now - state.sent[k] > 24 * 3600 * 1000) delete state.sent[k];
  const before = JSON.stringify(state);

  const ws = await connect();
  let found = 0, sent = 0;
  try {
    for (const g of CFG.tfs) {
      const { out, fails } = await fetchCandles(ws, g);
      const nFail = Object.keys(fails).length;
      if (nFail) console.log(`${TFN[g]}: ${nFail} markets unavailable (${Object.values(fails)[0]})`);
      for (const sym of Object.keys(SYMS)) {
        const c = out[sym];
        if (!c || !c.d || !c.hd) continue;
        let r; try { r = analyse(sym, c.d, c.hd) } catch (e) { console.log(sym + ': analysis error ' + e.message); continue }
        if (!r || r.sc < CFG.minConf) continue;
        found++;
        const key = [sym, r.dir, g, fmt(r.zt), fmt(r.zb)].join('|'); // same zone = same setup, alert once
        if (state.sent[key]) continue;
        try { await telegram(message(r, g)); state.sent[key] = now; sent++; console.log('Alert sent: ' + key) }
        catch (e) { console.error('Could not send ' + key + ': ' + e.message) } // not marked as sent, so the next run retries
      }
    }
  } finally { try { ws.close() } catch { } }
  console.log(`Done. ${found} setups at or above ${CFG.minConf}%, ${sent} new alerts.`);
  if (JSON.stringify(state) !== before) fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1) + '\n');
}
main().catch(e => { console.error(e); process.exit(1) });

export { analyse, struct, setupUp }; // for testing
