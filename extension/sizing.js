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

export function computeOrder({ side, bid, ask, balance, leverage, slMode, slValue, sizeDecimals, priceDecimals, minBase, sizePct = 100, stakeUsd = null }) {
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

  return {
    ok: true,
    baseAmount,
    price: near(ref, priceDecimals),
    slTrigger: near(sl, priceDecimals),
    // worst acceptable prices: loose side of the book
    entryLimit: long ? up(ref * 1.01, priceDecimals) : down(ref * 0.99, priceDecimals),
    slPrice: long ? down(sl * 0.99, priceDecimals) : up(sl * 1.01, priceDecimals),
  };
}

// Fast SL (done by the extension, on top of Lighter's SL which waits for the mark price):
// the book has reached the SL level. Long: best bid at or under it. Short: best ask at or over it.
export function fastSlHit(watch, sign, tick) {
  if (!watch || !tick || !(watch.trigger > 0)) return false;
  if ((watch.side === 'long') !== (sign > 0)) return false; // not the position we set it for
  return watch.side === 'long' ? tick.bid > 0 && tick.bid <= watch.trigger : tick.ask > 0 && tick.ask >= watch.trigger;
}

// Open orders as Lighter lists them, kept up to date from its messages: { orderId: order }. A message can hold the whole
// list or only what changed (its docs do not say): both work, as an ended order comes with its status or an empty list.
export function mergeOrders(known, byMarket, { now, snapshot = false }) {
  const out = snapshot ? {} : { ...known };
  for (const [market, list] of Object.entries(byMarket || {})) {
    if (!list?.length) for (const k in out) if (String(out[k].market) === market) delete out[k];
    for (const o of list || []) {
      const k = o.order_id ?? o.order_index;
      if (/^(filled|canceled)/.test(o.status)) delete out[k];
      else out[k] = { market, index: Number(o.order_index), type: o.type, isAsk: !!o.is_ask, trigger: Number(o.trigger_price), seen: known[k]?.seen ?? now };
    }
  }
  return out;
}

// The fast SL follows the stop loss really set on Lighter: moved there, it moves; cancelled there, it stops (trigger null).
// Until Lighter has listed it, the level sent with the entry is used. Several (multi): the nearest one, else the newest.
export function followSl(watch, orders, market) {
  const sls = Object.values(orders).filter((o) => String(o.market) === String(market) && /^stop-loss/.test(o.type)
    && o.isAsk === (watch.side === 'long') && o.trigger > 0 && o.seen >= watch.since).sort((a, b) => b.index - a.index);
  if (!sls.length) return watch.listed ? { ...watch, trigger: null } : watch;
  const t = sls.map((o) => o.trigger);
  return { ...watch, listed: true, trigger: !watch.multi ? t[0] : watch.side === 'long' ? Math.max(...t) : Math.min(...t) };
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
