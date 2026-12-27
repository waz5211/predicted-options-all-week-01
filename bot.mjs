// Harbor Options Desk — live options bot for predicted-options-all-week-01.
//
// Strategy (MPPM gamma=10 punishes variance, so size is the strategy):
// tiny, short round-trips in the tightest-spread near-the-money contracts.
// A buy pays the ask and a sell gets the bid, so every round-trip starts
// one spread underwater; we only trade when spread <= 5% of mid (above
// that predicted.gg adds a 10%-of-spread surcharge, above 10% it refuses).
// Minimum size only: 0.01 BTC / 0.1 ETH on Deribit, 1 contract on US
// listed options. Hold a few minutes, then sell to flatten. Each
// round-trip is 2 fills toward the >=10 fill gate at minimal variance.
//
// Usage:
//   CT_API_KEY=... BOT_COMMIT8=<commit8> node bot.mjs --venue deribit --minutes 20 --start-n 1
//   CT_API_KEY=... BOT_COMMIT8=<commit8> node bot.mjs --venue us --minutes 20 --start-n 100
//   node bot.mjs --check        (no orders; prints config + candidate scan)
//
// Every race order carries client_order_id mf1.<commit8>.<n> with n
// counting up from --start-n. Only asset_class "option" orders are sent.

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const DERIBIT = 'https://www.deribit.com/api/v2/public';
const MAX_SPREAD_FRAC = 0.05;

function parseArgs(argv) {
  const args = { venue: 'deribit', minutes: 20, startN: 1, check: false, holdSec: 180 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--venue') args.venue = argv[++i];
    else if (a === '--minutes') args.minutes = Number(argv[++i]);
    else if (a === '--start-n') args.startN = Number(argv[++i]);
    else if (a === '--hold-sec') args.holdSec = Number(argv[++i]);
    else if (a === '--check') args.check = true;
    else throw new Error(`unknown arg ${a}`);
  }
  if (!['deribit', 'us'].includes(args.venue)) throw new Error('--venue must be deribit|us');
  if (!(args.minutes > 0)) throw new Error('--minutes must be positive');
  if (!Number.isInteger(args.startN) || args.startN < 1) throw new Error('--start-n must be a positive integer');
  return args;
}

