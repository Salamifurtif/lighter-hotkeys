import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stoppedAt, trimIdle, flowAmount, addFlow, sessionSummary, dailyTotals, monthTotals, dayKey } from '../extension/journal-core.js';

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

const AT = Date.UTC(2026, 11, 31, 1, 30); // not at funding time
test('deposit / withdrawal: flat, or during a trade; not around a position change, a close, fees or funding', () => {
  const f = (o) => flowAmount({ prev: 100, next: 161, at: AT, ...o });
  assert.equal(f({}), 61);
  assert.equal(f({ next: 97 }), -3);
  assert.equal(f({ next: 100.004 }), 0);                  // noise
  assert.equal(f({ prev: NaN }), 0);                      // first reading
  assert.equal(f({ next: 99.9, lastCloseAt: AT - 5000 }), 0); // trade just closed
  assert.equal(f({ next: 99.6, changedAt: AT + 1000 }), 0);   // opening cost, seen before the position
  assert.equal(f({ notional: 4500, changedAt: AT - 60000 }), 61); // money added during a trade
  assert.equal(f({ notional: 4500, changedAt: AT - 1000 }), 0);   // part of the position closed
  assert.equal(f({ notional: 4500, next: 99.5 }), 0);
  const hour = Date.UTC(2026, 11, 31, 2, 0, 5);
  assert.equal(f({ notional: 4500, next: 95, at: hour }), 0);  // funding
  assert.equal(f({ notional: 4500, at: hour }), 61);
  assert.equal(f({ notional: 4500, next: 95, away: true }), 0);
});

test('splitIdle cuts at every pause over 30 min, never during a trade', async () => {
  const { splitIdle } = await import('../extension/journal-core.js');
  const M = 60000;
  const t = (a, b, before, pnl, market = true) => ({ openedAt: a * M, closedAt: b * M, before, pnl, market });
  const trades = [t(900, 905, 214, -4), t(0, 10, 20, 1), t(15, 100, 21, -7), t(500, 501, 14, 0, false)];
  const s = { start: 0, end: 910 * M, startCap: 20, endCap: 210, auto: true };
  assert.deepEqual(splitIdle(s, trades), [
    { start: 0, end: 100 * M, startCap: 20, endCap: 14, auto: true, idleCut: true },
    { start: 900 * M, end: 910 * M, startCap: 214, endCap: 210, auto: true },
  ]);
  const { end, endCap, ...running } = s;
  const parts = splitIdle(running, [...trades.slice(1), { openedAt: 900 * M, closedAt: Infinity, before: 214 }]);
  assert.deepEqual(parts[1], { start: 900 * M, startCap: 214, auto: true });
  const calm = [t(0, 10, 20, 1), t(39, 500, 21, 1), t(520, 530, 22, 1)];
  assert.deepEqual(splitIdle(s, calm), [s]);
  assert.deepEqual(splitIdle(s, [t(0, 10, 20, null), t(900, 905, 214, -4)]), [s]); // result not known yet
});

test('same flow seen by two tabs is kept once', () => {
  const f = addFlow(addFlow([], { at: 1000, amount: 5 }), { at: 4000, amount: 5 });
  assert.equal(f.length, 1);
});

test('session result ignores deposits and withdrawals', () => {
  // start 10 $, +1.5 trading, deposit 20, withdraw 8, -0.5 trading => end 23
  const flows = [{ at: 2000, amount: 20 }, { at: 3000, amount: -8 }, { at: 99999, amount: 50 } /* after the session */];
  const trades = [{ closedAt: 1500, pnl: 1.5 }, { closedAt: 4000, pnl: -0.5 }, { closedAt: 4500, pnl: null }];
  const s = sessionSummary({ start: 1000, end: 5000, startCap: 10, endCap: 23 }, flows, trades);
  near(s.deposits, 20); near(s.withdrawals, 8); near(s.result, 1);
  near(s.pct, (1 / 30) * 100);
  assert.equal(s.trades, 3); assert.equal(s.wins, 1); assert.equal(s.losses, 1); near(s.winRate, 50);
  near(s.best, 1.5); near(s.worst, -0.5);
  assert.equal(s.running, false);
});

