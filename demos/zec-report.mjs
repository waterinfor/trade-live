import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
let cached, pending, retryAt = 0;
export async function readZecReport() {
  if (pending) return pending;
  if (Date.now()<retryAt) return cached;
  pending=(async()=>{
    try {
      const host=process.env.TRADE_ZEC_SSH_HOST;
      const user=process.env.TRADE_ZEC_RUN_USER;
      if (!host || !/^[\w.@][\w.@-]*$/.test(host) || (user && !/^[a-z_][a-z0-9_-]*$/.test(user)))
        throw Error('Invalid report source');
      const command='cat "$HOME/gate-io/moni-trade/zec-bias-paper/status.json"';
      const {stdout}=await exec(process.env.TRADE_ZEC_SSH_BIN || 'ssh',
        ['-T','-o','BatchMode=yes','-o','ConnectTimeout=6',host,
          user ? `runuser -u ${user} -- sh -c '${command}'` : command],
        {windowsHide:true,timeout:10000,maxBuffer:32768,cwd:process.env.TRADE_ZEC_SSH_CWD});
      const report=JSON.parse(stdout);
      if (!report.training?.rule || !report.original || !report.bias || !report.observed) throw Error('Missing report');
      cached={report};
      retryAt=Date.now()+55000;
    } catch {
      cached={report:cached?.report,error:'线上同步失败'};
      retryAt=Date.now()+30000;
    } finally { pending=null; }
    return cached;
  })();
  return pending;
}
