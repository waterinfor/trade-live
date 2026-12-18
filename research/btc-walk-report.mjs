import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
const dir=new URL('../data/btc-walk/',import.meta.url);
const data=JSON.parse(readFileSync(new URL('walk.json',dir)));
const out=new URL('report/',dir);
mkdirSync(out,{recursive:true});
const list=data.strategies,f=(v,n=2)=>v==null?'—':v.toFixed(n);
const label=r=>(r.stats.h===.25?'15 分钟':r.stats.h===24?'日线':r.stats.h+' 小时')+(r.tuned?' · 寻优':' · 固定');
const save=(name,body)=>writeFileSync(new URL(name,out),body);
const csv=(name,rows)=>save(name+'.csv','\ufeff'+rows.map(row=>row.join(',')).join('\r\n')+'\r\n');
csv('逐笔成交',[['策略','时间 UTC+8','动作','带方向张数','成交价','手续费','累计净盈亏'],
  ...list.flatMap(r=>r.legs.map(l=>[label(r),l.t,l.action,l.lots,l.price,l.fee,l.net]))]);
csv('滚动验证',[['周期','训练起','训练止','入选参数','训练净额','训练回撤金额','训练回合','验证起','验证止','验证净额','验证回合','期末张数'],
  ...list.flatMap(r=>r.train.map((t,i)=>[label(r),t.from,t.to,t.param,t.net,t.dd,t.rounds,r.folds[i].from,r.folds[i].to,r.folds[i].net,r.folds[i].rounds,r.folds[i].held*10]))]);
csv('历史资金费',[['结算 UTC+8','费率小数','标记价','持多10张资金净收入'],
  ...JSON.parse(gunzipSync(readFileSync(new URL('inputs.json.gz',dir)))).funding.map(([t,r,m])=>[new Date((t+28800)*1000).toISOString().slice(0,16).replace('T',' '),r,m,-r*m*data.qty])]);
