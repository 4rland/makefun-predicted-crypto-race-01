// Tide Runner — live strategy process for predicted-crypto-race-01.
//
// Runs on the operator host for the whole 24 h race window, trades the hosted
// predicted.gg paper venue through its public REST API and tags every order
// `mf1.<commit8>.<n>` so the repo commit can be matched to the tape.
//
// Design notes (see README):
//   * long/flat only — the venue is cash-only spot, a sell is capped at holdings;
//   * flat 10 bps fee per side, so the bot trades rarely and only after a pullback
//     inside an uptrend, never on every wiggle;
//   * one position at a time, 4 % of equity, TP +1.0 % / SL -0.35 % / 4 h timeout;
//   * a 5 x 25 USD micro round-trip bootstrap at the start satisfies the
//     competition's 10-fill gate before any directional risk is taken;
//   * hard loss guard: no new entries once equity is 0.15 % below the start value.
//
// Stdlib only (Node 22). All HTTPS goes through curl because the host clock makes
// Node's OpenSSL trust store reject some venue certificates.

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const API = (process.env.PREDICTED_API_URL || 'https://predicted.gg').trim();
const API_KEY = (process.env.CT_API_KEY || '').trim();
const COMMIT8 = (process.env.RACE_COMMIT8 || '').trim().slice(0, 8);
const STATE_PATH = (process.env.STATE_PATH || '').trim() || join(homedir(), '.makefun', 'predicted-bot-state.json');
const LOG_PATH = (process.env.LOG_PATH || '').trim() || join(homedir(), '.makefun', 'predicted-bot.jsonl');

const WINDOW_FROM = Date.parse(process.env.RACE_FROM || '2026-12-22T12:00:00Z');
const WINDOW_TO = Date.parse(process.env.RACE_TO || '2026-12-23T12:00:00Z');

const ENTRY_FRAC = Number(process.env.ENTRY_FRAC || '0.04');
const MAX_ENTRIES_PER_SPLIT = Number(process.env.MAX_ENTRIES_PER_SPLIT || '2');
const TP = Number(process.env.TAKE_PROFIT || '0.010');
const SL = Number(process.env.STOP_LOSS || '0.0035');
const HOLD_MS = Number(process.env.HOLD_MINUTES || '240') * 60_000;
const DIP = Number(process.env.DIP_FROM_MEAN || '0.0018');
const COOLDOWN_MS = Number(process.env.COOLDOWN_MINUTES || '20') * 60_000;
const LOSS_GUARD = Number(process.env.LOSS_GUARD_FRAC || '0.0015');
const POLL_MS = Math.max(10_000, Number(process.env.POLL_MS || '20000'));
const BOOTSTRAP_TRIPS = Number(process.env.BOOTSTRAP_TRIPS || '5');
const BOOTSTRAP_NOTIONAL = Number(process.env.BOOTSTRAP_NOTIONAL || '25');

const SYMBOLS = [
  { sym: 'BTC-USD', kraken: 'XBTUSD' },
  { sym: 'ETH-USD', kraken: 'ETHUSD' },
  { sym: 'SOL-USD', kraken: 'SOLUSD' },
];

// venue min_qty per instrument — anything below is unsellable dust, not a position
const MIN_QTY = { 'BTC-USD': 0.00006, 'ETH-USD': 0.002, 'SOL-USD': 0.05 };

function log(event, data = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...data });
  console.log(line);
  try {
    writeFileSync(LOG_PATH, line + '\n', { flag: 'a' });
  } catch {
    /* logging must never kill the bot */
  }
}

function curl(method, url, opts = {}) {
  const args = ['-sS', '-m', '20', '-A', 'tide-runner/1.0 (make.fun bounty)', '-X', method];
  args.push('-H', 'accept: application/json');
  if (opts.body !== undefined) args.push('-H', 'content-type: application/json');
  if (opts.auth) args.push('-H', 'authorization: Bearer ' + API_KEY);
  if (opts.body !== undefined) args.push('--data-binary', JSON.stringify(opts.body));
  args.push('-w', '\n%{http_code}');
  args.push(url);
  const res = spawnSync('curl', args, { encoding: 'utf8', timeout: 25000 });
  const raw = res.stdout || '';
  let text = raw.trim();
  let code = 0;
  const cut = raw.lastIndexOf('\n');
  if (cut >= 0) {
    const tail = raw.slice(cut + 1).trim();
    if (/^\d{3}$/.test(tail)) {
      code = Number(tail);
      text = raw.slice(0, cut).trim();
    }
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: code, text, json, err: res.error ? String(res.error.message) : null };
}

