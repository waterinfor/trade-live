import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const dir=new URL('../../data/stops-1218/',import.meta.url);
const get=file=>JSON.parse(readFileSync(new URL(file+'.json',dir)));
const raw=get('curves'),d=get('grid'),outage=get('outages');
const coins=['BTC','ZEC','SOL'],curves={};
const grid=d.filter(x=>x.days===90&&!x.offset);
for(const r of grid){
 const name=r.coin+'-'+r.stopPct;
 const curve=raw[name];
 assert.equal(curve.length,8640);
 assert.ok(Math.abs(curve.at(-1)-r.actualNet)<1e-7);
 assert.ok(r.stops<=r.trades&&r.dd>=0&&Number.isFinite(r.stressNet));
 // Compress differences to the base case, retaining every 15-minute observation.
 const ref=raw[r.coin+'-0'];
 let prev=0;
 const v=[];
 for(let j=0;j<curve.length;j++){
  const x=Math.round((curve[j]-(r.stopPct?ref[j]:0))*1e6);
  if(x!==prev)v.push(j,x-prev);
  prev=x;
 }
 curves[name]=v;
}
const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>三品种保护止损回测 · 2026-12-18</title>
<style>
*{box-sizing:border-box}body{background:#f2f5f6;color:#182f43;font:15px/1.65 system-ui,"Microsoft YaHei",sans-serif;margin:0;font-variant-numeric:tabular-nums}
main{max-width:1130px;margin:auto;padding:28px 20px 60px}header{background:#12334c;padding:30px;color:#fff;border-radius:14px}header div{color:#81ded4;letter-spacing:1px}h1{font-size:30px;margin:6px 0}header p{color:#d6e8f1;margin:7px 0}
h2{font-size:20px;margin:0 0 10px}p{margin:8px 0}section{margin-top:16px;padding:22px;background:white;border:1px solid #dae4e9;border-radius:14px}
button,select{font:inherit;color:#173950;border:1px solid #bdd1da;padding:6px 12px;background:white;border-radius:7px;cursor:pointer}select{margin-left:8px;font-weight:600}button:hover{background:#e4f4f1}
.flex{display:flex;flex-wrap:wrap;align-items:center;gap:12px}label{font-weight:650}.scroll{overflow:auto}table{border-collapse:collapse;white-space:nowrap;width:100%;font-size:14px}
td,th{border-bottom:1px solid #e6edf0;text-align:right;padding:9px}td:first-child,th:first-child{text-align:left}th{color:#566f80;background:#f4f8fa;font-weight:500}
small,.sub{color:#536c7d;font-size:13px}strong{color:#066e68}.neg{color:#ad4834}.note{background:#fff4df;padding:12px 15px;margin-top:12px;border-left:3px solid #cc9230}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(172px,1fr));gap:12px;margin-top:12px}.stats div{padding:14px;background:#f2f7f9;border-radius:9px}
.stats b{font-size:23px;display:block}svg{display:block;width:100%;min-width:630px}a{color:#086968}
@media(max-width:600px){section,header{padding:15px}main{padding:10px}h1{font-size:23px}}
</style><main>
<header><div>GATE &nbsp; / &nbsp; USDT 永续合约 &nbsp; · &nbsp; 离线研究</div><h1>BTC、ZEC、SOL 保护止损距离</h1>
<p>2026-09-19 19:00 至 2026-12-18 19:00（北京时间） · 90 天</p>
<p>主方案为 BTC 2%、ZEC 5.5%、SOL 3%。BTC 与 SOL 样本中的触发很少。ZEC 4% 能更早限制单笔损失，但历史组合回撤更大。</p></header>
<section><h2>调整开仓均价的反向距离</h2><div class="flex" id="controls"></div>
<p class="sub">所有操作只在浏览器本地切换预先算好的结果。选择 0 表示仅保留原均线退出策略。</p></section>
<section><h2>实盘手数下的组合压力测试</h2>
<p>固定 BTC 0.001、ZEC 0.20、SOL 0.5 币。合并同一时点净盈亏，金额单位为 USDT。</p>
<div class="stats" id="stats"></div><div class="scroll"><svg id="fig" viewBox="0 0 960 270" role="img" aria-label="按实盘手数计算的组合累计净盈亏"></svg></div>
<div class="sub"><b style="color:#75879a">┅ 无保护止损</b>　<b style="color:#007e74">━━ 当前选择</b>　图按两小时抽样，数值按每 15 分钟计算。</div>
<div class="note">没有模拟保证金不足、强平或资金限制。若可承受损失小于表中回撤，不能据此推断账户能坚持到期末。止损单也无法保证在触发价成交。</div></section>
<section><h2>各品种的收益、回撤与交易次数</h2>
<p class="sub">为了比较策略，每个品种单独以 100 USDT 起步，每次固定 100 USDT 名义仓位。左边为无保护止损，右边为所选距离。回撤为正数，越小越好。</p>
<div class="scroll" id="main"></div><h2 style="margin-top:24px">按实际手数复算</h2><div class="scroll" id="cash"></div></section>
<section><h2>稳定性检查</h2><div id="check" class="scroll"></div>
<p class="sub">各窗口独立空仓起步。前 60 天用于观察距离，后 30 天用于检查。180 天回放用小时线，受数据长度限制，BTC 不做这项比较。高滑点情景将普通滑点调至 0.08%，止损滑点调至 0.30%。</p></section>
<section><h2>如果云端在原定退出时停机 4 小时</h2><div class="scroll" id="shock"></div>
<p class="sub">逐笔延迟基准策略的平仓时间，期间交易所保护单持续有效，止损按 0.30% 滑点。排除期末模拟平仓和剩余历史不足 4 小时的样本。只比较单笔尾部风险，样本可能重叠，不累计收益。</p></section>
<section><h2>如何理解候选距离</h2>
<p>前 60 天按无保护止损时每笔持仓相对开仓均价的最大不利波动计算，第 95 百分位依次为 1.47%、3.72%、2.41%，对应 76、100、19 个回合。向上取整数得到 2%、4%、3%。</p>
<p>结合三品种同步回撤，额外测试了更宽的 ZEC 距离。5.5% 处于 5.25% 至 6% 的相近区间，较少干预原策略，但单笔保护弱于 4%。这项选择用到了完整样本，仍需前向验证。SOL 的 3% 在 180 天内没有触发，无法用正常行情证明其有效。</p>
<h2 style="margin-top:22px">执行与数据口径</h2>
<ul><li>BTC 15 分钟 EMA 80/100，ZEC 小时 EMA 25/30，缓冲均为 0.35%。SOL 小时 EMA 35/250，缓冲 0.50%。按实盘滚动窗口预热 800、300、2,000 根。</li>
<li>收盘生成信号，次根开盘成交。标记价低点或高点触及固定止损即市价退出，跳空取更不利开盘价。止损后转为空仓，等待新的有效突破。反手先平再开，完整开平为一个回合，期末按收盘模拟平仓。</li>
<li>单边手续费 0.075%，普通和止损基准滑点均为 0.03%，按历史费率和结算时标记价近似计算资金费。正常窗口用 15 分钟标记价收盘及成交节点估算回撤，不能还原逐笔价格或盘口深度。</li>
<li>数据来自 Gate USDT 永续公开成交价、标记价及历史资金费。所有距离均为价格百分比，不是保证金收益率。历史回放不构成止损效果承诺。</li></ul>
<a href="https://www.gate.com/zh/help/futures/questions/38108/about-tp-sl">Gate 止盈止损说明</a></section></main>
<script>
const data=${JSON.stringify(d)},events=${JSON.stringify(outage)},series=${JSON.stringify(curves)};
const coins=['BTC','ZEC','SOL'],el=id=>document.getElementById(id),fmt=x=>x.toFixed(2),pct=x=>fmt(x)+'%';
const row=(c,v,n=90,o=0)=>data.find(x=>x.coin===c&&x.stopPct===v&&x.days===n&&x.offset===o);
function table(id,headers,rows){el(id).innerHTML='<table><thead><tr>'+headers.map(x=>'<th>'+x+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(x=>'<td>'+x+'</td>').join('')+'</tr>').join('')+'</tbody></table>'}
function stats(stops){
 const path=new Float64Array(8640);
 coins.forEach((c,k)=>{for(const s of stops[k]?[0,stops[k]]:[0]){
  const changes=series[c+'-'+s];let y=0,j=0;
  for(let i=0;i<path.length;i++){if(changes[j]===i){y+=changes[j+1];j+=2}path[i]+=y/1e6}
 }});
 let peak=0,dd=0,low=0;for(const y of path){peak=Math.max(peak,y);dd=Math.max(dd,peak-y);low=Math.min(low,y)}
 return {path,net:path.at(-1),dd,low};
}
const init=stats([0,0,0]);
function chart(cur){
 const paths=[init.path,cur.path],lo=Math.floor(Math.min(...paths[0],...paths[1],0)/20)*20,hi=Math.ceil(Math.max(...paths[0],...paths[1],0)/20)*20;
 const x=i=>60+876*i/8639,y=v=>225-202*(v-lo)/(hi-lo||1);
 let out='';
 for(let i=0;i<=5;i++){const v=lo+(hi-lo)*i/5;out+='<path stroke="#dce4eb" d="M60 '+y(v)+'H936"/><text x="52" y="'+(y(v)+5)+'" text-anchor="end">'+v.toFixed(0)+'</text>'}
 out+='<path stroke="#7c909b" d="M60 '+y(0)+'H936"/>';
 for(let i=0;i<=6;i++)out+='<text y="251" text-anchor="middle" x="'+x(8639*i/6)+'">'+['09/19','10/04','10/19','11/03','11/18','12/03','12/18'][i]+'</text>';
 paths.forEach((p,k)=>{let pts='';for(let i=7;i<p.length;i+=8)pts+=x(i).toFixed(2)+','+y(p[i]).toFixed(2)+' ';out+='<polyline fill="none" stroke="'+(k?'#007e74':'#75879a')+'" stroke-width="'+(k?2:3)+'" stroke-dasharray="'+(k?'none':'5 3')+'" points="'+pts+'"/>'});
 el('fig').innerHTML='<g font-family="system-ui" font-size="12" fill="#536c7d">'+out+'</g>';
}
function update(){
 const stops=coins.map(c=>+el(c).value),current=stats(stops);
 el('stats').innerHTML=['净盈亏','最大回撤','相对起点最低盈亏'].map((label,i)=>{const k=['net','dd','low'][i];return '<div>'+label+'<b>'+fmt(current[k])+'</b><small>无保护止损　'+fmt(init[k])+'</small></div>'}).join('');
 chart(current);
 const main=[],cash=[],check=[],shock=[];
 coins.forEach((c,i)=>{
  const v=stops[i],r=row(c,v),b=row(c,0);
  const pair=(a,b,f=pct)=>f(a)+' → '+f(b);
  const delta=(k,f=pct)=>pair(b[k],r[k],f);
  main.push([c,delta('net'),delta('dd'),delta('trades',String),r.stops,delta('worst')]);
  cash.push([c,delta('actualNet',fmt),delta('actualDD',fmt),delta('actualWorst',fmt)]);
  const test=(n,o)=>pair(row(c,0,n,o).net,row(c,v,n,o).net);
  check.push([c,test(60,30),test(30,0),c==='BTC'?'—':test(180,0),delta('stressNet')]);
  const e=s=>events.find(a=>a.coin===c&&a.stopPct===s),ev=e(v);
  shock.push([c,ev.n,pair(e(0).worst,ev.worst),ev.hits,ev.better,ev.worse]);
 });
 table('main',['品种','净收益率','最大回撤','交易回合','止损次数','最差单笔'],main);
 table('cash',['品种','净盈亏 USDT','最大回撤 USDT','最差单笔 USDT'],cash);
 table('check',['品种','前 60 天收益','后 30 天收益','180 天收益','高滑点 90 天收益'],check);
 table('shock',['品种','样本数','最差单笔收益','止损触发','损益改善','损益变差'],shock);
}
for(const c of coins){const label=document.createElement('label');label.textContent=c;const sel=document.createElement('select');sel.id=c;
for(const r of data.filter(r=>r.coin===c&&r.days===90&&!r.offset))sel.add(new Option(r.stopPct?r.stopPct+'%':'0 · 关闭',r.stopPct));
label.append(sel);el('controls').append(label);sel.onchange=update;}
function preset(v){coins.forEach((c,k)=>el(c).value=v[k]);update()}
for(const [title,v] of [['组合候选',[2,5.5,3]],['单品种候选',[2,4,3]],['全部关闭',[0,0,0]]]){
 const b=document.createElement('button');b.textContent=title;b.onclick=()=>preset(v);el('controls').append(b);
}
preset([2,5.5,3]);
</script></html>`;
writeFileSync(new URL('stop-review.html',dir),html);
