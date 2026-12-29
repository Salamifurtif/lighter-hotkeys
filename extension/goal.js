// Daily goal. Reaching it does not sell: it starts a trailing stop, so a good trade can run further.
// Everything is in $ of the day: closed trades today + the open trade at the price it could close at now.
// Lighter has no trailing stop order, so the overlay follows the price itself.

// done = PnL of the trades closed today, startCap = capital before the day's first trade.
// trades: newest first. open: trades still running.
export function dayState({ trades, open, cap, now }) {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  let done = 0, first = null;
  const seen = (t) => { if (Number.isFinite(t.before) && (!first || t.openedAt < first.openedAt)) first = t; };
  for (const t of trades) {
    if (t.closedAt < midnight) break;
    if (Number.isFinite(t.pnl)) { done += t.pnl; seen(t); }
  }
  open.forEach(seen);
  return { done, startCap: first ? first.before : cap };
}

// target and exit (= goal + margin, the lowest exit aimed at) in $. The margin absorbs the slippage of the market close.
export function goalLevels({ unit, value, delta, margin }, startCap) {
  const k = unit === 'pct' ? startCap / 100 : 1;
  if (!(k > 0) || !(value > 0) || !(delta > 0 && delta < 100) || !(margin >= 0)) return null;
  return { target: value * k, exit: (value + margin) * k, delta: delta / 100 };
}

// The delta is in % of the price, so in $ it depends on the open trade.
// floor(total) = where the trailing stop sits when the day peaked at `total`.
// start = the day total whose floor is exactly `exit`: a price turning back right away still leaves goal + margin.
export function goalTrade({ exit, delta }, { sign, size, entry, done }) {
  const priceAt = (total) => entry + (sign * (total - done)) / size;
  const totalAt = (price) => done + sign * size * (price - entry);
  const back = 1 - sign * delta;
  return { priceAt, start: totalAt(priceAt(exit) / back), floor: (total) => totalAt(priceAt(total) * back) };
}

// state = { key, peak } once the trailing stop runs, null before. key identifies the trade.
export function goalStep({ target, start, floor }, { done, pnl, key, state }) {
  if (done >= target) return { state: null, close: false }; // already done today: later trades are left alone
  const total = done + pnl;
  const armed = state?.key === key && state.peak >= start; // a goal raised meanwhile stops it
  if (!armed && total < start) return { state: null, close: false };
  const next = armed && state.peak >= total ? state : { key, peak: total };
  return { state: next, close: total <= floor(next.peak) };
}