const cols=['策略','净额','收益率 %','回撤 %','回撤金额','平仓回合','成交笔数','盈利窗口','手续费','滑点','资金净额'];
const values=r=>{const s=r.stats;return [label(r),f(s.net),f(s.ret,4),f(s.ddPct,4),f(s.dd),s.rounds,s.orders,s.positive+'/12',f(s.fees),f(s.impact),f(s.fund)]};
csv('策略对比',[cols,...list.map(values)]);
const table=(head,rows)=>'<div class="wrap"><table><thead><tr>'+head.map(s=>'<th>'+s+'</th>').join('')+'</tr></thead><tbody>'+rows.map(row=>'<tr>'+row.map((s,i)=>'<td class="'+(i&&Number(s)<0?'loss':'')+'">'+s+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
const tuned=list.filter(r=>r.tuned);
const report=`<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>BTC 永续 | 滚动样本外验证</title>
<style>*{box-sizing:border-box}body{background:#f1f5f8;color:#152d47;font:15px/1.65 system-ui;margin:0 auto;max-width:1240px;padding:3vw 2vw}h1,h2,p{margin:.45em 0}h1{font-size:clamp(24px,3vw,36px)}h2{font-size:19px}small,p{color:#50677b}section{background:white;padding:1.3em;border-radius:14px;border:1px solid #d9e3ea;margin:16px 0}.wrap{overflow:auto}table{border-collapse:collapse;white-space:nowrap;width:100%;font-size:14px;font-variant-numeric:tabular-nums}th,td{text-align:right;padding:7px;border-bottom:1px solid #e3eaee}th:first-child,td:first-child{text-align:left}th{background:#f0f5f9}td:first-child{font-weight:600}tr:hover{background:#f4faf9}.loss{color:#b34136}strong{color:#006d60}select{font:inherit;padding:5px 15px;border:1px solid #b6c5d1;border-radius:6px;color:inherit;background:white}svg{width:100%;min-width:630px}output{display:block;font-variant-numeric:tabular-nums;font-size:14px}summary{cursor:pointer;padding:8px;color:#08675b}details{border-top:1px solid #e3eaee}</style>
<small>GATE &nbsp; / &nbsp; BTC_USDT &nbsp; / &nbsp; 360 天样本外验证</small>
<h1>BTC 长周期策略与 15 分钟基准</h1><p>${data.start} 至 ${data.end}（UTC+8）　每次 10 张 · 0.001 BTC　金额均为 USDT</p>
<section><h2>换周期改善了本期收益，滚动调参没有进一步改善</h2>
<p>固定组均采用 EMA 80/100 和 0.35% 缓冲。固定日线的净额最高，但只有 6 个平仓回合。寻优组中 8 小时收益最高，4 小时的回撤较小。</p>
${table(cols,list.map(values))}<p>按模拟盘每组 10,000 USDT 起始权益计算，固定手数，不复投。最大回撤按每 15 分钟收盘估值相对此前权益峰值计算。反手计平仓和开仓两笔，期末按市价估值。</p></section>
<section><h2>累计净盈亏　<select id="choice">${tuned.map(r=>'<option '+(r.stats.h===8?'selected':'')+'>'+label(r).split(' ·')[0]+'</option>').join('')}</select></h2>
<output id="read"></output><div class="wrap"><svg id="plot" viewBox="0 0 1100 355"></svg></div>
<small>移动指针查看各时点。图按小时展示，统计仍使用 15 分钟估值。竖线间隔 30 天。</small></section>
<section><h2>12 轮选参及下一窗口实际表现</h2><p>每轮用前 360 天的 560 组参数选出一组，按训练净额减去 0.5 倍回撤金额排序，至少平仓 6 回合。切换时沿用原持仓，到下一个周期收盘才判断是否交易。</p>
${tuned.map(r=>'<details '+(r.stats.h===8?'open':'')+'><summary>'+label(r)+'</summary>'+table(['验证起始','验证截止','参数','训练净额','训练回撤','验证净额','固定组净额','验证回合','期末张数'],r.train.map((t,i)=>[r.folds[i].from,r.folds[i].to,t.param,f(t.net),f(t.dd),f(r.folds[i].net),f(list[list.indexOf(r)-1].folds[i].net),r.folds[i].rounds,r.folds[i].held*10]))+'</details>').join('')}</section>
<section><h2>敏感性检验</h2>${table(['策略','原净额','滑点翻倍','仅按训练净额选参','最低 1 回合','最近 180 天独立净额','近 180 天回撤金额','近 180 天平仓回合'],list.map(r=>[label(r),f(r.stats.net),f(r.stress),f(r.alt),f(r.few),f(r.recent.net),f(r.recent.dd),r.recent.rounds]))}
<p>翻倍滑点保留原选参路径。最后三列从 2026/06/21 19:00 空仓重启，使用原有后六轮参数。不能与前六轮简单相加。</p></section>
<section><h2>复算口径与限制</h2>
<p>EMA 和 SMA 的快线取 10、20、30、40、60、80，慢线取 30、50、75、100、120、150、200，仅取快线短于慢线的组合。缓冲取 0、0.15%、0.25%、0.35%、0.50%、0.75%、1.00%、1.50%。每个信号取 800 根预热线及本根收盘。训练回撤按策略收盘和资金结算时点估值。</p>
<p>Gate 永续原生 K 线生成长周期信号，成交取同一时刻的 15 分钟收盘价并计入单边 0.03% 不利滑点，按成交额计单边 0.075% 手续费。资金费取 Gate 历史结算费率和对应 8 小时标记价格收盘值，先结算旧仓再交易。未模拟盘口、强平和执行延迟。资金费率为历史值，费用金额为估算。</p>
<p>15 分钟线由 Gate 分钟归档与原生数据拼接。2026/05/19 12:00 用同一时点 4 小时收盘补齐，05/27 19:45 用缺口前最近一分钟收盘补齐。各轮训练窗口重叠，已观察过这段历史，结果仅用于比较，不构成独立实盘验证。</p></section>
<script>
const rows=${JSON.stringify(list.map(r=>[0,...r.curve]))};
const $=s=>document.getElementById(s),colors=['#8092a5','#2563b0','#00836e'],names=['15 分钟','固定','寻优'];
function render(){
const j=$('choice').selectedIndex*2+1,v=[rows[0],rows[j],rows[j+1]],svg=$('plot'),n=v[0].length-1,x=i=>66+1000*i/n,y=q=>155-q*2.15;
let html='';
for(let z=-80;z<=60;z+=20)html+='<path stroke="'+(z?'#e2e9ef':'#91a4b6')+'" d="M66 '+y(z)+'h1000"/><text x="55" y="'+(y(z)+4)+'" text-anchor="end">'+z+'</text>';
const date=i=>new Date((${(1797591600-360*86400+28800)*1000}+i*3600000)).toISOString().slice(0,16).replace('T',' ');
for(let i=0;i<=n;i+=720)html+='<path stroke="#ebeff3" d="M'+x(i)+' 15v310"/><text text-anchor="middle" x="'+x(i)+'" y="350">'+date(i).slice(5,10)+'</text>';
v.forEach((a,k)=>html+='<path fill="none" stroke="'+colors[k]+'" stroke-width="1.8" d="'+a.map((q,i)=>(i?'L':'M')+x(i).toFixed(2)+' '+y(q).toFixed(2)).join('')+'"/>');
svg.innerHTML='<g font-size="13" fill="#47647b">'+html+'</g><path stroke="#23354a" id="guide"/>';
function show(i){$('guide').setAttribute('d','M'+x(i)+' 12v315');$('read').innerHTML=date(i)+'　'+v.map((a,k)=>'<b style="color:'+colors[k]+'">'+names[k]+' '+a[i].toFixed(2)+'</b>').join('　')}
svg.onpointermove=e=>show(Math.min(n,Math.max(0,Math.round(((e.clientX-svg.getBoundingClientRect().left)/svg.clientWidth*1100-66)/1000*n))));show(n)}
$('choice').onchange=render;render();
</script></html>`;
new Function(report.split('<script>')[1].split('</script>')[0]);
save('BTC-walk.html',report);
