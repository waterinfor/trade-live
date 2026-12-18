const colors = {B: '#00835c', S: '#d33850'};
const price = new Intl.NumberFormat('en-US', {maximumFractionDigits: 6});
const stamp = new Intl.DateTimeFormat('zh-CN', {month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false});

function svg(parent, tag, attrs, label) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  if (label != null) el.textContent = label;
  parent.append(el);
  return el;
}

export function tradeCurve(root, request, selectRows) {
  const header = root.querySelector('header');
  for (const [side, color] of Object.entries(colors)) {
    const legend = document.createElement('b');
    legend.style.color = color;
    legend.textContent = side === 'B' ? 'B 买入' : 'S 卖出';
    header.append(legend);
  }
  const plot = document.createElement('div');
  const status = document.createElement('output');
  const tools = document.createElement('div');
  tools.className = 'controls curve-tools';
  const legend = document.createElement('div');
  legend.className = 'controls';
  root.append(tools,plot, status);
  let controller, redraw, pendingIndex, reveal;
  let previousKey, snapshot;
  const markers = new Map();
  function locate(index) {
    const activate = markers.get(index);
    if (activate) activate();
    else {
      pendingIndex = index;
      reveal?.(index);
    }
  }
  new ResizeObserver(() => redraw?.()).observe(plot);

  function reset(message) {
    previousKey = snapshot = undefined;
    selectRows([]);
    controller?.abort();
    markers.clear();
    pendingIndex = undefined;
    redraw = null;
    reveal = null;
    tools.replaceChildren();
    plot.onwheel = plot.onpointerdown = plot.onpointermove = plot.onpointerup = plot.ondblclick = null;
    plot.replaceChildren();
    status.textContent = message;
  }

  async function show(base, from, to, rows, scope, strategy, auto = false, replay) {
    const fills = rows.filter(r => r.contract === base + '_USDT' && r.time >= from && r.time <= to &&
      Number(r.price) > 0 && Number(r.size)).sort((a,b) => a.time - b.time);
    // Only closed candles are plotted. Polling between closes need not recreate the SVG.
    const period = strategy === 'btc8h' ? 28800000 : strategy === 'btc6h' ? 21600000 : base === 'BTC' ? 900000 : 3600000;
    const backtests = replay?.events.filter(e=>e.time>=from && e.time<=to) ?? [];
    const key = JSON.stringify([base,scope,strategy,replay?.points.at(-1)[0],Math.ceil(from/period),Math.floor(to/period),
      fills.map(f => [f.id,f.index,f.time,f.size,f.price])]);
    if (auto && key === previousKey) return;
    const saved = auto ? snapshot?.() : undefined;
    reset('正在读取价格曲线…');
    previousKey = key;
    controller = new AbortController();
    const {signal} = controller;
    let points = [], interval = '', step = 900000, lines = [], buffer, hourlyUntil;
    try {
      const params = new URLSearchParams({view:'trades', base, from, to});
      if(root.id==='paper-curve') params.set('scope','paper');
      if (strategy) params.set('strategy',strategy);
      const series = await request('/api/market?' + params, {signal});
      points = series.points.filter(([t]) => t >= from && t <= to);
      ({step,lines = [],buffer,hourlyUntil} = series);
      interval = step === 900000 ? '15 分钟' : step/3600000 + ' 小时';
    } catch {
      if (signal.aborted) return;
    }
    if (signal.aborted) return;
    if (replay) {
      const sample = replay.points.filter(([t])=>t>=from && t<=to);
      if (sample.length) {
        const first=sample[0][0],last=sample.at(-1)[0];
        points=[...points.filter(([t])=>t<first),...sample,...points.filter(([t])=>t>last)];
        if (hourlyUntil>=first) hourlyUntil=points.filter(([t])=>t<first && t<=hourlyUntil).at(-1)?.[0];
        step=period;
        interval=step===900000?'15 分钟':'1 小时';
        lines=replay.lines;
        buffer=replay.buffer;
      }
    }
    if (!points.length || points.at(-1)[0] < Math.floor(to/period)*period) previousKey = undefined;
    const label = (points.length ? interval + '收盘价' : '暂无行情') + ' · ' + scope + ' ' + fills.length + ' 笔'
      + (backtests.length ? ' · 回测信号 '+backtests.length+' 次' : '')
      + (hourlyUntil ? ' · '+stamp.format(hourlyUntil)+' 及以前为小时收盘价' : '')
      + (points.length && points[0][0]>from+Math.max(step,3600000) ? ' · 行情仅从 '+stamp.format(points[0][0])+' 开始' : '')
      + (lines.length && points.some(p => p[2] == null) ? ' · 历史不足处不显示均线' : '');
    status.textContent = label;
    if (!points.length && !fills.length) return;
    const groups = new Map();
    for (const f of fills) {
      const side = f.size > 0 ? 'B' : 'S';
      const key = Math.floor(f.time / 60000) + side;
      if (!groups.has(key)) groups.set(key, {side, time:f.time, amount:0, value:0, fills:[]});
      const group = groups.get(key);
      group.amount += Math.abs(f.size);
      group.value += Math.abs(f.size) * f.price;
      group.fills.push(f);
    }
    let selected, start = from, end = to, drag;
    const full = to-from, minimum = Math.min(full,step*8);
    if (saved?.duration && saved.duration < full) {
      start = Math.max(from,Math.min(to-saved.duration,saved.start));
      end = start + saved.duration;
    }
    snapshot = () => ({start,duration:end-start < full ? end-start : null,
      checks:[...legend.querySelectorAll('input')].map(input => input.checked)});
    function view(left, duration) {
      start = Math.max(from,Math.min(to-duration,left));
      end = start + duration;
      redraw();
    }
    function zoom(scale, anchor = .5) {
      const duration = Math.max(minimum,Math.min(full,(end-start)*scale));
      view(start + anchor*(end-start-duration),duration);
    }
    reveal = index => {
      const group = [...groups.values()].find(g => g.fills.some(f => f.index === index));
      if (group) view(group.time-(end-start)/2,end-start);
    };
    function button(text,title,action) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn';
      b.textContent = text;
      b.title = title;
      b.setAttribute('aria-label',title);
      b.onclick = action;
      tools.append(b);
      return b;
    }
    legend.replaceChildren();
    tools.append(legend);
    const tracks = [{name:'收盘价',color:'#3182ed',read:p=>p[1]}];
    function toggle(name,color,checked) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = saved?.checks[legend.querySelectorAll('input').length] ?? checked;
      input.onchange = () => redraw();
      label.style.color = input.style.accentColor = color;
      label.append(input,name);
      legend.append(label);
      return input;
    }
    const close = document.createElement('b');
    close.style.color = tracks[0].color;
    close.textContent = '收盘价';
    legend.append(close);
    lines.forEach((name,i) => {
      const color = i ? '#9150d4' : '#cc7500';
      tracks.push({name,color,read:p=>p[i+2],control:toggle(name,color,true)});
    });
    if (buffer) {
      const control = toggle('突破带 ±'+price.format(buffer*100)+'%','#617b90',false);
      for (const sign of [-1,1]) tracks.push({control,color:'#7891a7',dash:true,name:sign>0?'上轨':'下轨',
        read:p => p[2] == null ? null : p[2]*(1+sign*buffer)});
    }
    const actual = replay && toggle('● 模拟成交','#60758c',true);
    const simulated = replay && toggle('▲ 回测买 / ▼ 回测卖','#8051c2',true);
    const minus = button('−','缩小',()=>zoom(2));
    const plus = button('＋','放大',()=>zoom(.5));
    const resetView = () => view(from,full);
    const all = button('复位','恢复完整时间范围',resetView);
    plot.title = '滚轮缩放 · 放大后拖动平移 · 双击复位';
    plot.onwheel = event => {
      if (event.ctrlKey || !event.deltaY || (event.deltaY>0 && start===from && end===to)) return;
      event.preventDefault();
      const ratio = (event.clientX-plot.getBoundingClientRect().left-16)/(plot.clientWidth-108);
      zoom(event.deltaY<0 ? .8 : 1.25,Math.max(0,Math.min(1,ratio)));
    };
    plot.ondblclick = resetView;
    plot.onpointerdown = e => {
      if (e.button || end-start >= full || e.target.closest('g')) return;
      drag = {x:e.clientX,start,duration:end-start};
      plot.setPointerCapture(e.pointerId);
    };
    plot.onpointerup = plot.onlostpointercapture = () => { drag = null; };
    plot.onpointermove = e => {
      if (drag) view(drag.start-(e.clientX-drag.x)*drag.duration/(plot.clientWidth-108),drag.duration);
    };
    redraw = () => {
      const width = plot.clientWidth;
      if (width < 150) return;
      markers.clear();
      plot.replaceChildren();
      minus.disabled = all.disabled = end-start >= full;
      plus.disabled = end-start <= minimum;
      plot.style.cursor = all.disabled ? 'auto' : 'grab';
      const visible = points.filter(([t]) => t>=start && t<=end);
      const signals = simulated?.checked ? backtests.filter(e=>e.time>=start && e.time<=end) : [];
      const trades = actual && !actual.checked ? [] : [...groups.values()].filter(g => g.time>=start && g.time<=end);
      const active = tracks.filter(t => !t.control || t.control.checked);
      const prices = visible.flatMap(p => active.map(t => t.read(p))).filter(Number.isFinite);
      prices.push(...signals.map(e=>e.price));
      prices.push(...trades.map(g => g.value/g.amount));
      const summary = () => chart.querySelector('[aria-pressed="true"]')?.getAttribute('aria-label') ?? label;
      status.textContent = label;
      if (!prices.length) {
        status.textContent = '当前范围暂无数据，可缩小或复位';
        return;
      }
      const low = prices.reduce((a,b)=>Math.min(a,b)), high = prices.reduce((a,b)=>Math.max(a,b));
      const span = high-low || high*.01;
      const chart = svg(plot, 'svg', {width, height:270, role:'group', 'aria-label':base + ' / USDT ' + label});
      const x = t => 16 + (t - start) / (end - start) * (width - 108);
      const y = p => 132 - (p - (high + low) / 2) / span * 162;
      const text = {fill:'currentColor', opacity:.72, 'font-size':11};
      for (let i=0; i<=4; i++) {
        const p = (high + low) / 2 + span * (.5 - i/4);
        svg(chart,'line',{x1:16,x2:width-87,y1:y(p),y2:y(p),stroke:'currentColor',opacity:.12});
        svg(chart,'text',{...text,x:width-3,y:y(p)+4,'text-anchor':'end'},price.format(+p.toPrecision(6)));
      }
      const ticks = Math.max(1, Math.floor((width-100)/125));
      for (let i=0; i<=ticks; i++) {
        const t = start + (end-start)*i/ticks;
        svg(chart,'text',{...text,x:x(t),y:263,'text-anchor':i ? 'middle':'start'},stamp.format(t));
      }
      for (const track of active) {
        let d = '', prev;
        for (const point of visible) {
          const value = track.read(point);
          if (!Number.isFinite(value)) continue;
          const expected = point[0]<=hourlyUntil ? 3600000 : step;
          d += (point[0]-prev === expected ? 'L':'M')+x(point[0])+','+y(value);
          prev = point[0];
        }
        if (d) svg(chart,'path',{d,fill:'none',stroke:track.color,'stroke-width':track.dash?1.2:1.8,
          'stroke-dasharray':track.dash?'5 4':'none','stroke-linejoin':'round'});
      }
      const placed = [];
      const guide = svg(chart,'line',{y1:30,y2:230,stroke:'currentColor',opacity:.4,
        'stroke-dasharray':'3 4','pointer-events':'none',visibility:'hidden'});
      chart.onpointerleave = () => {
        guide.setAttribute('visibility','hidden');
        status.textContent = summary();
      };
      chart.onpointermove = e => {
        if (drag || e.target.closest('g') || !visible.length) {
          guide.setAttribute('visibility','hidden');
          return;
        }
        const px = e.clientX - chart.getBoundingClientRect().left;
        const t = start + (px-16)/(width-108)*(end-start);
        const p = visible.reduce((a,b) => Math.abs(a[0]-t)<=Math.abs(b[0]-t) ? a : b);
        if (Math.abs(p[0]-t)>(p[0]<=hourlyUntil ? 3600000 : step)) return chart.onpointerleave();
        guide.setAttribute('x1',x(p[0]));
        guide.setAttribute('x2',x(p[0]));
        guide.setAttribute('visibility','visible');
        status.textContent = [stamp.format(p[0]),...active.map(track => {
          const n = track.read(p);
          return track.name+' '+(Number.isFinite(n) ? price.format(n) : '—');
        })].join(' · ');
      };
      for (const e of signals) {
        const buy=e.to>e.from, cx=x(e.time), cy=y(e.price), d=buy?1:-1;
        const color=buy?'#087fa6':'#943dc2';
        const action=(e.from ? (e.from>0?'平多 ':'平空 ')+Math.abs(e.from)+' 张' : '')+
          (e.from && e.to?' / ':'')+(e.to ? (e.to>0?'开多 ':'开空 ')+Math.abs(e.to)+' 张' : '');
        const description='回测 · '+stamp.format(e.time)+(buy?' 买入 · ':' 卖出 · ')+action+
          ' @ '+price.format(e.price)+(e.pnl==null?'':' · 本回合净盈亏 '+e.pnl.toFixed(6)+' USDT');
        const mark=svg(chart,'g',{role:'button',tabindex:0,'aria-label':description});
        svg(mark,'path',{d:'M'+cx+','+(cy+3*d)+'l-6,'+(11*d)+'h12Z',fill:color,stroke:'white','stroke-width':1});
        svg(mark,'title',{},description);
        mark.onpointerenter=mark.onfocus=()=>{status.textContent=description;};
        mark.onpointerleave=mark.onblur=()=>{status.textContent=summary();};
        mark.onclick=()=>{
          const span=Math.min(end-start,step*64);
          view(e.time-span/2,span);
          status.textContent=description;
        };
        mark.onkeydown=ev=>{if(ev.key==='Enter'||ev.key===' '){ev.preventDefault();mark.onclick();}};
      }
      for (const g of trades) {
        const avg = g.value / g.amount;
        const cx = x(g.time), cy = y(avg), dir = g.side === 'B' ? 1 : -1;
        let my = cy + dir*21;
        while (placed.some(p => Math.hypot(cx-p.x,my-p.y)<23) && my>35 && my<220) my += dir*24;
        placed.push({x:cx,y:my});
        const description = (replay?'实际模拟 · ':'') + stamp.format(g.time) + (dir>0 ? ' 买入 ' : ' 卖出 ') + price.format(g.amount) +
          ' 张 · 均价 ' + price.format(avg) + ' USDT · ' + g.fills.length + ' 笔';
        const marker = svg(chart,'g',{tabindex:0,role:'button','aria-label':description,'aria-pressed':selected === g});
        const color = colors[g.side];
        svg(marker,'line',{x1:cx,x2:cx,y1:cy,y2:my,stroke:color,'stroke-width':1.5});
        svg(marker,'circle',{cx,cy,r:3,fill:color});
        svg(marker,'circle',{cx,cy:my,r:11,fill:color,stroke:'white','stroke-width':1.5});
        svg(marker,'text',{x:cx,y:my+4,fill:'white','text-anchor':'middle','font-size':12,'font-weight':700},g.side);
        marker.onpointerenter = marker.onfocus = () => { status.textContent = description; };
        marker.onpointerleave = marker.onblur = () => {
          status.textContent = summary();
        };
        function activate(fromRow) {
          selected = !fromRow && selected === g ? null : g;
          chart.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
          marker.setAttribute('aria-pressed', String(!!selected));
          status.textContent = selected ? description : label;
          selectRows(selected ? g.fills : [], color, !fromRow);
          if (fromRow) {
            marker.focus({preventScroll:true});
            root.scrollIntoView({block:'center', inline:'nearest'});
          }
        }
        for (const fill of g.fills) markers.set(fill.index, () => activate(true));
        marker.onclick = () => activate(false);
        marker.onkeydown = event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            marker.onclick();
          }
        };
      }
      status.textContent = summary();
      if (markers.has(pendingIndex)) {
        const index = pendingIndex;
        pendingIndex = undefined;
        locate(index);
      }
    };
    redraw();
  }
  return {show,reset,locate};
}
