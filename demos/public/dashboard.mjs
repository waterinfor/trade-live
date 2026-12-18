import { tradeCurve } from './trade-curve.mjs';
const $ = id => document.getElementById(id);
const bases = ['BTC', 'ETH', 'ZEC', 'SOL', 'XRP'];
const names = {gate: 'Gate.io', okx: 'OKX', bitget: 'Bitget', kucoinfutures: 'KuCoin Futures',
  binanceusdm: 'Binance', bybit: 'Bybit'};
const dateFormat = new Intl.DateTimeFormat('zh-CN', {year: 'numeric', month: 'numeric', day: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false});
const time = value => {
  const date = new Date(value);
  return value == null || !Number.isFinite(date.getTime()) ? '—' : dateFormat.format(date);
};
const numberFormat = new Intl.NumberFormat('en-US', {maximumFractionDigits: 10});
const num = value => value == null || value === '' || !Number.isFinite(Number(value)) ? '—' :
  numberFormat.format(Number(value));
const sixDecimalFormat = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 6, maximumFractionDigits: 6, signDisplay: 'negative',
});
const fixed6 = value => Number.isFinite(value) ? sixDecimalFormat.format(value) : '—';
const percent = value => value == null ? '—' : num(value * 100) + '%';
const option = (value, title) => new Option(title, value);
const cell = (row, tag, value) => {
  const node = document.createElement(tag);
  node.textContent = value ?? '—';
  row.append(node);
};
function table(target, headings, rows, empty = '暂无记录', footer) {
  target.replaceChildren();
  if (!rows.length) {
    target.textContent = empty;
    return;
  }
  const view = document.createElement('table');
  const header = view.createTHead().insertRow();
  headings.forEach(value => cell(header, 'th', value));
  const body = view.createTBody();
  for (const row of rows) {
    const line = body.insertRow();
    row.forEach(value => cell(line, 'td', value));
  }
  if (footer) {
    const line = view.createTFoot().insertRow();
    footer.forEach((value, index) => cell(line, index ? 'td' : 'th', value));
    line.cells[0].scope = 'row';
  }
  target.append(view);
}
async function read(path) {
  return request(path);
}
async function request(path, options) {
  const res = await fetch(path, {cache: 'no-store', ...options});
  const data = await res.json();
  if (!res.ok) throw Error(data.error ?? '读取失败');
  return data;
}

