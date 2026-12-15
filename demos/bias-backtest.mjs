import { ema } from '../TickWire/dist/index.js';
import { dualMaTarget } from './futures-optimizer.mjs';

const contracts = {
  BTC: {tf:'15m', step:900000, fast:80, slow:100, warm:800, qty:0.0005, days:100,
    triggers:[1,1.5,2,2.5,3,3.5,4,4.5,5], retreats:[0.3,0.5,0.75,1,1.25,1.5,1.75,2]},
  ZEC: {tf:'1h', step:3600000, fast:25, slow:30, warm:300, qty:0.05, days:360,
    triggers:[2,3,4,5,6,7,8,9,10,11,12], retreats:[0.5,1,1.5,2,2.5,3,3.5,4,4.5,5]},
};
const cash = 100, fee = 0.0005, slip = 0.0003;

export function wilderATR(rows,period=14) {
  let sum=0, atr;
  return rows.map(({high,low},i) => {
    if (!i) return undefined;
    const prev=rows[i-1].close;
    const range=Math.max(high,prev)-Math.min(low,prev);
    if (i<=period) sum+=range;
    if (i<period) return undefined;
    atr=i===period ? sum/period : (atr*(period-1)+range)/period;
    return atr;
  });
}

function prepare(rows, cfg, atr) {
  const closes = rows.map(r => r.close);
  const bars = [];
  for (let i=cfg.warm; i<rows.length; i++) {
    // Match the rolling warm-up used at each strategy decision.
    const window = closes.slice(i-cfg.warm,i+1);
    const entry = ema(window,cfg.fast).at(-1);
    bars.push({...rows[i],atr:atr?.[i],trend:ema(window,cfg.slow).at(-1),
      upper:entry*1.0035,lower:entry*0.9965,bias:100*(closes[i]/entry-1)});
  }
  return bars;
}

// [start,stop) starts flat. A close signal can only trade on the following open.
export function simulate(bars,start,stop,qty,rule,observe) {
  let active, entryATR, trail;
  let side=0, pending=0, entry=0, peakBias=0, take=false;
  let realized=0, peak=cash, dd=0, trades=0, exits=0;
  const proceeds = px => {
    const exit = px*(1-side*slip);
    return qty*(side*(exit-entry)-fee*exit);
  };
  function mark(equity) {
    peak = Math.max(peak,equity);
    dd = Math.max(dd,100*(peak-equity)/peak);
  }
  function close(px) {
    realized += proceeds(px);
    trades++;
    side = peakBias = 0;
  }
  for (let i=start; i<stop; i++) {
    const b=bars[i], prev=bars[i-1];
    if (pending !== side) {
      if (side) close(b.open);
      if (take) exits++;
      if (pending) {
        // Only the preceding closed bar is available at the entry open.
        active = typeof rule === 'function' ? rule(i) : rule;
        entryATR = prev.atr;
        trail = -Infinity;
        side = pending;
        entry = b.open*(1+side*slip);
        realized -= qty*entry*fee;
      }
    }
    if (i === stop-1) {
      if (side) close(b.close);
      mark(cash+realized);
      observe?.(i,realized);
      break;
    }
    mark(cash+realized+side*qty*(b.close-entry));
    observe?.(i,realized+side*qty*(b.close-entry));
    pending = dualMaTarget(side,b.close,prev.close,b.trend,b.upper,b.lower,prev.upper,prev.lower,true);
    take = false;
    if (active && side && pending === side) {
      let hit;
      if (active.atr) {
        const gain=side*(b.close-entry);
        if (trail !== -Infinity || (entryATR>0 && gain>=active.trigger*entryATR)) {
          // Trail in signed price distance from entry, never loosen on volatility spikes.
          trail=Math.max(trail,gain-active.retreat*b.atr);
        }
        hit=gain<=trail;
      } else {
        const favorable = side*b.bias;
        peakBias = Math.max(peakBias,favorable);
        hit=peakBias>=active.trigger && peakBias-favorable>=active.retreat;
      }
      if (hit && proceeds(b.close) > qty*entry*fee) {
        pending = 0;
        take = true;
      }
    }
  }
  return {net:realized, pct:100*realized/cash, dd, trades, exits};
}

export function trainZec(rows) {
  const cfg=contracts.ZEC;
  if (rows.length!==1261 || rows.some((r,i)=>!(r.close>0 && r.open>0) || (i && r.time-rows[i-1].time!==cfg.step)))
    throw Error('Expected 40 days of closed ZEC bars plus warmup');
  const bars=prepare(rows,cfg);
  const grid=[];
  for (const trigger of cfg.triggers) for (const retreat of cfg.retreats) {
    if (retreat>=trigger) continue;
    const rule={trigger,retreat};
    grid.push({...rule,...simulate(bars,1,bars.length,cfg.qty,rule)});
  }
  grid.sort((a,b)=>b.net-a.net || a.dd-b.dd);
  return {rule:grid[0],count:grid.length,from:bars[1].time,to:bars.at(-1).time+cfg.step};
}