test('running session uses the current capital', () => {
  const s = sessionSummary({ start: 0, startCap: 10 }, [], [], { now: 60000, capNow: 10.4 });
  assert.equal(s.running, true); near(s.result, 0.4);
});

test('day and month totals', () => {
  const d1 = new Date(2026, 11, 11, 10).getTime(), d2 = new Date(2026, 11, 11, 22).getTime(), d3 = new Date(2026, 0, 3, 9).getTime();
  const days = dailyTotals([{ closedAt: d1, pnl: 1 }, { closedAt: d2, pnl: -0.25 }, { closedAt: d3, pnl: 2 }, { closedAt: d3, pnl: null }]);
  near(days['2026-12-11'].pnl, 0.75); assert.equal(days['2026-12-11'].trades, 2);
  assert.equal(dayKey(d3), '2026-01-03');
  const m = monthTotals(days, 2026);
  near(m[11].pnl, 0.75); near(m[0].pnl, 2); assert.equal(m[0].days, 1); assert.equal(m[5].trades, 0);
});

test('Excel sheets: calendar grid, sessions with total, trades', async () => {
  const { workbookSheets } = await import('../extension/journal-core.js');
  const t1 = new Date(2026, 11, 11, 10).getTime();
  const sheets = workbookSheets({
    sessions: [{ start: t1 - 60000, end: t1 + 60000, startCap: 10, endCap: 11.5 }],
    flows: [{ at: t1 + 1000, amount: 1 }],
    trades: [{ symbol: 'ETH', side: 'long', size: 0.3, entry: 1500, margin: 9, leverage: 50, openedAt: t1 - 5000, closedAt: t1, pnl: 0.5 }],
  }, 2026);
  assert.deepEqual(sheets.map((s) => s.name), ['Calendrier 2026', 'Sessions', 'Jours 2026', 'Trades', 'Dépôts et retraits']);
  const dec = sheets[0].rows[12]; // header + 11 months before
  assert.equal(dec[0].v, 'Décembre');
  assert.equal(dec[11].v, 0.5);       // day 11
  assert.equal(sheets[0].rows[2][30], null); // 30 February does not exist
  near(sheets[1].rows[1][8].v, 0.5);  // 11.5 - 10 - 1 deposit
});

test('a session left running all night ends at its last trade, result unchanged', async () => {
  const { trimIdle, lastEventAt, sessionSummary, IDLE_MS } = await import('../extension/journal-core.js');
  const H = 3600e3, t0 = Date.UTC(2026, 11, 11, 20);
  const trades = [{ closedAt: t0 + 0.5 * H, pnl: 2 }, { closedAt: t0 + 1 * H, pnl: -1 }];
  const night = { start: t0, end: t0 + 10 * H, startCap: 100, endCap: 101 };
  const cut = trimIdle(night, [], trades);
  assert.equal(cut.end, t0 + 1 * H);
  assert.equal(cut.idleCut, true);
  assert.equal(sessionSummary(cut, [], trades).result, sessionSummary(night, [], trades).result);
  // a deposit after the last trade keeps the session open until then
  assert.equal(lastEventAt(night, [{ at: t0 + 2 * H, amount: 50 }], trades), t0 + 2 * H);
  // short pause: untouched; running session: untouched
  const ok = { ...night, end: t0 + 1 * H + IDLE_MS - 1 };
  assert.equal(trimIdle(ok, [], trades), ok);
  const running = { start: t0, startCap: 100 };
  assert.equal(trimIdle(running, [], trades), running);
});

