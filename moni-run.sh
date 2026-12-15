#!/bin/bash
set -u
umask 077
cd "$(dirname "$0")" || exit 1
export TRADE_LIVE_DB="$PWD/data/signals.sqlite"
exec 9>data/run.lock
flock -n 9 || exit 0
rc=0
for strategy in btc15 zec1h eth1h sol1h xrp1h btc6h; do
  if [ "$strategy" = btc15 ] || [ "$strategy" = btc6h ]; then
    args=(demos/btc15-paper.mjs "$strategy")
  else
    base=${strategy%1h}
    args=(demos/zec1h-paper.mjs "${base^^}")
  fi
  if ! ./bin/node "${args[@]}" || ! ./bin/node execution/worker.mjs --source "$TRADE_LIVE_DB" --state "$PWD/data" --strategy "$strategy"; then
    echo "$(date -Is) $strategy failed" >&2
    rc=1
  fi
done
exit "$rc"
