import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayState, goalLevels, goalTrade, goalStep } from '../extension/goal.js';

const goal = { unit: 'pct', value: 50, delta: 0.1, margin: 0.5 };
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);
const trade = (g = goal, { sign = 1, done = 0 } = {}) => {
  const lv = goalLevels(g, 100);
  return { ...lv, ...goalTrade(lv, { sign, size: 5, entry: 1000, done }) }; // 5 $ per $ of price
};

test('goal and margin in % of the day\'s capital or in $; bad values refused', () => {
  assert.deepEqual(goalLevels(goal, 200), { target: 100, exit: 101, delta: 0.001 });
  assert.deepEqual(goalLevels({ ...goal, unit: 'usd' }, 200), { target: 50, exit: 50.5, delta: 0.001 });
  assert.equal(goalLevels(goal, NaN), null);
  assert.equal(goalLevels({ ...goal, delta: 0 }, 200), null);
});

test('delta in % of the price: the stop is delta away from the best price, and first sits at goal + margin', () => {
  for (const sign of [1, -1]) {
    const t = trade(goal, { sign });
    near(t.floor(t.start), 50.5);
    near(t.priceAt(t.floor(80)), t.priceAt(80) * (1 - sign * 0.001));
  }
});

test('an immediate turn-back still exits above the goal; a run is followed', () => {
  const run = (pnls, opt) => {
    const t = trade(goal, opt);
    let state = null;
    for (const pnl of pnls) { const r = goalStep(t, { done: opt?.done ?? 0, pnl, key: 'a', state }); state = r.state; if (r.close) return (opt?.done ?? 0) + pnl; }
    return null;
  };
  assert.equal(run([10, 50, 55, 40, 20]), null);       // never reached (starts at ~55.56): the normal SL is in charge
  assert.equal(run([55.6, 52, 50.52]), 50.52);         // touched, turned back: goal kept
  assert.equal(run([55.6, 80, 76, 74.9]), 74.9);       // followed up to 80 (price 1016), out 1.016 $ lower
  assert.equal(run([55.6, 80, 75.1, 75], { sign: -1 }), 75); // short: 0.1 % of 984, floor 75.08
  assert.equal(run([25.6, 40, 34.9], { done: 30 }), 64.9); // 30 already made today counts
  assert.equal(run([10, 5, -20], { done: 50 }), null); // goal already reached: later trades left alone
});

test('another trade or a raised goal does not inherit the running stop', () => {
  const state = { key: 'a', peak: 80 };
  assert.deepEqual(goalStep(trade(), { done: 0, pnl: 10, key: 'b', state }), { state: null, close: false });
  assert.deepEqual(goalStep(trade({ ...goal, value: 90 }), { done: 0, pnl: 70, key: 'a', state }), { state: null, close: false });
});

test('dayState: today only, capital before the first trade', () => {
  const now = new Date(2026, 11, 29, 15).getTime(), h = 3600e3;
  const t = (hoursAgo, pnl, before) => ({ closedAt: now - hoursAgo * h, openedAt: now - hoursAgo * h - 1000, pnl, before });
  const trades = [t(1, 5, 110), t(2, 10, 100), t(20, 99, 1)];
  assert.deepEqual(dayState({ trades, open: [], cap: 115, now }), { done: 15, startCap: 100 });
  assert.deepEqual(dayState({ trades: [], open: [{ openedAt: now, before: 80 }], cap: 90, now }), { done: 0, startCap: 80 });
  assert.deepEqual(dayState({ trades: [], open: [], cap: 90, now }), { done: 0, startCap: 90 });
});
