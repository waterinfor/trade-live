import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
const dir=resolve(process.argv[2]??(existsSync('results.json')?'.':'data/btc-five'));
const input=readFileSync(join(dir,'results.json'),'utf8');
const {results,periods}=JSON.parse(input);
const f=(v,n=2)=>v.toFixed(n),pct=v=>f(v,3)+'%';
const num=v=>typeof v==='number'?f(v):String(v);
const grid=(header,rows)=>'<div class="scroll"><table><thead><tr>'+header.map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map((v,i)=>'<td class="'+(i&&num(v).startsWith('-')?'red':'')+'">'+num(v)+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
const summary=key=>grid(['周期','净盈亏','收益率','最大回撤','回撤率','平仓回合','成交笔数','资金费净额'],results.map(r=>{
 const s=key?r.groups[key]:r.full;
 return [r.name,s.net,pct(s.ret),s.dd,pct(s.ddPct),String(s.rounds),String(s.orders),s.fund];
}));
const types=['牛市','熊市','震荡'];
const names=results.map(r=>r.name);
const html=`<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BTC 永续 · 五年固定参数回测</title>
<style>
*{box-sizing:border-box}body{margin:0 auto;padding:26px 3%;max-width:1240px;background:#f2f5f8;color:#172e46;font:15px/1.65 system-ui;font-variant-numeric:tabular-nums}
header{background:#102b42;color:white;border-radius:15px;padding:28px}header div{color:#9fdbd2;font-size:13px;letter-spacing:.07em}header p{color:#d6e7f5;margin-bottom:0}
h1{font-size:clamp(24px,3vw,34px);margin:6px 0}section{border-radius:14px;background:white;border:1px solid #dde4eb;padding:20px;margin:16px 0}
h2{margin:0 0 12px;font-size:20px}h3{margin:18px 0 6px;font-size:16px}p,small{color:#526980}p{margin:9px 0}b{color:#006c60}
.scroll{overflow:auto}table{border-collapse:collapse;width:100%;white-space:nowrap;text-align:right}th,td{border-bottom:1px solid #e3e9ef;padding:8px 10px}th{background:#f2f6fa;font-weight:600;font-size:14px}td:first-child,th:first-child{text-align:left;font-weight:600}tr:hover{background:#f4faf8}.red{color:#b23936}
svg{width:100%;min-width:720px;display:block}select{font:inherit;color:inherit;padding:4px 8px;border:1px solid #bac8d7;border-radius:6px;background:white}summary{cursor:pointer;color:#106c65;font-weight:600;padding:8px 0}output{display:block;min-height:32px;font-size:14px}
@media print{section{break-inside:avoid}body{padding:0;font-size:12px}th,td{padding:5px}}
</style>
<header><div>GATE &nbsp; / &nbsp; BTC_USDT &nbsp; · &nbsp; 2021/12/18 19:00 — 2026/12/18 19:00 &nbsp; UTC+8</div>
<h1>BTC 永续的五年表现与行情分解</h1>
<p>EMA 80 / 100　·　突破缓冲 0.35%　·　固定 10 张（0.001 BTC）　·　各组初始权益 10,000 USDT</p></header>
<section><h2>五年合计</h2>
${summary('')}
<p><b>8 小时的五年净收益最高，回撤最小。</b>日线在五个周年区间均盈利，交易次数最少。15 分钟组虽有毛利润，但累计成交成本超过毛利润。</p>
<p>金额单位为 USDT。收益率不年化，最大回撤按 15 分钟收盘权益相对此前峰值计算。反手计两笔成交，一个平仓回合。</p></section>
<section><h2>累计净盈亏　<select id="range"><option>全部周期</option><option>仅看三个长周期</option></select></h2>
<output id="value"></output><div class="scroll"><svg viewBox="0 0 1100 382" id="graph" aria-label="五年累计净盈亏"></svg></div>
<small>移动指针逐日查看。背景绿色、粉色、灰色对应同期上涨、下跌、震荡的三个月区间。图按日采样，统计使用 15 分钟数据。</small></section>
<section><h2>按行情分解　<select id="filter"><option>同期涨跌幅 ±15%</option><option>同期涨跌幅 ±10%</option><option>同期涨跌幅 ±20%</option><option>事前 90 天涨跌幅 ±15%</option></select></h2>
<p>默认将五年分成 20 个连续、互不重叠的三个月区间，按 BTC 本段涨跌幅分类。事前分组则每天在 19:00 按过去 90 天涨跌幅确定下一天的类别。两种分类都不改变历史交易。</p>
${['','10','20','lag'].map((prefix,i)=>'<div class="case" '+(i?'hidden':'')+'>'+types.map(k=>'<h3>'+k+'　·　'+results[0].groups[prefix+k].days+' 天</h3>'+summary(prefix+k)).join('')+'</div>').join('')}
<p>同类时段的 15 分钟盈亏按时间顺序拼接，从 10,000 USDT 重新计算该类别的收益率和最大回撤。其他时段的盈亏被排除，因此分组回撤可能高于全期回撤。跨段持仓按当期价格变动分摊，成交次数归入发生时段。</p></section>
<section><h2>分年净盈亏</h2>
${grid(['周年区间（12 月 18 日起）',...names],Array.from({length:5},(_,i)=>[(2021+i)+' — '+(2022+i),...results.map(r=>r.groups['Y'+i].net)]))}
<details><summary>展开 20 个区间的行情和各策略净盈亏</summary>
${grid(['区间起始','区间截止','BTC 涨跌','分组',...names],periods.map((p,i)=>[p.from.slice(0,10),p.to.slice(0,10),f(p.move*100)+'%',p.kind,...results.map(r=>r.groups['Q'+i].net)]))}</details></section>
<section><h2>成本与压力测试</h2>
${grid(['周期','毛盈亏','手续费','滑点成本','资金费净额','净盈亏','滑点翻倍后净额'],results.map(r=>[r.name,r.full.gross,r.full.fees,r.full.slip,r.full.fund,r.full.net,r.stress.net]))}
<p>使用历史资金费率和对应 8 小时标记价格收盘值，先结算旧仓，再执行收盘信号。按成交额单边计费 0.075%，不利滑点单边 0.03%，压力测试为 0.06%。费用为模拟盘假设，未使用历史盘口。</p>
<h3>最大金额回撤区间</h3>
${grid(['周期','峰值时间','谷底时间','回撤金额','期末带方向张数'],results.map(r=>[r.name,r.peakAt,r.trough,r.full.dd,String(r.held)]))}</section>
<section><h2>复算说明</h2>
<p>Gate BTC_USDT 的原生 K 线和分钟归档用于信号生成，所有周期以同一时点的 15 分钟收盘价模拟成交。前段 4 小时行情由分钟收盘重建，日线初期采用可得的 761 根预热，之后最多 800 根。15 分钟归档 277 个收盘边界缺少末分钟，其中 14 个采用同一时刻的长周期价格，263 个沿用前值。跳过这些沿用前值的时点决策，交易结果不变。</p>
<p>五年连续运行，各周期初始空仓，期末持仓按收盘价估值。未建模强平、保证金限制、盘口深度、执行延迟和税费。已考察过部分近期历史，五年数据不完全独立于先前比较。回测不能保证未来结果。</p></section>
<script>
const d=${input},sel=id=>document.getElementById(id),colors=['#b84c36','#bf7603','#007e70','#445fc5'];
sel('filter').onchange=()=>document.querySelectorAll('.case').forEach((v,i)=>v.hidden=i!==sel('filter').selectedIndex);
function render(){
const svg=sel('graph'),small=sel('range').selectedIndex,n=d.prices.length-1,x=i=>72+1000*i/n,y=p=>small?320-2.38*p:122-.82*p;
let a='',j=0;
for(const q of d.periods){const fill={'牛市':'#e4f5ef','熊市':'#fbeae7','震荡':'#f1f3f7'}[q.kind];a+='<rect x="'+x(j)+'" y="15" width="'+(1000*q.days/n)+'" height="330" fill="'+fill+'"/>';j+=q.days}
for(let t=small?0:-250;t<=120;t+=small?20:50)a+='<path d="M72 '+y(t)+'h1000" stroke="'+(t?'#ccd7df':'#7b92a7')+'"/><text x="61" y="'+(y(t)+5)+'" text-anchor="end">'+t+'</text>';
for(let k=0;k<=5;k++){const i=d.periods.slice(0,4*k).reduce((s,p)=>s+p.days,0);a+='<text x="'+x(i)+'" y="369" text-anchor="middle">'+(2021+k)+'/12</text>'}
d.results.forEach((r,k)=>{if(k>=small)a+='<path stroke="'+colors[k]+'" stroke-width="2" fill="none" d="M72 '+y(0)+r.points.map((v,i)=>'L'+x(i+1).toFixed(2)+' '+y(v).toFixed(2)).join('')+'"/>'});
svg.innerHTML='<g fill="#4c6074" font-size="14">'+a+'</g><path stroke="#4a5e76" id="guide"/>';
function show(i){sel('guide').setAttribute('d','M'+x(i)+' 14v331');sel('value').innerHTML=new Date(Date.UTC(2021,11,18+i)).toISOString().slice(0,10)+'　BTC '+d.prices[i].toFixed(1)+'　'+d.results.map((r,k)=>k<small?'':'<b style="color:'+colors[k]+'">'+r.name+' '+(i?r.points[i-1]:0).toFixed(2)+'</b>').join('　')}
svg.onpointermove=e=>show(Math.max(0,Math.min(n,Math.round(((e.clientX-svg.getBoundingClientRect().left)/svg.clientWidth*1100-72)*n/1000))));show(n)}
sel('range').onchange=render;render();
</script></html>`;
new Function(html.split('<script>')[1].split('</script>')[0]);
writeFileSync(join(dir,'BTC-five-years.html'),html);

