const scale = 100_000_000;

// Paper Gate records one simulated fill per order. IDs preserve fill order even within a second.
export function summarizePaperPnl(history, contracts, recentIds) {
  const positions = new Map();
  const realized = new Map();
  const realizedTotals = new Map();
  const unmatched = new Set();
  for (const order of history) {
    const specs = contracts.get(order.contract);
    if (!specs) continue;
    const side = Math.sign(order.size);
    const units = Math.round(Math.abs(order.size) * scale);
    if (!units) continue;
    if (!positions.has(order.contract)) positions.set(order.contract, []);
    const lots = positions.get(order.contract);
    if (!order.reduce_only) {
      lots.push({id: order.id, side, price: order.px, fee: order.fee, units, remaining: units});
      continue;
    }

    let remaining = units;
    let entryNotional = 0;
    let grossPnl = 0;
    let entryFee = 0;
    const matches = [];
    while (remaining && lots.length && lots[0].side === -side) {
      const lot = lots[0];
      const used = Math.min(remaining, lot.remaining);
      const matchedContracts = used / scale;
      const fee = lot.fee * used / lot.units;
      entryNotional += lot.price * matchedContracts;
      grossPnl += (order.px - lot.price) * lot.side * matchedContracts * specs.multiplier;
      entryFee += fee;
      matches.push({orderId: lot.id, contracts: matchedContracts, price: lot.price, fee});
      remaining -= used;
      lot.remaining -= used;
      if (!lot.remaining) lots.shift();
    }
    if (remaining) {
      unmatched.add(order.contract);
      continue;
    }
    const netPnl = grossPnl - entryFee - order.fee;
    realizedTotals.set(order.contract, (realizedTotals.get(order.contract) ?? 0) + netPnl);
    if (recentIds.has(order.id)) {
      realized.set(order.id, {
        matches,
        entryPrice: entryNotional / (units / scale),
        exitPrice: order.px,
        grossPnl,
        entryFee,
        exitFee: order.fee,
        netPnl,
      });
    }
  }
  const byContract = new Map();
  for (const [contract, {mark, multiplier}] of contracts) {
    const lots = positions.get(contract) ?? [];
    const realizedNet = unmatched.has(contract) ? null : realizedTotals.get(contract) ?? 0;
    const unrealized = unmatched.has(contract) || (lots.length && !(mark > 0 && Number.isFinite(mark))) ? null :
      lots.reduce((total, lot) => total + (mark - lot.price) * lot.side * lot.remaining / scale * multiplier, 0);
    byContract.set(contract, {
      realizedNet,
      unrealized,
      total: realizedNet === null || unrealized === null ? null : realizedNet + unrealized,
    });
  }
  return {realized, byContract};
}