const log = (...xs) => console.log(new Date().toISOString(), ...xs);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, init = {}) {
  const key = process.env.CT_API_KEY;
  if (!key) throw new Error('CT_API_KEY env var is required (never commit it)');
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${key}` },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return body;
}

async function deribitTicker(instrument) {
  const res = await fetch(`${DERIBIT}/ticker?instrument_name=${encodeURIComponent(instrument)}`, {
    headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`deribit ticker HTTP ${res.status} ${instrument}`);
  const doc = await res.json();
  const r = doc.result ?? {};
  return {
    bid: Number(r.best_bid_price), ask: Number(r.best_ask_price),
    mark: Number(r.mark_price), index: Number(r.index_price ?? r.underlying_price),
  };
}

// Parse BTC_USDC-29JAN27-50000-C / ETH_USDC-29JAN27-1600-P
function parseDeribitSymbol(sym) {
  const m = /^(BTC|ETH)_USDC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/.exec(sym);
  if (!m) return null;
  const months = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
  const expiry = Date.UTC(2000 + Number(m[4]), months[m[3]], Number(m[2]), 8, 0, 0);
  return { coin: m[1], expiry, strike: Number(m[5]), kind: m[6] };
}

async function listOptionInstruments(underlying) {
  // predicted.gg keys Deribit options under BTC-USD / ETH-USD and pages
  // ~100 contracts at a time; follow next_cursor to the end.
  const symbols = [];
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const q = `?underlying=${encodeURIComponent(underlying)}&asset_class=option` +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const doc = await api(`/v1/instruments${q}`);
    const items = doc.items ?? doc.instruments ?? doc.data ?? (Array.isArray(doc) ? doc : []);
    symbols.push(...items.map((it) => (typeof it === 'string' ? it : it.symbol ?? it.instrument ?? it.name)).filter(Boolean));
    cursor = doc.next_cursor;
    if (!doc.has_more || !cursor) break;
  }
  return symbols;
}

let seq = 0;
let commit8 = '';
function nextClientOrderId() {
  const id = `mf1.${commit8}.${seq}`;
  seq += 1;
  return id;
}

async function placeOptionOrder(symbol, side, qty) {
  const clientOrderId = nextClientOrderId();
  const req = {
    client_order_id: clientOrderId, symbol, asset_class: 'option',
    side, type: 'market', qty: String(qty), time_in_force: 'day',
  };
  try {
    const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(req) });
    log('ORDER', side, qty, symbol, clientOrderId, 'status=', accepted?.order?.status ?? 'accepted');
    return accepted;
  } catch (err) {
    log('REFUSED', side, qty, symbol, clientOrderId, err.message);
    return null;
  }
}

async function deribitRoundTrip(deadline, holdSec) {
  // Candidates: BTC and ETH contracts expiring 3..45 days out.
  const now = Date.now();
  const symbols = [];
  for (const underlying of ['BTC-USD', 'ETH-USD']) {
    try { symbols.push(...await listOptionInstruments(underlying)); } catch (e) { log('instruments', underlying, e.message); }
  }
  const candidates = [...new Set(symbols)].map((s) => ({ sym: s, p: parseDeribitSymbol(s) }))
    .filter((c) => c.p && c.p.expiry > now + 2 * 86400e3 && c.p.expiry < now + 45 * 86400e3);
  if (!candidates.length) { log('no deribit candidates in expiry window'); return false; }

  // Nearest expiry first; within it, sample strikes around the money.
  candidates.sort((a, b) => a.p.expiry - b.p.expiry);
  const nearestExpiry = candidates[0].p.expiry;
  const near = candidates.filter((c) => c.p.expiry === nearestExpiry);
  // Probe one ticker per coin for the index level, then rank by moneyness.
  const indexByCoin = {};
  for (const coin of ['BTC', 'ETH']) {
    const probe = near.find((c) => c.p.coin === coin);
    if (probe) {
      try { indexByCoin[coin] = (await deribitTicker(probe.sym)).index; } catch { /* skip coin */ }
    }
  }
  const ranked = near
    .filter((c) => indexByCoin[c.p.coin] > 0)
    .sort((a, b) => Math.abs(a.p.strike / indexByCoin[a.p.coin] - 1) - Math.abs(b.p.strike / indexByCoin[b.p.coin] - 1))
    .slice(0, 10);

  let best = null;
  for (const c of ranked) {
    if (Date.now() > deadline) return false;
    try {
      const t = await deribitTicker(c.sym);
      if (!(t.bid > 0 && t.ask > t.bid)) continue;
      const mid = (t.bid + t.ask) / 2;
      const spreadFrac = (t.ask - t.bid) / mid;
      log('quote', c.sym, 'bid', t.bid, 'ask', t.ask, 'spread%', (spreadFrac * 100).toFixed(2));
      if (spreadFrac <= MAX_SPREAD_FRAC && (!best || spreadFrac < best.spreadFrac)) {
        best = { ...c, ...t, mid, spreadFrac };
      }
    } catch (e) { log('ticker fail', c.sym, e.message); }
  }
  if (!best) { log('no contract with spread <=5% right now; waiting'); return false; }

  const qty = best.p.coin === 'BTC' ? '0.01' : '0.1';
  const notional = best.ask * Number(qty);
  // Variance guard: one round-trip may risk at most ~1% of equity in premium.
  try {
    const acct = await api('/v1/account');
    const equity = Number(acct.equity ?? acct.cash ?? 0);
    if (equity > 0 && notional > equity * 0.01) {
      log('skip: premium', notional.toFixed(2), 'exceeds 1% of equity', equity.toFixed(2));
      return false;
    }
    log('equity', equity.toFixed(2), 'premium', notional.toFixed(2));
  } catch (e) { log('account check failed, proceeding at min size:', e.message); }
  log('BUYING', qty, best.sym, 'ask', best.ask, 'notional~', notional.toFixed(2));
  const buy = await placeOptionOrder(best.sym, 'buy', qty);
  if (!buy) return false;
  await sleep(Math.min(holdSec * 1000, Math.max(0, deadline - Date.now())));
  log('SELLING (flatten)', qty, best.sym);
  let sell = await placeOptionOrder(best.sym, 'sell', qty);
  if (!sell) { // one retry: never leave a position open by accident
    await sleep(30_000);
    sell = await placeOptionOrder(best.sym, 'sell', qty);
    if (!sell) log('WARNING: flatten sell refused twice for', best.sym, qty);
  }
  return true;
}

// Parse OCC: SPY270115C00600000
function parseOcc(sym) {
  const m = /^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(sym);
  if (!m) return null;
  return {
    root: m[1], expiry: Date.UTC(2000 + Number(m[2]), Number(m[3]) - 1, Number(m[4])),
    kind: m[5], strike: Number(m[6]) / 1000,
  };
}

async function usRoundTrip(deadline, holdSec) {
  const symbols = await listOptionInstruments('SPY').catch(() => []);
  const now = Date.now();
  const parsed = symbols.map((s) => ({ sym: s, p: parseOcc(s) }))
    .filter((c) => c.p && c.p.root === 'SPY' && c.p.expiry > now + 2 * 86400e3 && c.p.expiry < now + 45 * 86400e3)
    .sort((a, b) => a.p.expiry - b.p.expiry);
  if (!parsed.length) { log('no SPY OCC candidates listed'); return false; }
  const nearestExpiry = parsed[0].p.expiry;
  const near = parsed.filter((c) => c.p.expiry === nearestExpiry);
  // Without an OPRA quote feed we cannot rank by moneyness from predicted.gg
  // alone; pick the median strike of the nearest expiry (close to ATM for a
  // symmetric listed chain) and let the venue refuse wide spreads.
  const strikes = [...new Set(near.map((c) => c.p.strike))].sort((a, b) => a - b);
  const median = strikes[Math.floor(strikes.length / 2)];
  const pick = near.find((c) => c.p.strike === median && c.p.kind === 'C') ?? near[0];
  log('US pick', pick.sym, 'strike', pick.p.strike, 'expiry', new Date(pick.p.expiry).toISOString());
  const buy = await placeOptionOrder(pick.sym, 'buy', '1');
  if (!buy) return false;
  await sleep(Math.min(holdSec * 1000, Math.max(0, deadline - Date.now())));
  log('SELLING (flatten) 1', pick.sym);
  let sell = await placeOptionOrder(pick.sym, 'sell', '1');
  if (!sell) {
    await sleep(30_000);
    sell = await placeOptionOrder(pick.sym, 'sell', '1');
    if (!sell) log('WARNING: flatten sell refused twice for', pick.sym);
  }
  return true;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  commit8 = (process.env.BOT_COMMIT8 || process.env.RACE_COMMIT8 || '').toLowerCase();
  seq = args.startN;
  log('Harbor Options Desk bot', JSON.stringify({ venue: args.venue, minutes: args.minutes, startN: args.startN, check: args.check, commit8: commit8 || '(unset)' }));
  if (args.check) {
    // Startup check only: no orders. Verify key presence shape + API reachability if key set.
    if (!process.env.CT_API_KEY) { log('check: CT_API_KEY unset (expected outside live runs)'); return; }
    const acct = await api('/v1/account');
    log('check: account equity=', acct.equity ?? acct.cash ?? 'unknown');
    const syms = await listOptionInstruments(args.venue === 'us' ? 'SPY' : 'BTC-USD').catch((e) => { log('check instruments:', e.message); return []; });
    log('check: option instruments sample count=', syms.length, syms.slice(0, 3).join(','));
    return;
  }
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('BOT_COMMIT8 must be 8 hex chars of the submitted commit');
  const deadline = Date.now() + args.minutes * 60_000;
  // Report any pre-existing option positions so a slice never silently
  // stacks on top of a leftover from an earlier run.
  try {
    const pos = await api('/v1/positions');
    const items = (pos.items ?? []).filter((p) => Number(p.qty ?? 0) !== 0);
    log('open positions at start:', items.length, items.map((p) => `${p.symbol}:${p.qty}`).join(' ') || '(none)');
  } catch (e) { log('positions check failed:', e.message); }
  let trips = 0;
  while (Date.now() < deadline) {
    const before = seq;
    const done = args.venue === 'us'
      ? await usRoundTrip(deadline, args.holdSec)
      : await deribitRoundTrip(deadline, args.holdSec);
    if (done) trips += 1;
    log('round-trip done=', done, 'orders used=', seq - before, 'next n=', seq);
    if (Date.now() < deadline) await sleep(Math.min(60_000, Math.max(0, deadline - Date.now())));
  }
  log('slice finished. round-trips=', trips, 'next --start-n should be', seq);
}

main().catch((err) => { console.error('fatal:', err.message); process.exit(1); });
