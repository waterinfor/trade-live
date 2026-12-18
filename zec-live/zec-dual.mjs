import { RemoteGate } from "./gate-remote.mjs";

export const symbol = "ZEC/USDT:USDT";
export const orderContracts = 20;
const contract = "ZEC_USDT";

export function positionFromLegs(rows) {
  if (!Array.isArray(rows) || rows.length !== 2) throw Error("Expected both ZEC position legs");
  const legs = new Map();
  for (const row of rows) {
    const size = Number(row.size);
    if (row.contract !== contract || !["dual_long", "dual_short"].includes(row.mode) ||
        legs.has(row.mode) || row.size == null || String(row.size).trim() === "" ||
        (!Number.isSafeInteger(size) || Math.abs(size) > orderContracts) || (row.mode === "dual_long" ? size < 0 : size > 0))
      throw Error("Unexpected ZEC dual position or size");
    legs.set(row.mode, size);
  }
  if (legs.get("dual_long") && legs.get("dual_short")) throw Error("Both ZEC legs are open");
  const qty = legs.get("dual_long") + legs.get("dual_short");
  return { symbol, contracts: Math.abs(qty), side: qty < 0 ? "short" : "long" };
}

export class ZecDualGate extends RemoteGate {
  async accountId() {
    const a = await this.privateFuturesGetSettleAccounts({settle:"usdt"});
    if (a.currency !== "USDT" || !a.in_dual_mode || a.position_mode !== "dual" ||
        !/^[1-9]\d*$/.test(String(a.user))) throw Error("Expected a USDT dual-mode account");
    return String(a.user);
  }
  async fetchPosition(s) {
    if (s !== symbol) throw Error("Unexpected contract");
    try {
      return positionFromLegs(await this.privateFuturesGetSettleDualCompPositionsContract({settle:"usdt",contract}));
    } catch (error) {
      if (!/POSITION_(NOT_FOUND|EMPTY)/.test(error.message)) throw error;
      const held = await this.privateFuturesGetSettlePositions({settle:"usdt",holding:true});
      if (!Array.isArray(held) || held.some(row => row.contract === contract))
        throw Error("Cannot confirm ZEC dual position");
      return {symbol,contracts:0,side:"long"};
    }
  }
  verifyOrderSize(s, amount) {
    const m = this.market(s);
    // Only a reduce-only exit can use the old five-contract size.
    const legacy = Math.abs(this.ledgerPosition?.()) === 5 && amount === 5;
    if (s !== symbol || (amount !== orderContracts && !legacy) || m.contractSize !== 0.01 ||
        m.limits.amount.min !== 1 || m.info.in_delisting !== false)
      throw Error("ZEC contract must be active with a minimum of one 0.01 ZEC contract");
    super.verifyOrderSize(s,amount);
    this.checkFresh?.();
  }
  async createOrder(s,type,side,amount,price,params) {
    this.verifyOrderSize(s,amount);
    if (type !== "market" || price !== undefined || !["buy","sell"].includes(side) ||
        typeof params.reduceOnly !== "boolean" || !/^t-[0-9a-f]{24}$/.test(params.clientOrderId))
      throw Error("Invalid ZEC execution leg");
    if (this.ledgerPosition) {
      const before = this.ledgerPosition();
      const delta = side === "buy" ? amount : -amount;
      // A reduction must flatten. An opening leg must reach the exact target.
      if (params.reduceOnly ? before + delta !== 0 :
          before !== 0 || amount !== orderContracts)
        throw Error("Unexpected position after order");
    }
    const row = await this.privateFuturesPostSettleOrders({
      settle:"usdt",contract,size:side === "buy" ? amount : -amount,price:"0",tif:"ioc",
      reduce_only:params.reduceOnly,text:params.clientOrderId,
    });
    return this.parseOrder(row,this.market(s));
  }
}