export function evaluateBias(db,base,query) {
  const cfg = contracts[base];
  const days = Number(query.get('days') || cfg.days);
  if (!Number.isInteger(days) || days<10 || days>cfg.days) throw Error('回测天数超出范围');
  const count = days*86400000/cfg.step;
  const rows = db.prepare(`SELECT time,open,high,low,close FROM candles WHERE provider='gateio-futures'
    AND symbol=? AND timeframe=? AND time<=? ORDER BY time DESC LIMIT ?`)
    .all(base+'/USDT',cfg.tf,Date.now()-cfg.step,count+cfg.warm+1).reverse();
  if (rows.length !== count+cfg.warm+1 || rows.some((r,i) => !(r.open>0 && r.close>0) ||
      (i && r.time-rows[i-1].time!==cfg.step))) throw Error(base+' 连续历史数据不足，请缩短区间');
  if (query.get('mode') === 'rolling') {
    if (rows.some(r => !(r.high >= Math.max(r.open,r.close) && r.low > 0 && r.low <= Math.min(r.open,r.close))))
      throw Error(base+' 高低价缺失或异常');
    const period = Number(query.get('atr') || 14);
    if (![7,14,21,28].includes(period)) throw Error('ATR 周期无效');
    return rolling(prepare(rows,cfg,wilderATR(rows,period)),cfg,base,days,query,period);
  }
  const bars = prepare(rows,cfg);
  const split = 1+Math.floor(count*0.7);
  const run = (a,b,rule) => simulate(bars,a,b,cfg.qty,rule);
  const manual = query.get('mode') === 'manual';
  const grid = [];
  for (const trigger of manual ? [Number(query.get(base+'T'))] : cfg.triggers) {
    for (const retreat of manual ? [Number(query.get(base+'R'))] : cfg.retreats) {
      if (!(trigger<=100 && retreat>0 && retreat<trigger)) continue;
      const rule = {trigger,retreat};
      grid.push({...rule,...run(1,split,rule)});
    }
  }
  if (!grid.length) throw Error(base+' 启动阈值须大于回撤幅度，且不超过 100%');
  grid.sort((a,b) => b.net-a.net || a.dd-b.dd);
  const best = grid[0];
  const periods = [[1,split],[split,bars.length],[1,bars.length]].map(([a,b]) => ({
    from:bars[a].time,to:bars[b-1].time+cfg.step,
    baseline:run(a,b), dynamic:run(a,b,best),
  }));
  return {base,tf:cfg.tf,days,count,grid,periods};
}

function rolling(bars,cfg,base,days,query,period) {
  const training = Number(query.get('train') || (days>=180 ? 120 : 40));
  const stride = Number(query.get('stride') || (days>=180 ? 30 : 10));
  if (!Number.isInteger(training) || !Number.isInteger(stride) || training<10 ||
      stride<5 || training+stride>days || training/stride>8 || (days-training)/stride>24)
    throw Error('窗口无效，要求至少一段验证，训练期不超过步长的 8 倍，最多 24 期');
  const perDay=86400000/cfg.step, width=training*perDay, step=stride*perDay;
  const rules=[];
  for (const trigger of cfg.triggers) for (const retreat of cfg.retreats)
    if (retreat<trigger) rules.push({trigger,retreat});
  const atrRules=[];
  for (const trigger of [1,2,3,4,5,6,8,10]) for (const retreat of [0.5,1,1.5,2,2.5,3,4,5])
    if (retreat<trigger) atrRules.push({atr:true,trigger,retreat});
  const folds=[];
  for (let a=1+width; a<bars.length; a+=step) {
    const stop=Math.min(a+step,bars.length);
    function select(grid) {
      let best;
      for (const rule of grid) {
        const {net,dd}=simulate(bars,a-width,a,cfg.qty,rule);
        if (!best || net>best.net || (net===best.net && dd<best.dd)) best={...rule,net,dd};
      }
      return best;
    }
    folds.push({trainFrom:bars[a-width].time,from:bars[a].time,to:bars[stop-1].time+cfg.step,
      bias:select(rules),atr:select(atrRules)});
  }
  // Run one continuous out-of-sample portfolio, including open P&L across folds.
  const results={};
  for (const name of ['original','bias','atr']) {
    let last=0;
    const foldAt=i=>folds[Math.floor((i-1-width)/step)];
    results[name]=simulate(bars,1+width,bars.length,cfg.qty,i=>foldAt(i)[name],(i,net)=>{
      if ((i-width)%step===0 || i===bars.length-1) {
        foldAt(i)[name+'Pnl']=net-last;
        last=net;
      }
    });
  }
  return {base,tf:cfg.tf,days,training,stride,period,folds,results,
    biasCount:rules.length,atrCount:atrRules.length};
}