test('total trading time adds up every session, the running one until now', async () => {
  const { tradingTime } = await import('../extension/journal-core.js');
  const H = 3600e3;
  assert.equal(tradingTime([{ start: 0, end: 2 * H }, { start: 5 * H, end: 5.5 * H }, { start: 10 * H }], 11 * H), 3.5 * H);
  assert.equal(tradingTime([]), 0);
});

test('limit / stop fills do not count in a session', async () => {
  const { lastEventAt, sessionSummary } = await import('../extension/journal-core.js');
  const H = 3600e3;
  const trades = [{ closedAt: 1 * H, pnl: 1 }, { closedAt: 5 * H, pnl: 3, market: false }, { closedAt: 2 * H, pnl: -1, market: true }];
  const s = { start: 0, startCap: 100 };
  assert.equal(lastEventAt(s, [], trades), 2 * H);
  assert.equal(sessionSummary({ ...s, end: 6 * H, endCap: 103 }, [], trades).trades, 2);
});

test('timeInTrade adds trade durations, overlaps counted once; monthTradeTime splits by closing month', async () => {
  const { timeInTrade, monthTradeTime } = await import('../extension/journal-core.js');
  const M = 60000;
  const t0 = new Date(2026, 2, 10, 12).getTime(); // March
  const trades = [
    { openedAt: t0, closedAt: t0 + 10 * M },
    { openedAt: t0 + 5 * M, closedAt: t0 + 20 * M }, // overlaps the first: +10 min only
    { openedAt: t0 + 30 * M, closedAt: t0 + 35 * M },
    { openedAt: t0 + 40 * M, closedAt: t0 + 45 * M - 1 * M }, // inside nothing: +4
  ];
  assert.equal(timeInTrade(trades), (20 + 5 + 4) * M);
  assert.equal(timeInTrade([]), 0);
  const apr = new Date(2026, 3, 2, 9).getTime();
  const m = monthTradeTime([...trades, { openedAt: apr, closedAt: apr + 7 * M }], 2026);
  assert.equal(m[2], 29 * M); assert.equal(m[3], 7 * M); assert.equal(m[0], 0);
});

test('stoppedAt: 30 min without connection stops a session, even with a trade open', () => {
  const M = 60000, WEEK = 7 * 24 * 60 * M, session = { start: 1000 };
  const open = { 0: { openedAt: 1000, market: true } };
  const at = (o) => stoppedAt({ session, trades: [], openTrades: open, seenAt: 20 * M, ...o });
  assert.equal(at({ now: WEEK }), 20 * M);                                  // PC off for a week in a trade
  assert.equal(at({ now: 45 * M }), null);                                  // 25 min cut: goes on
  assert.equal(at({ now: 5 * 60 * M, seenAt: 5 * 60 * M - 2000 }), null);   // long trade, connected
  assert.equal(at({ now: WEEK, seenAt: 0 }), null);                         // never connected: unknown
  const trades = [{ openedAt: 1000, closedAt: 10 * M }];
  assert.equal(at({ now: WEEK, openTrades: {}, trades }), 10 * M);          // flat: last trade
  assert.equal(at({ now: WEEK, openTrades: { 0: { openedAt: 1000, market: false } }, trades }), 10 * M);
  const s = { start: 1000, end: 50 * M, away: true };
  assert.equal(trimIdle(s, [], trades), s);                                 // keeps the time spent in the open trade
});

test('day % is PnL over the capital before the day\'s first trade; months add wins / losses', () => {
  const t = (h, pnl, before) => ({ openedAt: new Date(2026, 4, 3, h).getTime(), closedAt: new Date(2026, 4, 3, h, 30).getTime(), pnl, before });
  const days = dailyTotals([t(15, -2, 104), t(9, 4, 100), t(12, 2, 104)]);
  const d = days['2026-05-03'];
  assert.equal(d.startCap, 100); assert.equal(d.pnl, 4); assert.equal(d.pct, 4);
  const m = monthTotals(days, 2026)[4];
  assert.equal(m.wins, 2); assert.equal(m.losses, 1);
});
