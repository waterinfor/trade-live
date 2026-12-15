import '/vendor/klinecharts.js';

const { init, registerIndicator } = globalThis.klinecharts;

const periods = {
  '15m': {type: 'minute', span: 15},
  '30m': {type: 'minute', span: 30},
  '1h': {type: 'hour', span: 1},
  '1d': {type: 'day', span: 1},
};
const up = '#07816c';
const down = '#d34453';
const ema20 = '#2563eb';
const ema50 = '#b76c06';
const rsi = '#7253c5';

registerIndicator({
  name: 'TradeLiveEMA', shortName: 'EMA', series: 'price',
  figures: [
    {key: 'ema20', title: '20: ', type: 'line'},
    {key: 'ema50', title: '50: ', type: 'line'},
  ],
  styles: {lines: [{color: ema20, size: 1.5}, {color: ema50, size: 1.5}]},
  calc: bars => bars.map(({ema20, ema50}) => ({ema20: ema20 ?? undefined, ema50: ema50 ?? undefined})),
});

registerIndicator({
  name: 'TradeLiveRSI', shortName: 'RSI 14', series: 'normal', precision: 2,
  minValue: 0, maxValue: 100,
  figures: [
    {key: 'upper', type: 'line'},
    {key: 'rsi14', title: 'RSI: ', type: 'line'},
    {key: 'lower', type: 'line'},
  ],
  styles: {lines: [
    {color: '#8290a5', style: 'dashed', size: 1},
    {color: rsi, size: 1.5},
    {color: '#8290a5', style: 'dashed', size: 1},
  ]},
  calc: bars => bars.map(({rsi14}) => ({rsi14: rsi14 ?? undefined, upper: 70, lower: 30})),
});

function precision(price) {
  const [coefficient, exponent = '0'] = String(price).split('e');
  const decimals = (coefficient.split('.')[1]?.length ?? 0) - Number(exponent);
  return Math.max(2, Math.min(12, decimals));
}

let chart;
let bars = [];
let selection = '';

function resize() {
  chart?.resize();
}

export function resetChartView() {
  chart?.setBarSpace(8);
  chart?.scrollToRealTime();
}

export function renderMarketChart(container, {series, provider, symbol, timeframe}) {
  const nextBars = series.map(({time, ...row}) => ({...row, timestamp: time}));
  const nextSelection = [provider, symbol, timeframe].join('|');
  if (!chart) {
    const theme = matchMedia('(prefers-color-scheme: dark)');
    chart = init(container, {locale: 'zh-CN', styles: theme.matches ? 'dark' : 'light'});
    if (!chart) throw Error('图表初始化失败');
    const applyStyles = () => {
      chart.setStyles(theme.matches ? 'dark' : 'light');
      chart.setStyles({
        candle: {
          bar: {upColor: up, downColor: down, upBorderColor: up, downBorderColor: down, upWickColor: up, downWickColor: down},
          tooltip: {showRule: 'follow_cross'},
        },
        grid: {horizontal: {color: theme.matches ? '#283649' : '#e5eaf0'}, vertical: {show: false}},
      });
    };
    applyStyles();
    theme.addEventListener('change', applyStyles);
    new ResizeObserver(resize).observe(container);
    chart.createIndicator({name: 'TradeLiveEMA', paneId: 'candle_pane'}, true);
    for (const [name, height] of [['VOL', 94], ['TradeLiveRSI', 112]]) {
      const id = chart.createIndicator(name, false);
      const pane = chart.getIndicators({id})[0];
      if (pane) chart.setPaneOptions({id: pane.paneId, height});
    }
  }
  bars = nextBars;
  if (nextSelection !== selection) {
    selection = nextSelection;
    const pricePrecision = Math.max(2, ...bars.map(bar => precision(bar.close)));
    chart.setSymbol({ticker: symbol, pricePrecision, volumePrecision: 2});
    chart.setPeriod(periods[timeframe]);
    chart.setDataLoader({getBars: ({type, callback}) => callback(type === 'init' ? bars : [], false)});
    resetChartView();
  } else {
    chart.resetData();
  }
}