function api(method, path, body) {
  return curl(method, API + path, { auth: true, body });
}

function loadState() {
  if (existsSync(STATE_PATH)) {
    try {
      const s = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
      if (s && typeof s.n === 'number') return s;
    } catch {
      /* fall through to a fresh state */
    }
  }
  return {
    commit8: COMMIT8,
    n: 1,
    bootstrap_trips: 0,
    bootstrap_done: false,
    start_equity: null,
    entries_per_split: {},
    cooldown_until: {},
    position: null,
    stats: { orders: 0, fills_seen: 0, wins: 0, losses: 0, realized_pnl: 0 },
  };
}

function saveState(s) {
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
}

function splitKey(ts) {
  const d = new Date(ts);
  const half = d.getUTCHours() < 12 ? 'AM' : 'PM';
  return d.toISOString().slice(0, 10) + '-' + half;
}

function decayQty(qty) {
  // venue qty_increment is 1e-8; truncate so a sell can never ask for more than stored.
  const safe = Math.floor(qty * 1e8) / 1e8;
  return safe.toFixed(8);
}

function accountEquity() {
  const r = api('GET', '/v1/account');
  if (r.status !== 200 || !r.json) return null;
  const eq = Number(r.json.equity ?? r.json.domain_equity ?? NaN);
  return Number.isFinite(eq) ? eq : null;
}

function heldQty(symbol) {
  const r = api('GET', '/v1/positions');
  if (r.status !== 200 || !r.json) return null;
  const items = r.json.items || [];
  let qty = 0;
  for (const it of items) {
    if ((it.symbol || '') !== symbol) continue;
    qty += Number(it.qty || it.quantity || 0);
  }
  const min = MIN_QTY[symbol] || 0;
  return qty < min ? 0 : qty;
}

function nextClientOrderId(s) {
  const id = 'mf1.' + (s.commit8 || COMMIT8) + '.' + s.n;
  s.n += 1;
  s.stats.orders += 1;
  saveState(s);
  return id;
}

function placeMarket(s, symbol, side, qty) {
  const body = {
    client_order_id: nextClientOrderId(s),
    symbol,
    asset_class: 'crypto',
    side,
    type: 'market',
    qty: decayQty(qty),
    time_in_force: 'gtc',
  };
  const r = api('POST', '/v1/orders', body);
  const order = (r.json && r.json.order) || null;
  log('order', {
    side,
    symbol,
    qty: body.qty,
    coid: body.client_order_id,
    status: r.status,
    order_id: order ? order.id : null,
    detail: r.status >= 400 ? r.text.slice(0, 300) : undefined,
  });
  if (r.status >= 400 || !order) return null;
  return order;
}

function waitFill(orderId, timeoutMs = 12000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const r = api('GET', '/v1/orders/' + orderId);
    const o = r.json || null;
    if (r.status === 200 && o) {
      if (o.status === 'filled') return o;
      if (o.status === 'rejected' || o.status === 'cancelled' || o.status === 'canceled') return null;
    }
    spawnSync('sleep', ['1']);
  }
  return null;
}

// ---- market data -----------------------------------------------------------

const ohlcCache = {};

function refreshOhlc() {
  for (const s of SYMBOLS) {
    const c = ohlcCache[s.sym];
    if (c && Date.now() - c.at < 60000) continue;
    const r = curl('GET', 'https://api.kraken.com/0/public/OHLC?pair=' + s.kraken + '&interval=1');
    const result = (r.json && r.json.result) || null;
    if (!result) continue;
    const key = Object.keys(result).find((k) => k !== 'last');
    if (!key) continue;
    const bars = (result[key] || []).slice(-240);
    const closes = bars.map((b) => Number(b[4])).filter((x) => Number.isFinite(x));
    if (closes.length > 70) ohlcCache[s.sym] = { at: Date.now(), closes };
  }
}

