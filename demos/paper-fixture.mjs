import assert from 'node:assert/strict';

// Flat synthetic candles with proportional turnover at each lower interval.
export function candleFeed(rows, timeframe='1h') {
  const step=rows[1].time-rows[0].time;
  return (symbol,tf,{from,to,limit})=>{
    const size=tf===timeframe ? step : {'1m':60000,'5m':300000,'30m':1800000,'4h':14400000}[tf];
    assert.equal(from%step,0);
    assert.equal(to,from+limit*size-1);
    assert.equal((to+1)%step,0);
    return Array.from({length:limit},(_,i)=>{
      const time=from+i*size;
      const row=rows[Math.floor((time-rows[0].time)/step)];
      return {...row,time,volume:row.volume*size/step};
    });
  };
}
