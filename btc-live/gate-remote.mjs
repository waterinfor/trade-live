// Load the same Gate class without instantiating the full CCXT exchange registry.
const {default:gate}=await import(new URL('src/gate.js',import.meta.resolve('ccxt')));
import { validLots } from "./contracts.mjs";

export const gateOrigins = {
  testnet: "https://api-testnet.gateapi.io",
  live: "https://api.gateio.ws",
};

export class RemoteGate extends gate {
  constructor(mode, { apiKey, secret }) {
    const origin = gateOrigins[mode];
    if (!Object.hasOwn(gateOrigins, mode) || !apiKey || !secret)
      throw Error("Gate execution requires a network and that network's API credentials");
    super({
      apiKey,
      secret,
      enableRateLimit: true,
      timeout: 10000,
      options: {
        defaultType: "swap",
        defaultSettle: "usdt",
        fetchMarkets: { types: ["swap"] },
        swap: { fetchMarkets: { settlementCurrencies: ["usdt"] } },
        unifiedAccount: false,
        maxRetriesOnFailure: 0,
      },
    });
    this.setSandboxMode(mode === "testnet");
    this.has.fetchCurrencies = false;
    this.fetchImplementation = (url, options) => {
      const endpoint = new URL(url);
      if (endpoint.origin !== origin || !endpoint.pathname.startsWith("/api/v4/futures/usdt/"))
        throw Error("Unexpected Gate USDT perpetual execution endpoint");
      return fetch(url, { ...options, redirect: "error" });
    };
  }

  async accountId() {
    const account = await this.privateFuturesGetSettleAccounts({ settle: "usdt" });
    if (account.currency !== "USDT" || account.in_dual_mode !== false ||
        (account.position_mode && account.position_mode !== "single"))
      throw Error("Use a USDT perpetual account in one-way position mode");
    if (!/^[1-9]\d*$/.test(String(account.user))) throw Error("Missing Gate futures account ID");
    return String(account.user);
  }

  async fetchPosition(symbol) {
    let position;
    try {
      position = await super.fetchPosition(symbol);
    } catch (error) {
      if (!/POSITION_(EMPTY|NOT_FOUND)/.test(error.message)) throw error;
      const market = this.market(symbol);
      await this.accountId();
      const rows = await this.privateFuturesGetSettlePositions({ settle: "usdt", holding: true });
      if (!Array.isArray(rows)) throw Error("Invalid Gate positions response");
      const matches = rows.filter(row => row.contract === market.id);
      if (matches.length > 1) throw Error("Gate returned multiple positions for the same contract");
      if (!matches.length) return { symbol, contracts: 0 };
      position = this.parsePosition(matches[0], market);
    }
    if (position.symbol !== symbol || position.info?.mode !== "single")
      throw Error("Unexpected Gate position symbol or position mode");
    return position;
  }

  verifyOrderSize(symbol, amount) {
    const market = this.market(symbol);
    if (!market.active || !market.linear || market.settle !== "USDT" ||
        !validLots(amount, market.precision.amount) ||
        !(amount >= market.limits.amount.min) ||
        (market.limits.amount.max != null && amount > market.limits.amount.max))
      throw Error("Order size is outside Gate contract limits");
  }

  async fetchOrderFills(order, symbol) {
    const market = this.market(symbol);
    // Gate's /my_trades filters by "order". CCXT fetchMyTrades uses
    // /my_trades_timerange for swaps, which does not document that filter.
    const filled = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await this.privateFuturesGetSettleMyTrades({
        settle: "usdt", contract: market.id, order: order.id, limit: 1000, offset,
      });
      if (!Array.isArray(page)) throw Error("Invalid Gate order fills response");
      const parsed = this.parseTrades(page, market);
      if (parsed.some(fill => fill.order !== order.id))
        throw Error("Gate returned fills for a different order");
      filled.push(...parsed);
      if (page.length < 1000) return filled;
      if (offset >= 9000) throw Error("Gate order fill history exceeds reconciliation limit");
    }
  }

  async verifyNoOpenOrders(symbol) {
    if ((await this.fetchOpenOrders(symbol)).length)
      throw Error("Gate has an unexplained open order; order withheld");
  }
}

export function connectGate(mode) {
  const prefix = mode === "testnet" ? "GATE_TESTNET" : "GATE_LIVE";
  if (!process.env[prefix + "_API_KEY"] || !process.env[prefix + "_API_SECRET"])
    throw Error("Set " + prefix + "_API_KEY and " + prefix + "_API_SECRET");
  return new RemoteGate(mode, {
    apiKey: process.env[prefix + "_API_KEY"],
    secret: process.env[prefix + "_API_SECRET"],
  });
}
