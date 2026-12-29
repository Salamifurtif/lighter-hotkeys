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

// The trailing stop starts at goal + delta + margin: even if the price turns back right away,
// it exits at goal + margin, and the margin absorbs the slippage of the market close.
export function goalLevels({ unit, value, trail, margin }, startCap) {
  const k = unit === 'pct' ? startCap / 100 : 1;
  if (!(k > 0) || !(value > 0) || !(trail > 0) || !(margin >= 0)) return null;
  return { target: value * k, trail: trail * k, start: (value + trail + margin) * k };
}

// state = { key, peak } once the trailing stop runs, null before. key identifies the trade.
export function goalStep(levels, { done, pnl, key, state }) {
  if (done >= levels.target) return { state: null, close: false }; // already done today: later trades are left alone
  const total = done + pnl;
  const armed = state?.key === key && state.peak >= levels.start; // a goal raised meanwhile stops it
  if (!armed && total < levels.start) return { state: null, close: false };
  const next = armed && state.peak >= total ? state : { key, peak: total };
  return { state: next, close: total <= next.peak - levels.trail };
}
