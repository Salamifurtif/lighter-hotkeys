// Pure order math. Returns integers scaled to the market decimals, as the signer expects.
const EPS = 1e-9;
const scale = (x, d) => x * 10 ** d;
const down = (x, d) => Math.floor(scale(x, d) + EPS);
const up = (x, d) => Math.ceil(scale(x, d) - EPS);
const near = (x, d) => Math.round(scale(x, d));

export const SIZE_BUFFER = 0.98; // 2 % kept free for fees and spread

// Live PnL at the price you could close at now (bid for a long, ask for a short).
// % is on the margin (size × entry / leverage), like a ROE.
export function positionPnl({ sign, size, entry, bid, ask, leverage }) {
  if (!(size > 0) || !(entry > 0)) return null;
  const exit = sign > 0 ? bid : ask;
  if (!(exit > 0)) return null;
  const usd = sign * size * (exit - entry);
  const margin = (size * entry) / (leverage > 0 ? leverage : 1);
  return { usd, pct: (usd / margin) * 100 };
}

// sizePct: share of the available capital put in each trade (1-100).
// SL in capitalPct mode = % of the whole capital lost if hit, whatever the share put in.
export const slGap = ({ ref, leverage, slMode, slValue, sizePct = 100 }) =>
  slMode === 'capitalPct' ? (ref * slValue) / 100 / leverage / (sizePct / 100) : slValue;
// TP in usd mode = $ won if hit (size = position size), not a price distance like the SL.
export const tpGap = ({ size, tpMode, tpValue, ...o }) =>
  tpMode === 'usd' ? tpValue / size : slGap({ ...o, slMode: tpMode, slValue: tpValue });

export function computeOrder({ side, bid, ask, balance, leverage, slMode, slValue, sizeDecimals, priceDecimals, minBase, sizePct = 100, stakeUsd = null, tpMode = 'capitalPct', tpValue = null }) {
  const long = side === 'long';
  const ref = long ? ask : bid;
  if (!(ref > 0)) return { ok: false, reason: 'pas de prix' };
  if (!(leverage > 0)) return { ok: false, reason: 'levier invalide' };
  if (!(balance > 0)) return { ok: false, reason: 'capital disponible nul' };
  if (!(slValue > 0)) return { ok: false, reason: 'SL invalide' };
  if (!(sizePct > 0 && sizePct <= 100)) return { ok: false, reason: '% misé invalide' };

  if (stakeUsd !== null) { // fixed stake in $ (the margin): sent as is, or refused if the account cannot pay it
    if (!(stakeUsd > 0)) return { ok: false, reason: 'mise invalide' };
    if (stakeUsd > balance) return { ok: false, reason: `mise de ${stakeUsd} $ au-dessus du disponible (${balance.toFixed(2)} $)` };
    sizePct = (stakeUsd / balance) * 100;
  }
  const margin = stakeUsd !== null ? Math.min(stakeUsd, balance * SIZE_BUFFER) : balance * (sizePct / 100) * SIZE_BUFFER;
  const size = (margin * leverage) / ref;
  const baseAmount = down(size, sizeDecimals);
  if (baseAmount <= 0 || size < minBase) return { ok: false, reason: 'taille sous le minimum du marché' };

  const gap = slGap({ ref, leverage, slMode, slValue, sizePct });
  const sl = long ? ref - gap : ref + gap;
  if (!(sl > 0)) return { ok: false, reason: 'SL au-delà de zéro' };
  let tp = null; // optional take profit
  if (tpValue !== null) {
    if (!(tpValue > 0)) return { ok: false, reason: 'TP invalide' };
    const gap = tpGap({ ref, leverage, tpMode, tpValue, sizePct, size: baseAmount / 10 ** sizeDecimals });
    tp = long ? ref + gap : ref - gap;
    if (!(tp > 0)) return { ok: false, reason: 'TP au-delà de zéro' };
  }

  return {
    ok: true,
    baseAmount,
    price: near(ref, priceDecimals),
    slTrigger: near(sl, priceDecimals),
    // worst acceptable prices: loose side of the book
    entryLimit: long ? up(ref * 1.01, priceDecimals) : down(ref * 0.99, priceDecimals),
    slPrice: long ? down(sl * 0.99, priceDecimals) : up(sl * 1.01, priceDecimals),
    ...(tp !== null && {
      tpTrigger: long ? up(tp, priceDecimals) : down(tp, priceDecimals), // never under the gain asked,
      tpPrice: long ? down(tp * 0.99, priceDecimals) : up(tp * 1.01, priceDecimals),
    }),
  };
}

// Fast SL (done by the extension, on top of Lighter's SL which waits for the mark price):
// the book has reached the SL level. Long: best bid at or under it. Short: best ask at or over it.
export function fastSlHit(watch, sign, tick) {
  if (!watch || !tick || !(watch.trigger > 0)) return false;
  if ((watch.side === 'long') !== (sign > 0)) return false; // not the position we set it for
  return watch.side === 'long' ? tick.bid > 0 && tick.bid <= watch.trigger : tick.ask > 0 && tick.ask >= watch.trigger;
}
// Same for the take profit: you could close at the TP or better.
export function fastTpHit(watch, sign, tick) {
  if (!watch || !tick || !(watch.tp > 0)) return false;
  if ((watch.side === 'long') !== (sign > 0)) return false;
  return watch.side === 'long' ? tick.bid >= watch.tp : tick.ask > 0 && tick.ask <= watch.tp;
}
// Levels to watch once a new stake is added to an open trade: everything closes at the nearest SL / TP.
export function nearestWatch(old, next) {
  if (!old || old.side !== next.side) return next;
  const [slOf, tpOf] = next.side === 'long' ? [Math.max, Math.min] : [Math.min, Math.max];
  const tps = [old.tp, next.tp].filter((x) => x > 0);
  return { side: next.side, trigger: slOf(old.trigger, next.trigger), tp: tps.length ? tpOf(...tps) : null };
}

// Can a L / S / R be sent? Returns the reason to refuse, or null.
// positions: { marketId: { position, sign, symbol } }. sent = { id, side, at }: last opening order; until its
// position shows up (or 5 s), another press would act on an outdated picture and open twice.
export const PENDING_MS = 5000;
export const isPending = (sent, positions, now) => {
  if (!sent || now - sent.at >= PENDING_MS) return false;
  const p = positions[sent.id];
  return !(p && Number(p.position) && (p.sign > 0) === (sent.side === 'long'));
};
export function openRefusal({ side, marketId, positions, sent, multi, now }) {
  const pending = isPending(sent, positions, now);
  if (side === 'reverse') return pending ? 'Ordre déjà envoyé : un seul trade part.' : null;
  if (!multi) {
    if (pending) return 'Ordre déjà envoyé : un seul trade part.';
    const other = Object.entries(positions).find(([, p]) => Number(p.position));
    if (!other) return null;
    return Number(other[0]) === marketId ? 'Position déjà ouverte : ferme-la d\'abord.' : `Trade déjà actif sur ${other[1].symbol || 'un autre marché'} : active « multi » pour en ouvrir un autre.`;
  }
  const p = positions[marketId];
  const cur = p && Number(p.position) ? (p.sign > 0 ? 'long' : 'short') : null;
  const opposite = (cur && cur !== side) || (pending && sent.id === marketId && sent.side !== side);
  return opposite ? 'Position ouverte dans l\'autre sens : ferme-la ou utilise reverse.' : null;
}
