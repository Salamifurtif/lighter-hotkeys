import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayState, goalLevels, goalStep } from '../extension/goal.js';

const goal = { unit: 'pct', value: 50, trail: 5, margin: 0.5 };

test('starts at goal + delta + margin, in % of the day\'s capital or in $', () => {
  assert.deepEqual(goalLevels(goal, 200), { target: 100, trail: 10, start: 111 });
  assert.deepEqual(goalLevels({ ...goal, unit: 'usd' }, 200), { target: 50, trail: 5, start: 55.5 });
  assert.equal(goalLevels(goal, NaN), null);
  assert.equal(goalLevels({ ...goal, trail: 0 }, 200), null);
});

test('an immediate turn-back still exits above the goal; a run is followed', () => {
  const lv = goalLevels(goal, 100);
  const run = (pnls, done = 0) => {
    let state = null;
    for (const pnl of pnls) { const r = goalStep(lv, { done, pnl, key: 'a', state }); state = r.state; if (r.close) return done + pnl; }
    return null;
  };
  assert.equal(run([10, 50, 55.4, 40, 20]), null);     // never reached: the normal SL is in charge
  assert.equal(run([55.5, 52, 50.5]), 50.5);           // touched, turned back: goal kept
  assert.equal(run([55.5, 80, 76, 75]), 75);           // followed up to 80, out at 75
  assert.equal(run([25.5, 40, 35], 30), 65);           // 30 already made today counts
  assert.equal(run([10, 5, -20], 50), null);           // goal already reached: later trades left alone
});

test('another trade or a raised goal does not inherit the running stop', () => {
  const state = { key: 'a', peak: 80 };
  assert.deepEqual(goalStep(goalLevels(goal, 100), { done: 0, pnl: 10, key: 'b', state }), { state: null, close: false });
  assert.deepEqual(goalStep(goalLevels({ ...goal, value: 90 }, 100), { done: 0, pnl: 70, key: 'a', state }), { state: null, close: false });
});

test('dayState: today only, capital before the first trade', () => {
  const now = new Date(2026, 11, 29, 15).getTime(), h = 3600e3;
  const t = (hoursAgo, pnl, before) => ({ closedAt: now - hoursAgo * h, openedAt: now - hoursAgo * h - 1000, pnl, before });
  const trades = [t(1, 5, 110), t(2, 10, 100), t(20, 99, 1)];
  assert.deepEqual(dayState({ trades, open: [], cap: 115, now }), { done: 15, startCap: 100 });
  assert.deepEqual(dayState({ trades: [], open: [{ openedAt: now, before: 80 }], cap: 90, now }), { done: 0, startCap: 80 });
  assert.deepEqual(dayState({ trades: [], open: [], cap: 90, now }), { done: 0, startCap: 90 });
});