export function setupDashboard() {
  const venue = $('board-source');
  const search = $('board-search');
  const rate = $('m-refresh-rate');
  for (const [id, name] of Object.entries(names)) venue.append(option(id, name));
  const savedRate = localStorage.getItem('market-refresh-rate');
  if ([...rate.options].some(entry => entry.value === savedRate)) rate.value = savedRate;
  const pageSize = 20;
  let board = null;
  let page = 1;
  let searchTimer;
  search.maxLength = 128;
  let pending = null;
  let timer;
  let marketVisible = false;
  let tradingVisible = false;
  let livePending = 0, paperPending = 0;
  function refreshVisible() {
    if (document.hidden) return;
    if (marketVisible) return refreshBoard();
    if (!tradingVisible || selectedExchange !== 'gate' || $('credential-save').disabled) return;
    const paper = $('gate-live-panel').hidden;
    if (paper && !paperPending) execution(true);
    if (!livePending) live(paper,true);
  }

  function renderBoard() {
    const target = $('source-matrix');
    const focused = target.contains(document.activeElement) ? document.activeElement.textContent : null;
    const rows = board?.rows ?? [];
    table(target, ['合约', '最新价', '买一', '卖一', '24h 成交额（USDT）', '资金费率', '交易所时间'],
      rows.map(row => [row.symbol, num(row.last), num(row.bid), num(row.ask), num(row.quoteVolume),
        percent(row.funding), time(row.exchangeTime)]), board ? (board.error ?? '没有匹配的合约') : '正在读取合约行情…');
    [...target.querySelectorAll('tbody tr')].forEach((tr, index) => {
      const symbol = rows[index].symbol;
      const button = document.createElement('button');
      button.className = 'btn btn-sm';
      button.type = 'button';
      button.textContent = symbol;
      button.onclick = () => {
        $('m-provider').value = venue.value === 'gate' ? 'gateio-futures' : venue.value;
        const select = $('m-symbol');
        if (![...select.options].some(entry => entry.value === symbol)) select.append(option(symbol, symbol));
        select.value = symbol;
        select.dispatchEvent(new Event('change'));
      };
      tr.cells[0].replaceChildren(button);
      if (focused === symbol) button.focus({preventScroll: true});
    });
    $('board-status').textContent = board
      ? [board.error, board.receivedAt == null ? null : '报价更新 ' + time(board.receivedAt), '共 ' + board.total + ' 个合约'].filter(Boolean).join(' · ')
      : names[venue.value];
    $('board-page').textContent = board?.matched ? page + ' / ' + board.pages + ' 页 · ' + board.matched + ' 个合约' : '';
    $('board-prev').disabled = !board || page <= 1;
    $('board-next').disabled = !board || page >= board.pages;
  }

  async function refreshBoard() {
    const params = new URLSearchParams({source: venue.value, search: search.value, page, limit: pageSize}).toString();
    if (pending?.params === params) return;
    pending?.controller.abort();
    const current = {params, controller: new AbortController()};
    pending = current;
    try {
      const data = await request('/api/market/contracts?' + params, {signal: current.controller.signal});
      if (pending !== current) return;
      board = data;
      page = data.page;
      renderBoard();
    } catch {
      if (pending !== current) return;
      board = {rows: [], total: 0, pages: 1, ...board, error: '无法读取行情'};
      renderBoard();
    } finally {
      if (pending === current) pending = null;
    }
  }

  function scheduleQuotes() {
    clearInterval(timer);
    $('trade-rate').textContent = '跟随行情刷新 · ' + rate.selectedOptions[0].text;
    if ((marketVisible || tradingVisible) && !document.hidden && Number(rate.value) > 0) {
      timer = setInterval(refreshVisible, Number(rate.value) * 1000);
    }
  }

  function changeBoardPage(next, delay = 0) {
    clearTimeout(searchTimer);
    pending?.controller.abort();
    pending = board = null;
    page = next;
    renderBoard();
    if (delay) searchTimer = setTimeout(refreshBoard, delay);
    else refreshBoard();
  }
  venue.onchange = () => changeBoardPage(1);
  search.oninput = () => changeBoardPage(1, 180);
  rate.onchange = () => {
    localStorage.setItem('market-refresh-rate', rate.value);
    scheduleQuotes();
  };
  $('board-prev').onclick = () => changeBoardPage(page - 1);
  $('board-next').onclick = () => changeBoardPage(page + 1);
  $('m-refresh').addEventListener('click', refreshBoard);
  document.addEventListener('visibilitychange', () => {
    scheduleQuotes();
    if (Number(rate.value) > 0) refreshVisible();
  });

  function highlightTrades(panel, fills, color, scroll = true) {
    for (const row of panel.querySelectorAll('.trade-match')) row.classList.remove('trade-match');
    if (!fills.length) return;
    const ids = new Set(fills.map(fill => fill.orderId).filter(Boolean));
    const indices = new Set(fills.map(fill => fill.index));
    if (scroll && panel.id === "gate-live-panel") revealRound?.(indices);
    const matches = [...panel.querySelectorAll('[data-fills] tbody > tr')].filter((row, index) =>
      row.dataset.indices ? row.dataset.indices.split(',').some(i => indices.has(Number(i))) : indices.has(index));
    for (const row of panel.querySelectorAll('tr[data-order-id]')) {
      if (ids.has(row.dataset.orderId)) matches.push(row);
    }
    for (const row of matches) {
      row.style.setProperty('--trade-color', color);
      row.classList.add('trade-match');
    }
    if (scroll) panel.querySelector('[data-fills] .trade-match:not([hidden])')?.scrollIntoView({block:'center', inline:'nearest'});
  }
  function linkFills(container, locate) {
    container.dataset.fills = '';
    container.querySelectorAll('tbody > tr').forEach((row, index) => {
      row.tabIndex = 0;
      row.title = '定位到价格曲线上的成交点';
      row.onclick = () => locate(index);
      row.onkeydown = event => {
        if (event.target === row && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          locate(index);
        }
      };
    });
  }
  const paperCurve = tradeCurve($('paper-curve'), request, highlightTrades.bind(null, $('gate-paper-panel')));
  const liveCurve = tradeCurve($('live-curve'), request, highlightTrades.bind(null, $('gate-live-panel')));
  let paperData, replay, replayLoading;
  async function loadReplay() {
    if (replay || replayLoading) return;
    replayLoading = true;
    try {
      replay = await read('/api/execution/paper180');
      $('replay-note').textContent = time(replay.start)+' 至 '+time(replay.end)+
        ' · 固定区间，空仓起算 · BTC 10 张，其余按开仓时 0.001 BTC 等值向下取整 · 收盘价撮合，单边滑点 0.03%、手续费 0.075%，不计资金费 · 单位 USDT';
      const rows = Object.entries(replay.assets).map(([symbol,{stats:s,lines}]) =>
        [symbol+' / '+(symbol==='BTC'?'15m':'1h'),lines.join(' / '),s.rounds,s.rounds-s.wins,
          (100*s.wins/s.rounds).toFixed(1)+'%',fixed6(s.fees),fixed6(s.dd),fixed6(s.net)]);
      const sum = key => Object.values(replay.assets).reduce((n,a)=>n+a.stats[key],0);
      table($('replay-results'),['合约 / 周期','均线','已平回合','未盈利回合','胜率','手续费','最大回撤','净盈亏（含浮盈亏）'],
        rows,undefined,['合计','',sum('rounds'),sum('rounds')-sum('wins'),'—',fixed6(sum('fees')),'—',fixed6(sum('net'))]);
      if (paperData) showPaperCurve(selectedEnd());
    } catch {
      $('replay-note').textContent = '历史回测读取失败，暂时只显示实际模拟成交';
    } finally { replayLoading=false; }
  }
  let paperEnd;
  const paperSpan = () => Number($('paper-days').value)*86400000;
  const localDay = ms => new Date(ms-new Date(ms).getTimezoneOffset()*60000).toISOString().slice(0,10);
  function selectedEnd() {
    const value = $('paper-until').value;
    return value ? Math.min(paperData.observedAt,Date.parse(value+'T23:59:59.999')) : paperData.observedAt;
  }
  function showPaperCurve(to = paperData?.observedAt, auto = false) {
    if (!paperData) return;
    paperEnd = to;
    const six = $('paper-symbol').value === 'btc6h';
    const eight = $('paper-symbol').value === 'btc8h';
    const base = six || eight ? 'BTC' : $('paper-symbol').value;
    const from = to - paperSpan();
    const orders = paperData.orders.map((row,index) => ({...row, index, time:row.time * 1000, price:row.px}))
      .filter(row => (row.strategy === 'btc6h') === six && (row.strategy === 'btc8h') === eight);
    const first = orders.filter(r=>r.contract===base+'_USDT').at(-1);
    $('paper-coverage').textContent = localDay(from)+' 至 '+localDay(to)+' · '+
      (first ? '近一年最早模拟成交 '+localDay(first.time) : '该合约近一年暂无模拟成交')+ (!six && !eight && replay && from<replay.end && to>replay.start ?
        ' · 圆形为实际模拟成交，三角为回测，点击三角放大查看' : ' · 当前仅显示实际模拟成交');
    paperCurve.show(base,from,to,orders,$('paper-days').value+' 天 · 模拟成交',eight ? 'btc8h' : six ? 'btc6h' : undefined,auto,six || eight ? undefined : replay?.assets[base]);
  }
  for (const base of bases) $('paper-symbol').append(option(base, base + '/USDT'));
  const updatePaperCurve = () => { if (paperData) showPaperCurve(selectedEnd()); };
  for(const id of ['paper-symbol','paper-days','paper-until']) $(id).onchange = updatePaperCurve;
  $('paper-latest').onclick = () => { $('paper-until').value=''; updatePaperCurve(); };
  let paperRequest = 0;
  let syncingZec = false;
  async function refreshZec() {
    if (syncingZec) return;
    syncingZec = true;
    const status = $('zec-forward-status');
    try {
      const {report:r,error} = await read('/api/execution/zec-forward');
      if (!r) throw Error('线上同步失败');
      const stale = Date.now()-r.observed>180000 || Date.now()-r.bar>7500000;
      status.textContent = [error,stale?'数据延迟，请检查线上任务':'', '起算 '+time(r.started)+' · '+num(r.startPrice),
        '估值 '+time(r.observed)+' · '+num(r.mark), '信号收盘 '+time(r.bar+3600000)].filter(Boolean).join(' ｜ ');
      const pct=v=>v.toFixed(4)+'%';
      const rows=[r.original,r.bias].map((s,i)=>[i?'动态乖离率':'原策略',
        s.side?(s.side>0?'多':'空')+' 5 张':'空仓',s.side?num(s.entry):'—',fixed6(s.net),pct(s.net),
        pct(s.dd),fixed6(s.fees),s.trades,s.takes]);
      table($('zec-forward-rows'),['策略','模拟持仓','计价成本','净收益 (USDT)','收益率','最大回撤','手续费','已平回合','止盈次数'],rows);
      const rule=r.bias.rule ?? r.training.rule;
      $('zec-forward-rule').textContent = '启动 '+rule.trigger+'% · 回撤 '+rule.retreat+' 个百分点 · '+
        (r.bias.side?'有利乖离峰值 '+pct(r.bias.peak)+(r.bias.peak>=rule.trigger?'（已启动）':'（待启动）'):'空仓等待新突破')+
        ' · 收益差 '+fixed6(r.bias.net-r.original.net)+' USDT · 最大回撤差 '+(r.bias.dd-r.original.dd).toFixed(4)+' 个百分点';
      $('zec-forward-window').textContent='训练期 '+time(r.training.from)+' 至 '+time(r.training.to)+
        ' · '+r.training.count+' 组 · 新仓参数 '+r.training.rule.trigger+'% / '+r.training.rule.retreat+
        ' 个百分点 · 下次选参 '+time(r.next)+' · 补算 '+r.catchup+' 根。两组共用原策略当时的行情，最近 301 根中有 '+r.differences+' 根与独立行情缓存收盘价不同。';
    } catch { status.textContent='无法同步线上模拟账本，已有数据仅供参考'; }
    finally { syncingZec=false; }
  }
  async function execution(auto = false) {
    refreshZec();
    const token = ++paperRequest;
    paperPending++;
    try {
      const data = await read('/api/execution/summary');
      if (token !== paperRequest) return;
      $('paper-until').max = localDay(data.observedAt);
      const unchanged = auto && paperData && JSON.stringify([data.orders,data.fills]) === JSON.stringify([paperData.orders,paperData.fills]);
      paperData = data;
      void loadReplay();
      if (data.rows.some(r => r.id === 'btc6h') && !$('paper-symbol').querySelector('[value="btc6h"]')) {
        $('paper-symbol').options[0].text = 'BTC/USDT · 15m';
        $('paper-symbol').append(option('btc6h','BTC/USDT · 6h'));
      }
      if (data.rows.some(r => r.id === 'btc8h') && !$('paper-symbol').querySelector('[value="btc8h"]')) {
        const select = $('paper-symbol');
        const wasBtc = select.value === 'BTC';
        select.querySelector('[value="BTC"]').textContent = 'BTC/USDT · 15m 历史';
        select.prepend(option('btc8h','BTC/USDT · 8h'));
        if (wasBtc) select.value = 'btc8h';
      }
      showPaperCurve(selectedEnd(),auto);
      $('execution-status').textContent = '读取时间 ' + time(data.observedAt) +
        ' · 仓位单位为张，盈亏单位为 USDT · 已实现扣双边手续费，未实现按最新策略收盘价估算';
      table($('execution-rows'), ['合约', '周期', '参数', '目标', '账本', '模拟交易所', '策略盘权益（USDT）',
        '累计已实现盈亏', '未实现盈亏', '总盈亏'],
        data.rows.map(row => [row.base + '/USDT', row.timeframe, row.parameters, num(row.target), num(row.local.contracts),
          num(row.external.contracts), fixed6(row.decision?.equity_usdt), fixed6(row.pnl?.realizedNet), fixed6(row.pnl?.unrealized),
          fixed6(row.pnl?.total)]), undefined, ['合计', '', '', '', '', '', '',
          fixed6(data.pnlTotals?.realizedNet), fixed6(data.pnlTotals?.unrealized), fixed6(data.pnlTotals?.total)]);
      if (unchanged) return;
      table($('execution-fills'), ['时间', '订单号', '合约', '策略', '成交张数', '开仓', '平仓', '关联开仓单', '开仓价', '平仓价',
        '本笔手续费（USDT）', '已实现盈亏（USDT，净额）', '对应 K 线', '说明'],
        data.orders.map(row => {
          const fill = data.fills.find(item => (!row.strategy || item.strategy === row.strategy) && String(item.exchange_id) === String(row.id));
          const quantity = num(Math.abs(row.size)) + ' 张';
          const opens = row.reduce_only ? '—' : (row.size > 0 ? '开多 ' : '开空 ') + quantity;
          const closes = row.reduce_only ? (row.size > 0 ? '平空 ' : '平多 ') + quantity : '—';
          const realized = row.realized;
          const strategy = data.rows.find(s => s.id === (row.strategy ?? fill?.strategy));
          const label = fill?.strategy === 'btc15' && !strategy ? '15m · EMA 80/100 · 0.35%' : strategy ? strategy.timeframe + ' · ' + strategy.parameters : '待核实';
          return [time(row.time * 1000), '#' + row.id, row.contract, label, num(row.size), opens, closes,
            realized ? realized.matches.map(match => '#' + match.orderId).join('、') : '—',
            fixed6(row.reduce_only ? realized?.entryPrice : row.px), fixed6(row.reduce_only ? row.px : null), fixed6(row.fee),
            realized ? fixed6(realized.netPnl) : row.reduce_only ? '未匹配开仓' : '—',
            time(fill?.bar), fill ? (fill.sourceSignal ? '同根 K 线有策略成交' : '持仓对齐') : '等待入账'];
        }));
      linkFills($('execution-fills'), index => {
        const row = data.orders[index];
        const base = ['btc6h','btc8h'].includes(row.strategy) ? row.strategy : row.contract.split('_')[0];
        const at = row.time * 1000;
        if (base !== $('paper-symbol').value || at < paperEnd - paperSpan() || at > paperEnd) {
          $('paper-symbol').value = base;
          if (at < paperEnd-paperSpan() || at>paperEnd)
            $('paper-until').value = at < paperData.observedAt-paperSpan() ? localDay(at+paperSpan()/2) : '';
          updatePaperCurve();
        }
        paperCurve.locate(index);
      });
    } catch {
      if (token !== paperRequest) return;
      $('execution-status').textContent = '暂时无法读取独立执行账本';
      if (auto && paperData) return;
      paperData = null;
      $('paper-coverage').textContent='';
      paperCurve.reset('暂时无法读取模拟成交');
      $('execution-rows').replaceChildren();
      $('execution-fills').replaceChildren();
    } finally {
      paperPending--;
    }
  }

  function liveTable(title, headers, rows, empty, collapsible = false) {
    const parent = collapsible ? document.createElement('details') : $('live-body');
    if (collapsible) $('live-body').append(parent);
    const heading = document.createElement(collapsible ? 'summary' : 'h3');
    heading.textContent = title;
    const result = document.createElement('div');
    result.className = 'dashboard-table';
    table(result, headers, rows, empty);
    parent.append(heading, result);
    return result;
  }
  const symbolSelect = $('live-symbol');
  const contractTabs = $('contract-tabs');
  const contractPanel = $('contract-panel');
  const positionsTable = $('live-positions');
  const viewTabs = [...$('live-view-tabs').children];
  const historyBases = new Set(['BTC', 'ZEC']);
  let historyView = false;
  let historyBase = 'BTC';
  let lastPositions;
  $('live-pnl-scope').onchange=()=>showPositions(lastPositions,symbolSelect.value);
  for (const [index, tab] of viewTabs.entries()) {
    tab.onclick = () => {
      if (tab.getAttribute('aria-selected') === 'true') return;
      historyView = tab.id === 'live-history-tab';
      for (const button of viewTabs) {
        button.setAttribute('aria-selected', String(button === tab));
        button.tabIndex = button === tab ? 0 : -1;
      }
      $('live-view').setAttribute('aria-labelledby', tab.id);
      $('live-history-note').hidden = !historyView;
      positionsTable.hidden = historyView;
      contractTabs.setAttribute('aria-label', historyView ? '历史合约' : '持仓合约');
      showPositions(lastPositions, historyView ? historyBase : symbolSelect.value);
      $('live-refresh').click();
    };
    tab.onkeydown = event => {
      const next = {ArrowLeft:1-index, ArrowRight:1-index, Home:0, End:1}[event.key];
      if (next == null) return;
      event.preventDefault();
      viewTabs[next].click();
      viewTabs[next].focus();
    };
  }

  function markContract(base) {
    if (historyView) historyBase = base;
    symbolSelect.value = base;
    for (const tab of contractTabs.children) {
      const active = tab.value === base;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active) contractPanel.setAttribute('aria-labelledby', tab.id);
    }
    for (const row of positionsTable.querySelectorAll('tbody tr')) {
      row.setAttribute('aria-current', String(row.dataset.base === base));
    }
  }

  function switchContract(base) {
    markContract(base);
    offset = end = 0;
    live();
  }

  function showPositions(response, preferred) {
    lastPositions = response;
    $('live-pnl-filter').hidden=historyView;
    const strategyOnly=$('live-pnl-scope').value==='strategy';
    const positions = (response?.data ?? []).filter(p => p.contract.endsWith('_USDT')).map(p=>{
      const floating = p.pnl != null && p.pnl!=='' && Number.isFinite(Number(p.pnl)) ? Number(p.pnl) : null;
      const realized=strategyOnly?p.strategyRealized:p.realized;
      return {...p,realized,floating,total:Number.isFinite(realized)&&floating!==null ? realized+floating : null};
    });
    const held = [...new Set(positions.map(p => p.contract.slice(0, -5)))];
    for (const base of held) historyBases.add(base);
    const choices = historyView ? [...historyBases] : held;
    const selected = choices.includes(preferred) ? preferred : choices[0];
    const focused = contractTabs.contains(document.activeElement);
    symbolSelect.replaceChildren(...choices.map(base => option(base, base + '/USDT')));
    symbolSelect.disabled = !choices.length;
    contractPanel.hidden = !choices.length;
    contractTabs.replaceChildren();
    const sum = key=>positions.every(p=>Number.isFinite(p[key])) ?
      fixed6(positions.reduce((n,p)=>n+p[key],0)) : '—';
    const note = $('live-pnl-note');
    note.hidden = historyView || !response?.ok;
    note.textContent = 'USDT · 自 2026/12/01（UTC+8）累计 · '+(strategyOnly?'已实现仅计匹配策略订单号的平仓':'已实现含全部平仓')+
      '（含手续费、资金费） · 未实现为账户当前持仓浮盈亏 · 不随历史日期筛选变化'
      + (response?.closedUnavailable ? ' · 平仓记录暂不可用，累计和总盈亏缺失' : '');
    table(positionsTable, ['合约', '带方向张数', '开仓均价', '持仓模式', '累计已实现盈亏', '未实现盈亏', '总盈亏'],
      positions.map(row => [row.contract, num(row.size), num(row.entry), row.mode, fixed6(row.realized),
        fixed6(row.floating),fixed6(row.total)]),
      response?.error ?? '暂无实盘记录',['合计','','','',sum('realized'),sum('floating'),sum('total')]);
    for (const [index, base] of choices.entries()) {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.id = 'contract-tab-' + index;
      tab.className = 'btn';
      tab.value = base;
      tab.textContent = base + '/USDT';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', contractPanel.id);
      tab.onclick = () => switchContract(base);
      tab.onkeydown = event => {
        if (!['ArrowLeft','ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        const next = (index + (event.key === 'ArrowLeft' ? -1 : 1) + choices.length) % choices.length;
        contractTabs.children[next].focus();
        switchContract(choices[next]);
      };
      contractTabs.append(tab);
    }
    positionsTable.querySelectorAll('tbody tr').forEach((row,i) => {
      row.dataset.base = positions[i].contract.slice(0, -5);
      row.tabIndex = 0;
      row.onclick = () => switchContract(row.dataset.base);
      row.onkeydown = event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          row.click();
        }
      };
    });
    if (selected) markContract(selected);
    if (focused) contractTabs.querySelector('[aria-selected="true"]')?.focus({preventScroll:true});
    return selected;
  }
  let offset = 0;
  let end = 0;
  let liveRequest = 0;
  const exchangeTabs = $('trade-exchange-tabs');
  const exchangePanels = $('trade-exchange-panels');
  const credentialCard = $('trade-credentials');
  const credentialForm = $('credential-form');
  const passphrase = $('credential-passphrase');
  const passphraseExchanges = new Set(['okx', 'bitget', 'kucoinfutures']);
  let selectedExchange = 'gate';
  let credentialRequest = 0;
  const balanceSummary = $('account-balance');
  const modeTabs = [...$('gate-trading-tabs').querySelectorAll('[role="tab"]')];
  function selectTradingMode(selected) {
    if (selected.getAttribute('aria-selected') === 'true') return;
    for (const tab of modeTabs) {
      const active = tab === selected;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      $(tab.getAttribute('aria-controls')).hidden = !active;
    }
    if (selected.id === 'gate-live-tab') live();
    else execution();
  }
  for (const [index, tab] of modeTabs.entries()) {
    tab.onclick = () => selectTradingMode(tab);
    tab.onkeydown = event => {
      const next = {ArrowLeft: 1 - index, ArrowRight: 1 - index, Home: 0, End: 1}[event.key];
      if (next == null) return;
      event.preventDefault();
      selectTradingMode(modeTabs[next]);
      modeTabs[next].focus();
    };
  }
  function showAccountBalance(data, status = '') {
    const asof = $('balance-asof');
    asof.hidden = !Number.isFinite(data?.observedAt);
    asof.textContent = asof.hidden ? '' : '读取于 '+time(data.observedAt);
    if(asof.hidden) asof.removeAttribute('datetime');
    else asof.dateTime = new Date(data.observedAt).toISOString();
    for (const field of balanceSummary.querySelectorAll('[data-balance]')) {
      field.textContent = num(data?.[field.dataset.balance]);
    }
    $('account-balance-status').textContent = status;
  }
  const exchanges = Object.entries(names).map(([id, name]) => {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'btn';
    tab.id = 'trade-tab-' + id;
    tab.textContent = name;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(id === selectedExchange));
    tab.tabIndex = id === selectedExchange ? 0 : -1;
    const panel = $('trade-exchange-' + id) ?? document.createElement('section');
    panel.id = 'trade-exchange-' + id;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tab.id);
    panel.hidden = id !== selectedExchange;
    tab.setAttribute('aria-controls', panel.id);
    exchangeTabs.append(tab);
    if (!panel.parentElement) exchangePanels.append(panel);
    return {id, tab, panel};
  });
  const credentialUrl = id => '/api/trading/credentials?' + new URLSearchParams({exchange: id});

  function showCredentialStatus(data) {
    const suffix = data.supportsAccount ? '' : ' · 账户查询目前支持 Gate.io';
    $('credential-status').textContent = (data.stored
      ? '已加密保存 · ' + data.maskedKey + ' · ' + time(data.updatedAt)
      : data.configured ? '已配置 WSL 服务端密钥' : '尚未配置 API 密钥') + suffix;
  }

  async function refreshExchange() {
    const id = selectedExchange;
    const requestId = ++credentialRequest;
    $('credential-status').textContent = '正在读取配置状态…';
    if (id === 'gate') {
      const paper = $('gate-live-panel').hidden;
      if (paper) execution();
      live(paper);
    }
    try {
      const data = await read(credentialUrl(id));
      if (requestId === credentialRequest) showCredentialStatus(data);
    } catch (err) {
      if (requestId === credentialRequest) $('credential-status').textContent = err.message;
    }
  }

  function selectExchange(id) {
    if (id === selectedExchange || $('credential-save').disabled) return;
    selectedExchange = id;
    for (const {id: value, tab, panel} of exchanges) {
      const active = value === id;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      panel.hidden = !active;
      if (active) panel.prepend(credentialCard);
    }
    liveRequest++;
    offset = end = 0;
    credentialForm.reset();
    $('credential-result').textContent = '';
    $('credential-settings').open = false;
    $('credential-heading').textContent = names[id] + ' API 密钥';
    balanceSummary.hidden = id !== 'gate';
    $('gate-contract-specs').hidden = id !== 'gate';
    $('gate-operation-log').hidden = id !== 'gate';
    showAccountBalance(null);
    $('credential-passphrase-field').hidden = !passphraseExchanges.has(id);
    passphrase.required = passphraseExchanges.has(id);
    $('live-body').replaceChildren();
    refreshExchange();
  }

  exchanges.forEach(({id, tab}, index) => {
    tab.onclick = () => selectExchange(id);
    tab.onkeydown = event => {
      const next = {ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: exchanges.length - 1}[event.key];
      if (next == null || $('credential-save').disabled) return;
      event.preventDefault();
      const target = exchanges[(next + exchanges.length) % exchanges.length];
      selectExchange(target.id);
      target.tab.focus();
    };
  });
  credentialForm.onsubmit = async event => {
    event.preventDefault();
    const submit = $('credential-save');
    if (submit.disabled) return;
    submit.disabled = true;
    credentialRequest++;
    $('credential-result').textContent = '正在保存…';
    try {
      const data = await request(credentialUrl(selectedExchange), {
        method: 'POST', headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          apiKey: $('credential-api-key').value.trim(),
          apiSecret: $('credential-api-secret').value.trim(),
          passphrase: passphrase.value,
        }),
      });
      credentialForm.reset();
      showCredentialStatus(data);
      $('credential-result').textContent = data.supportsAccount
        ? '已保存。可点击「查询账户与历史」验证 Gate.io 读取权限。' : '已保存。';
      if (data.supportsAccount) {
        liveRequest++;
        offset = end = 0;
        $('live-body').replaceChildren();
        $('live-status').textContent = '密钥已更新，等待查询账户。';
        $('gate-log-rows').textContent = '查询账户后显示操作记录';
        liveCurve.reset('等待查询账户');
        showAccountBalance(null, '密钥已更新，等待查询账户。');
      }
    } catch (err) {
      $('credential-result').textContent = err.message;
    } finally {
      submit.disabled = false;
    }
  };

  let revealRound;
  function renderFillHistory(result, expanded = new Set()) {
    const {rows:fills = [], rounds = [], fundingError} = result.data ?? {};
    const size = 5;
    const heading = $('round-heading');
    const history = document.createElement('div');
    history.className = 'dashboard-table';
    const note = document.createElement('p');
    note.textContent = '金额单位 USDT · 净盈亏 = 平仓盈亏 − 双边手续费 + 资金费（正为收入）· 仅计算完整回合'
      + (fundingError ? ' · 资金费读取失败' : '');
    const prev = $('live-prev'), next = $('live-next');
    prev.parentElement.hidden = false;
    $('live-body').append(note,history);
    const money = v => v == null ? '待核实' : num(v);
    function showPage(start, selected = new Set()) {
      offset = start;
      prev.disabled = !start;
      next.disabled = start + size >= rounds.length;
      heading.textContent = '成交历史 · ' + rounds.length + ' 个回合' +
        (rounds.length ? ' · 第 ' + (1 + start/size) + ' / ' + Math.ceil(rounds.length/size) + ' 页' : '');
      const page = rounds.slice(start,start+size);
      table(history,['方向','开仓时间','平仓时间','开 / 平张数','开仓均价','平仓均价','手续费','资金费','实际净盈亏'],
        page.map(r => [r.side, r.start == null ? '缺少开仓' : time(r.start),
          r.end == null ? '区间末未平' : time(r.end), num(r.opened)+' / '+num(r.closed),
          num(r.entry), num(r.exit), money(r.fee), money(r.fund), r.end == null ? '—' : money(r.net)]),result.error);
      history.dataset.fills = '';
      history.querySelectorAll('tbody tr').forEach((tr,j) => {
        const r = page[j];
        tr.dataset.round = r.side + ':' + fills[r.parts[0].i].id;
        tr.dataset.indices = r.parts.map(p => p.i).join(',');
        if (r.net) tr.cells[8].classList.add(r.net > 0 ? 'up' : 'down');
        const button = document.createElement('button');
        button.className = 'fill-link';
        button.type = 'button';
        tr.cells[0].append(button);
        const detail = document.createElement('tr');
        detail.dataset.indices = '-1';
        const wrap = detail.insertCell();
        wrap.colSpan = 9;
        tr.after(detail);
        function expand(open) {
          detail.hidden = !open;
          button.setAttribute('aria-expanded', String(open));
          button.textContent = (open ? '▾ ' : '▸ ') + r.parts.length + ' 笔';
          if (!open || wrap.childElementCount) return;
          table(wrap,['成交时间','开平仓','张数','成交价','手续费','平仓盈亏','成交编号','委托编号','策略'],
            r.parts.map(({i,closing,amount,fee}) => {
              const f = fills[i];
              return [time(f.time),(closing?'平':'开')+r.side,num(amount),num(f.price),money(fee),
                closing ? money(f.pnl) : '—',f.id,f.orderId,f.strategy ?? '未识别策略'];
            }));
          linkFills(wrap,k => liveCurve.locate(r.parts[k].i));
          wrap.querySelectorAll('tbody > tr').forEach((row,k) => {
            row.dataset.indices = r.parts[k].i;
            row.classList.add('split-fill');
          });
        }
        tr.onclick = () => expand(detail.hidden);
        expand(expanded.has(tr.dataset.round) || r.parts.some(p => selected.has(p.i)));
      });
    }
    revealRound = indices => {
      const j = rounds.findIndex(r => r.parts.some(p => indices.has(p.i)));
      if (j >= 0) showPage(Math.floor(j/size)*size,indices);
    };
    prev.onclick = () => showPage(offset-size);
    next.onclick = () => showPage(offset+size);
    showPage(Math.max(0,Math.min(offset,(Math.ceil(rounds.length/size)-1)*size)));
    expanded.clear();
  }

  let historyKey;
  async function live(summaryOnly = false, auto = false) {
    const request = ++liveRequest;
    if (!auto && !summaryOnly) $('live-status').textContent = '正在查询 Gate.io…';
    if (!auto) $('account-balance-status').textContent = '正在读取余额…';
    if (!summaryOnly && !auto) {
      historyKey = undefined;
      liveCurve.reset('正在查询成交…');
      $('live-prev').parentElement.hidden = true;
      $('live-prev').disabled = $('live-next').disabled = true;
      $('live-body').replaceChildren();
    }
    const base = symbolSelect.value || 'BTC';
    if (!summaryOnly) end = Math.floor(Date.now() / 1000);
    const date = (id, tail) => Date.parse($(id).value + tail) / 1000;
    const to = $('live-to').value ? Math.min(end, date('live-to', 'T23:59:59')) : end;
    const from = $('live-from').value ? date('live-from', 'T00:00:00') : to - 604800;
    livePending++;
    try {
      const params = summaryOnly ? {scope: 'summary'} : {base, rounds:1, to, from};
      const data = await read('/api/gateio/readonly?' + new URLSearchParams(params));
      if (request !== liveRequest) return;
      if (!summaryOnly) $('live-status').textContent = data.configured ? '查询时间 ' + time(data.observedAt) + ' · 历史区间 ' + time(from * 1000) + ' 至 ' + time(to * 1000)
        : '展开「配置 API 密钥」添加 Gate.io 只读凭证。';
      if (data.configured) {
        showAccountBalance(data.balance.data, data.balance.ok ? '' : data.balance.error ?? '余额读取失败');
      } else {
        showAccountBalance(null, '配置 Gate.io API 密钥后读取余额。');
      }
      table($('gate-contract-specs-table'), ['合约', '每张币量', '最小张数', '步长（张）', '最小币量', '价格精度', '估算最低名义（USDT）'],
        data.specifications.map(({base, data: row, error}) => [base, num(row?.size), num(row?.min), num(row?.step),
          num(row?.baseMin), row?.tick, row ? num(row.baseMin * row.mark) : error]));
      const checks = {余额读取: data.balance, 仓位读取: data.positions, 委托读取: data.orders, 成交读取: data.fills};
      const log = Object.entries(checks).filter(([,result]) => result).map(([name, result]) =>
        [time(result.executedAt), name, result.ok ? '读取成功' : result.error]);
      if (data.keyScopes) {
        const checkedAt = time(data.keyScopes.executedAt);
        if (data.keyScopes.data?.length) {
          for (const scope of data.keyScopes.data) {
            log.push([checkedAt, scope.name, scope.readOnly === true ? '只读' : scope.readOnly === false ? '读写' : '未知']);
          }
        } else log.push([checkedAt, '密钥配置权限', data.keyScopes.error ?? '未能核实']);
      }
      table($('gate-log-rows'), ['执行时间', '项目', '状态'], log, '暂无操作记录');
      if (summaryOnly) return;
      if (!data.configured) {
        showPositions(undefined, base);
        contractPanel.hidden = true;
        return;
      }
      for (const spec of data.specifications) historyBases.add(spec.base);
      if (auto && !historyView && !data.positions.ok) {
        $('live-status').textContent = '持仓刷新失败，保留上次查询结果';
        return;
      }
      const selected = showPositions(data.positions, base);
      if (!selected) return;
      if (selected !== base) return switchContract(selected);
      if (auto && historyKey && (!data.fills.ok || !data.orders.ok || data.fills.data.fundingError)) {
        $('live-status').textContent += ' · 历史刷新不完整，保留上次明细';
        return;
      }
      if (data.fills.ok) liveCurve.show(base, from * 1000, to * 1000,
        data.fills.data.rows.map((row,index) => ({...row,index})), '区间内',undefined,auto);
      else liveCurve.reset('暂时无法读取实盘成交');
      const key = JSON.stringify([base,data.fills.data,data.orders.data]);
      if (auto && key === historyKey) return;
      historyKey = data.fills.ok && data.orders.ok && !data.fills.data.fundingError ? key : undefined;
      const expanded = new Set([...$('live-body').querySelectorAll('tr[data-round] [aria-expanded="true"]')]
        .map(b => b.closest('tr').dataset.round));
      const ordersOpen = $('live-body').querySelector('details')?.open;
      $('live-body').replaceChildren();
      renderFillHistory(data.fills,expanded);
      const orders = data.orders.data?.rows ?? [];
      const orderTable = liveTable('委托历史',
        ['时间', '合约', '委托编号', '张数', '成交均价 / 委托价', '委托状态', '策略'],
        orders.map(row => [time(row.time), row.contract, row.id, num(row.size), num(row.price),
          row.status, row.strategy ?? '未识别策略']), data.orders.error, true);
      if (ordersOpen) orderTable.parentElement.open = true;
      orderTable.querySelectorAll('tbody tr').forEach((row,index) => {
        row.dataset.orderId = orders[index].id;
      });


    } catch (err) {
      if (request === liveRequest) {
        $('live-status').textContent = err.message;
        if (!summaryOnly && !auto) liveCurve.reset('查询失败');
        showAccountBalance(null, '余额读取失败');
        const specs = $('gate-contract-specs-table');
        if (!specs.querySelector('table')) specs.textContent = '暂时无法读取合约规格';
      }
    } finally {
      livePending--;
    }
  }

  const biasSymbols = ['BTC','ZEC'];
  let rollingStarted = false;
  async function backtestRolling() {
    const run = $('rolling-run'), windowSelect = $('rolling-window'), period = $('rolling-period');
    if (run.disabled) return;
    rollingStarted = true;
    run.disabled = windowSelect.disabled = period.disabled = true;
    const target = $('rolling-results'), status = $('rolling-status');
    target.replaceChildren();
    const messages = [];
    const signed = n => (n>0?'+':'')+n.toFixed(3);
    const pct = n => n.toFixed(3)+'%';
    try {
      for (const base of biasSymbols) {
        status.textContent = '正在按时间滚动验证 '+base+'…';
        const params = new URLSearchParams({base,mode:'rolling',atr:period.value});
        if (windowSelect.value !== 'default') {
          const [days,train,stride] = windowSelect.value.split(',');
          Object.entries({days,train,stride}).forEach(([key,value])=>params.set(key,value));
        }
        let data;
        try { data = await read('/api/bias-backtest?'+params); }
        catch (e) { messages.push(base+' '+e.message); continue; }
        const {results,folds} = data;
        const heading = document.createElement('h3');
        heading.textContent = base+' · '+data.tf+' · 样本外 '+(data.days-data.training)+' 天 · '+folds.length+' 期';
        const range = document.createElement('p');
        range.className = 'note-line';
        range.textContent = time(folds[0].from)+' 至 '+time(folds.at(-1).to)+' · 每期乖离率 '+data.biasCount+' 组，ATR '+data.atrCount+' 组';
        const summary = document.createElement('div');
        summary.className = 'dashboard-table';
        const labels = {original:'原策略',bias:'动态乖离率',atr:'ATR'+data.period+' 移动止盈'};
        table(summary,['策略','净收益 (USDT)','收益率','收益差 (百分点)','最大回撤','回撤差 (百分点)','交易回合','止盈次数'],
          Object.entries(labels).map(([name,label])=>{
            const r=results[name], ref=results.original;
            return [label,signed(r.net),pct(r.pct),r===ref?'—':signed(r.pct-ref.pct),pct(r.dd),
              r===ref?'—':signed(r.dd-ref.dd),r.trades,r.exits];
          }));
        for (const tr of summary.querySelectorAll('tbody tr')) {
          for (const col of [3,5]) {
            const gain = Number(tr.cells[col].textContent)*(col===3?1:-1);
            if (gain) tr.cells[col].className = gain>0?'up':'down';
          }
        }
        const details = document.createElement('details');
        const title = document.createElement('summary');
        title.textContent = base+' 每期选参及盈亏（USDT）';
        const periods = document.createElement('div');
        periods.className = 'dashboard-table';
        table(periods,['训练起点','验证起点','验证终点','乖离率启动 % / 回撤百分点','ATR 启动 / 跟踪倍数','原策略','乖离率','ATR'],
          folds.map(f=>[time(f.trainFrom),time(f.from),time(f.to),f.bias.trigger+' / '+f.bias.retreat,
            f.atr.trigger+' / '+f.atr.retreat,signed(f.originalPnl),signed(f.biasPnl),signed(f.atrPnl)]));
        details.append(title,periods);
        target.append(heading,range,summary,details);
      }
      status.textContent = ['只统计样本外 · 差值相对原策略 · 回撤差为负表示回撤减小',...messages].join(' ｜ ');
    } finally {
      run.disabled = windowSelect.disabled = period.disabled = false;
    }
  }
  $('rolling-run').onclick = $('rolling-period').onchange = $('rolling-window').onchange = backtestRolling;
  let biasStarted = false;
  async function backtestBias(manual = false) {
    if ($('bias-run').disabled) return;
    biasStarted = true;
    const days = $('bias-days').value;
    const container = $('bias-results');
    const status = $('bias-status');
    container.replaceChildren();
    status.textContent = manual ? '正在复测指定参数…' : '正在对比原策略和动态止盈…';
    const controls = [...$('bias-research').querySelectorAll('button,input,select')];
    controls.forEach(el => el.disabled = true);
    const pct = v => v.toFixed(3)+'%';
    const delta = v => (v>0?'+':'')+v.toFixed(3);
    function section(parent,title,headers,rows) {
      const heading = document.createElement('h3');
      heading.textContent = title;
      const wrap = document.createElement('div');
      wrap.className = 'dashboard-table';
      table(wrap,headers,rows);
      parent.append(heading,wrap);
      return wrap;
    }
    try {
      const results = [], errors = [];
      for (const base of biasSymbols) {
        const params = new URLSearchParams({base,days});
        if (manual) {
          params.set('mode','manual');
          for (const key of [base+'T',base+'R']) params.set(key,$('bias-'+key).value);
        }
        try {
          results.push(await read('/api/bias-backtest?'+params));
        } catch (err) { errors.push(base+' '+err.message); }
      }
      status.textContent = [manual?'自定义参数':'按选参期净收益排名',...results.map(r => {
        const best = r.grid[0];
        return r.base+' '+r.days+' 天 · '+r.grid.length+' 组 · 启动 '+best.trigger+'% / 回撤 '+best.retreat+' 个百分点';
      }),...errors].join(' ｜ ');
      if (!results.length) return;
      for (const i of [1,2,0]) {
        const title = ['选参期','样本外验证','全期回测'][i];
        const wrap = section(container,title,
          ['品种','原收益率','止盈后收益率','收益差 (百分点)','原最大回撤','止盈后最大回撤','回撤差 (百分点)','回合数 (原 / 新)','止盈次数'],
          results.map(r => {
            const {baseline:a,dynamic:b} = r.periods[i];
            return [r.base+' '+r.tf,pct(a.pct),pct(b.pct),delta(b.pct-a.pct),pct(a.dd),pct(b.dd),
              delta(b.dd-a.dd),a.trades+' / '+b.trades,b.exits];
          }));
        for (const tr of wrap.querySelectorAll('tbody tr')) {
          for (const col of [3,6]) {
            const improvement = Number(tr.cells[col].textContent)*(col===3?1:-1);
            if (improvement) tr.cells[col].className = improvement>0?'up':'down';
          }
        }
      }
      for (const r of results) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = r.base+' · '+(r.base==='BTC'?'EMA80/100':'EMA25/30')+' · '+r.count+' 根 K 线 · '+
          time(r.periods[2].from)+' 至 '+time(r.periods[2].to)+' · 验证起点 '+time(r.periods[1].from);
        details.append(summary);
        section(details,'选参期明细',['排名','启动 (%)','回撤 (百分点)','净收益 (USDT)','最大回撤','回合数','止盈次数'],
          r.grid.map((v,i)=>[i+1,v.trigger,v.retreat,delta(v.net),pct(v.dd),v.trades,v.exits]));
        container.append(details);
      }
    } finally {
      controls.forEach(el => el.disabled = false);
    }
  }
  $('bias-run').onclick = () => backtestBias();
  $('bias-test').onclick = () => backtestBias(true);
  $('bias-days').onchange = () => backtestBias();
  async function strategies() {
    if (!rollingStarted) backtestRolling();
    if (!biasStarted) backtestBias();
    try {
      const data = await read('/api/strategies');
      table($('running-strategies'), ['合约', 'K 线周期', '当前模拟运行参数'], data.instances.map(r => [r.base, r.timeframe, r.parameters]));
      const select = $('report-history');
      const selected = select.value;
      select.replaceChildren(option('', '最新报告'), ...data.reports.map(r => option(r.generated_at, time(r.generated_at) + ' · v' + r.version)));
      select.value = selected;
      table($('saved-backtests'), ['时间', '来源', '合约', '周期', '策略', '参数', '收益'],
        data.backtests.map(r => [time(r.created_at), r.provider, r.symbol, r.timeframe, r.strategy,
          JSON.stringify(r.parameters), percent(r.metrics.totalReturn)]));
    } catch { $('running-strategies').textContent = '暂时无法读取策略信息'; }
  }
  $('paper-refresh').onclick = () => execution();
  $('live-refresh').onclick = () => { offset = end = 0; live(); };
  symbolSelect.onchange = () => switchContract(symbolSelect.value);
  for (const id of ['live-from', 'live-to']) $(id).onchange = $('live-refresh').onclick;


  return {show(id) {
    marketVisible = id === 'tab-market';
    tradingVisible = id === 'tab-spot-account';
    scheduleQuotes();
    if (marketVisible) refreshBoard();
    if (id === 'tab-perp') strategies();
    if (id === 'tab-spot-account') refreshExchange();
  }};
}