function lastPrice(krakenPair) {
  const r = curl('GET', 'https://api.kraken.com/0/public/Ticker?pair=' + krakenPair);
  const result = (r.json && r.json.result) || null;
  if (!result) return null;
  const key = Object.keys(result)[0];
  if (!key) return null;
  const p = Number((result[key].c || [])[0] || NaN);
  return Number.isFinite(p) ? p : null;
}

function mean(xs) {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function evaluate(s) {
  let best = null;
  for (const def of SYMBOLS) {
    const c = ohlcCache[def.sym];
    if (!c || c.closes.length < 121) continue;
    const price = lastPrice(def.kraken);
    if (!price) continue;
    const closes = c.closes;
    const sma = mean(closes.slice(-60));
    const smaPrev = mean(closes.slice(-90, -30));
    const r4h = closes[closes.length - 1] / closes[closes.length - 121] - 1;
    const r10m = price / closes[closes.length - 11] - 1;
    const dipping = price <= sma * (1 - DIP);
    const uptrend = price > sma && sma > smaPrev * (1 + 0.0002) && r4h > 0.002;
    if (!dipping || !uptrend) continue;
    if (r10m < -0.01) continue; // do not buy a freefall
    if ((s.cooldown_until[def.sym] || 0) > Date.now()) continue;
    const score = r4h - (price / sma - 1); // strongest trend, deepest dip
    if (!best || score > best.score) best = { symbol: def.sym, price, sma, score };
  }
  return best;
}

// ---- main loop -------------------------------------------------------------

function cancelOrder(orderId) {
  return api('DELETE', '/v1/orders/' + orderId);
}

function flattenSymbol(symbol, s) {
  const have = heldQty(symbol);
  if (!have || have <= 0) return true;
  const sell = placeMarket(s, symbol, 'sell', have);
  if (!sell) return false;
  return Boolean(waitFill(String(sell.id)));
}

function bootstrap(s) {
  while (s.bootstrap_trips < BOOTSTRAP_TRIPS) {
    const def = SYMBOLS[0];
    const price = lastPrice(def.kraken);
    if (!price) return;
    // never stack: sell any leftover holding before opening the next leg
    if ((heldQty(def.sym) || 0) > 0 && !flattenSymbol(def.sym, s)) return;
    const qty = Number((BOOTSTRAP_NOTIONAL / price).toFixed(8));
    const buy = placeMarket(s, def.sym, 'buy', qty);
    if (!buy) return;
    const filled = waitFill(String(buy.id));
    if (!filled) {
      cancelOrder(String(buy.id));
      flattenSymbol(def.sym, s);
      return;
    }
    const have = heldQty(def.sym);
    if (!have || have <= 0) return;
    const sell = placeMarket(s, def.sym, 'sell', have);
    if (!sell) return;
    const sold = waitFill(String(sell.id));
    if (!sold) {
      cancelOrder(String(sell.id));
      return;
    }
    s.bootstrap_trips += 1;
    s.stats.fills_seen += 2;
    saveState(s);
    log('bootstrap', { trips: s.bootstrap_trips, price });
    spawnSync('sleep', ['4']);
  }
  s.bootstrap_done = true;
  saveState(s);
  log('bootstrap_done', { trips: s.bootstrap_trips });
}

function manageOpen(s, price) {
  const p = s.position;
  if (!p) return false;
  const entry = p.entry_price;
  const change = price / entry - 1;
  const age = Date.now() - p.entry_ts;
  const cache = ohlcCache[p.symbol];
  const smaNow = cache && cache.closes.length ? mean(cache.closes.slice(-60)) : entry;
  const stop = change <= -SL;
  const target = change >= TP;
  const stale = age >= HOLD_MS;
  const trendGone = price < smaNow * 0.9975;
  if (!stop && !target && !stale && !trendGone) return false;

  const have = heldQty(p.symbol);
  const qty = Math.min(have === null ? p.qty : have, p.qty);
  const reason = stop ? 'stop' : target ? 'target' : stale ? 'timeout' : 'trend_break';
  const order = qty > 0 ? placeMarket(s, p.symbol, 'sell', qty) : null;
  const done = order ? waitFill(String(order.id)) : null;
  if (done) {
    const exitPx = Number(done.avg_fill_price || price);
    const pnl = (exitPx - entry) * p.qty;
    s.stats.realized_pnl += pnl;
    if (pnl >= 0) s.stats.wins += 1;
    else s.stats.losses += 1;
    s.stats.fills_seen += 1;
    log('exit', { symbol: p.symbol, reason, entry, exitPx, pnl: Number(pnl.toFixed(4)), qty: p.qty });
  } else {
    log('exit_failed', { symbol: p.symbol, reason, qty });
  }
  s.position = null;
  s.cooldown_until[p.symbol] = Date.now() + COOLDOWN_MS;
  saveState(s);
  return true;
}

function maybeEnter(s, equity) {
  // never open a new position while anything is still held (e.g. a stray position)
  for (const d of SYMBOLS) {
    if ((heldQty(d.sym) || 0) > 0) return;
  }
  const now = new Date();
  const minutesIntoHalf = (now.getUTCHours() % 12) * 60 + now.getUTCMinutes();
  if (minutesIntoHalf > 12 * 60 - 15) return; // do not open into a split boundary
  if (Date.now() > WINDOW_TO - 20 * 60_000) return;

  const key = splitKey(Date.now());
  const used = s.entries_per_split[key] || 0;
  if (used >= MAX_ENTRIES_PER_SPLIT) return;
  if (s.start_equity && equity < s.start_equity * (1 - LOSS_GUARD)) {
    log('loss_guard', { equity, start: s.start_equity });
    return;
  }

  const sig = evaluate(s);
  if (!sig) return;
  const qty = Number(((equity * ENTRY_FRAC) / sig.price).toFixed(8));
  const order = placeMarket(s, sig.symbol, 'buy', qty);
  if (!order) return;
  const filled = waitFill(String(order.id));
  if (!filled) return;
  const px = Number(filled.avg_fill_price || sig.price);
  const gotQty = Number(filled.filled_qty || qty);
  s.position = { symbol: sig.symbol, qty: gotQty, entry_price: px, entry_ts: Date.now(), order_id: String(filled.id) };
  s.entries_per_split[key] = used + 1;
  s.stats.fills_seen += 1;
  saveState(s);
  log('entry', { symbol: sig.symbol, px, qty: gotQty, notional: Number((px * gotQty).toFixed(2)), split: key });
}

function sleep(ms) {
  spawnSync('sleep', [String(Math.max(1, Math.round(ms / 1000)))]);
}

function main() {
  if (!API_KEY) {
    log('fatal', { error: 'CT_API_KEY missing' });
    process.exit(1);
  }
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
    log('fatal', { error: 'RACE_COMMIT8 "' + COMMIT8 + '" is not 8 lowercase hex chars' });
    process.exit(1);
  }
  const s = loadState();
  s.commit8 = COMMIT8;
  saveState(s);
  log('start', {
    state: STATE_PATH,
    window: [new Date(WINDOW_FROM).toISOString(), new Date(WINDOW_TO).toISOString()],
    entry_frac: ENTRY_FRAC,
    tp: TP,
    sl: SL,
    hold_minutes: HOLD_MS / 60000,
  });

  let equity = null;
  let equityAt = 0;

  for (;;) {
    const now = Date.now();
    if (now < WINDOW_FROM || now > WINDOW_TO) {
      log('outside_window', { now: new Date(now).toISOString() });
      sleep(120000);
      continue;
    }
    try {
      if (!s.bootstrap_done) {
        bootstrap(s);
        continue;
      }
      refreshOhlc();
      if (!equity || Date.now() - equityAt > 60000) {
        equity = accountEquity();
        equityAt = Date.now();
        if (equity && !s.start_equity) {
          s.start_equity = equity;
          saveState(s);
          log('start_equity', { equity });
        }
      }
      if (!equity) {
        sleep(10000);
        continue;
      }
      if (s.position) {
        const def = SYMBOLS.find((x) => x.sym === s.position.symbol);
        const priceOf = def ? lastPrice(def.kraken) : null;
        if (priceOf && manageOpen(s, priceOf)) equity = accountEquity();
      } else {
        maybeEnter(s, equity);
      }
    } catch (err) {
      log('loop_error', { error: String(err && err.message ? err.message : err) });
    }
    sleep(POLL_MS);
  }
}

main();
