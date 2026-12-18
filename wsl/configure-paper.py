"""Apply once to the WSL paper tree after seed-btc8h and before worker cutover."""
from pathlib import Path
from shutil import copyfile

src = Path(__file__).resolve().parents[1]
units = Path.home() / '.config/systemd/user'
execution = Path('../trade-live-execution/signals.mjs')
changes = {}


def adapt(target, source, pairs):
    text = Path(source).read_text()
    for old, new in pairs:
        if text.count(old) != 1:
            raise ValueError((source, old))
        text = text.replace(old, new)
    changes[Path(target)] = text


adapt('demos/btc8h-paper.mjs', 'demos/btc15-paper.mjs', [
    ('../resident/signal.mjs', '../resident/paper8-signal.mjs'),
    ("['btc15', 'btc6h']", "['btc8h']"),
    ("process.argv[2] ?? 'btc15'", "'btc8h'"),
    ("{paper:true}", "{paper:true,live:{}}"),
    ('  const signal = await', """  if (!store.db.prepare('SELECT 1 FROM btc8h_decisions LIMIT 1').get())
    throw Error('Missing BTC 8h handoff');
  const signal = await"""),
])
adapt(execution, execution, [
    ('  btc15: {', '''  btc8h: {table:"btc8h_decisions",column:"position_btc",symbol:"BTC/USDT:USDT"},
  btc15: {'''),
])
view = 'demos/execution-view.mjs'
adapt(view, view, [
    ("id: 'btc15', timeframe: '15m'", "id: 'btc8h', timeframe: '8h'"),
    ('if (runningStrategies.some', "if (fill.strategy === 'btc15' || runningStrategies.some"),
    ('      return {mode:', """      const strategies = new Map(fills.map(f => [String(f.exchange_id),f.strategy]));
      for (const order of orders) {
        if (order.contract === 'BTC_USDT') order.strategy = strategies.get(String(order.id));
      }
      return {mode:"""),
])
curve = 'demos/strategy-curve.mjs'
adapt(curve, curve, [
    ("(strategy === 'btc6h'", "(strategy === 'btc8h' ? 28800000 : strategy === 'btc6h'"),
    ("const source = Math.min", "const source = step===28800000 ? step : Math.min"),
    ("timeframe:source === 900000", "timeframe:source === 28800000 ? '8h' : source === 900000"),
])
for suffix in ['service', 'timer']:
    adapt(units / ('trade-live-btc8h.' + suffix), units / ('trade-live-btc15.' + suffix),
          [('15-minute', '8-hour')] + ([('btc15-paper', 'btc8h-paper')] if suffix == 'service' else []))
for path, text in changes.items():
    path.write_text(text)
for path in ['demos/public/dashboard.mjs', 'demos/public/trade-curve.mjs']:
    copyfile(src / path, path)
