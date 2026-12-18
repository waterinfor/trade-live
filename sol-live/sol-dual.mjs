import { RemoteGate } from '../zec-live/gate-remote.mjs';

export const symbol = 'SOL/USDT:USDT';
export const strategy = 'sol1h-dual';
const contract = 'SOL_USDT';
const minimum = 0.1;
export const orderContracts = 5 * minimum;

export function positionFromLegs(rows) {
  if (!Array.isArray(rows) || rows.length !== 2) throw Error('Missing SOL position legs');
  const legs = new Map();
  for (const row of rows) {
    const size = Number(row.size);
    if (row.contract !== contract || !['dual_long','dual_short'].includes(row.mode) ||
        legs.has(row.mode) || !['number','string'].includes(typeof row.size) ||
        !String(row.size).trim() || !(Number.isSafeInteger(size*10) && Math.abs(size)<=orderContracts) ||
        (row.mode === 'dual_long' ? size < 0 : size > 0))
      throw Error('Unexpected SOL position');
    legs.set(row.mode,size);
  }
  if (legs.get('dual_long') && legs.get('dual_short')) throw Error('Both SOL legs open');
  const qty = legs.get('dual_long') + legs.get('dual_short');
  return {symbol,contracts:Math.abs(qty),side:qty < 0 ? 'short' : 'long'};
}

export class SolDualGate extends RemoteGate {
  constructor(keys) {
    super('live',keys);
    const send = this.fetchImplementation;
    // Check the final serialized request after CCXT rate limiting. Init and
    // diagnostics have no order guard and can only perform reads.
    this.fetchImplementation = (url,options) => {
      if (options.method !== 'GET') {
        if (options.method !== 'POST' || new URL(url).pathname !== '/api/v4/futures/usdt/orders')
          throw Error('Unsupported SOL operation');
        const body = JSON.parse(options.body);
        if (body.contract !== contract || ![String(orderContracts),String(-orderContracts)].includes(body.size) ||
            body.price !== '0' || body.tif !== 'ioc' || typeof body.reduce_only !== 'boolean' ||
            !/^t-[a-f0-9]{24}$/.test(body.text) || body.close || body.auto_size ||
            new Headers(options.headers).get('X-Gate-Size-Decimal') !== '1')
          throw Error('Invalid SOL wire order');
        this.checkFresh();
      }
      return send(url,options);
    };
  }
  async accountId() {
    const a = await this.privateFuturesGetSettleAccounts({settle:'usdt'});
    if (a.currency !== 'USDT' || a.in_dual_mode !== true || a.position_mode !== 'dual' ||
        !/^[1-9]\d*$/.test(String(a.user))) throw Error('Expected USDT dual account');
    return String(a.user);
  }
  async fetchPosition(s) {
    if (s !== symbol) throw Error('Unexpected contract');
    try {
      return positionFromLegs(await this.privateFuturesGetSettleDualCompPositionsContract({settle:'usdt',contract}));
    } catch (error) {
      if (!/POSITION_(EMPTY|NOT_FOUND)/.test(error.message)) throw error;
      const rows = await this.privateFuturesGetSettlePositions({settle:'usdt',holding:true});
      if (!Array.isArray(rows) || rows.some(r=>!r.contract || r.contract === contract))
        throw Error('Unable to verify SOL flat');
      return {symbol,contracts:0,side:'long'};
    }
  }
  async verifyNoOpenOrders(s) {
    if (s !== symbol) throw Error('Unexpected contract');
    const query = {settle:'usdt',contract,status:'open'};
    const orders = await Promise.all([
      this.privateFuturesGetSettleOrders({...query}),
      this.privateFuturesGetSettlePriceOrders({...query}),
    ]);
    if (orders.some(rows=>!Array.isArray(rows) || rows.length))
      throw Error('Unverified or outstanding SOL orders');
  }
  verifyOrderSize(s,amount) {
    const m = this.market(s);
    if (s !== symbol || m.id !== contract || !m.swap || m.contractSize !== 1 ||
        m.info.enable_decimal !== true || m.info.in_delisting !== false ||
        m.precision.amount !== minimum || m.limits.amount.min !== minimum ||
        amount !== orderContracts) throw Error('Unexpected SOL size or specification');
    super.verifyOrderSize(s,amount);
  }
  async createOrder(s,type,side,amount,price,params) {
    this.verifyOrderSize(s,amount);
    if (type !== 'market' || !['buy','sell'].includes(side) || price !== undefined ||
        typeof params.reduceOnly !== 'boolean' || !/^t-[a-f0-9]{24}$/.test(params.clientOrderId))
      throw Error('Invalid SOL order');
    this.checkFresh();
    const row = await this.privateFuturesPostSettleOrders({
      settle:'usdt',contract,size:this.getGateFuturesSignedAmount(s,side,amount),
      price:'0',tif:'ioc',text:params.clientOrderId,reduce_only:params.reduceOnly,
    });
    return this.parseOrder(row,this.market(s));
  }
}
