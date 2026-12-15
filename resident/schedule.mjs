import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

export function nextRun(now, offset) {
  return Math.floor((now-offset)/60000)*60000+60000+offset;
}

export function closedBar(now, step) {
  return Math.floor(now/step)*step-step;
}

export function guard(row, step, enabled, now = Date.now()) {
  if (!enabled || !row || !Number.isFinite(row.quantity) || row.bar_time !== closedBar(now,step))
    throw Error('Disabled or stale signal');
}

// A completed cycle feeds the watchdog. Never heartbeat from a hung task.
export async function runLoop(offset, cycle, immediate) {
  const stop = new AbortController();
  for (const signal of ['SIGTERM','SIGINT']) process.once(signal,()=>stop.abort());
  const pulse = () => {
    if (process.env.WATCHDOG_USEC) execFileSync('/usr/bin/systemd-notify',['WATCHDOG=1'],{timeout:3000});
  };
  pulse();
  while (!stop.signal.aborted) {
    const now = Date.now();
    const due = immediate ? now : nextRun(now,offset);
    immediate = false;
    while (!stop.signal.aborted && Date.now()<due) {
      await sleep(Math.min(20000,Math.max(1,due-Date.now())),null,{signal:stop.signal})
        .catch(e=>{ if(e.name!=='AbortError') throw e; });
      if (due-Date.now()>500) pulse();
    }
    if (stop.signal.aborted) break;
    const kill = setTimeout(()=>process.exit(124),90000);
    try { await cycle(stop.signal); }
    finally { clearTimeout(kill); }
    pulse();
  }
}
