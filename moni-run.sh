#!/bin/bash
set -uo pipefail
umask 077
cd "$(dirname "$0")" || exit 1
export TRADE_LIVE_DB="$PWD/data/signals.sqlite"
strategies=(btc15 zec1h eth1h sol1h xrp1h btc6h)
publish=false
case "${1:-}" in
  --publish) publish=true ;;
  '') ;;
  *) echo "usage: $0 [--publish]" >&2; exit 2 ;;
esac

# Maintenance still takes an exclusive lock. Minute ticks may overlap.
mkdir -p data/parallel || exit 1
exec 9>data/run.lock || exit 1
flock -s -n 9 || exit 1

publish_result() (
  # Serialize only the log snapshot, never network I/O or order processing.
  exec 7>data/parallel/publish.lock || exit 1
  flock -w 5 7 || exit 1
  local file snapshot=data/parallel/latest.next
  : >"$snapshot" || exit 1
  for file in "${strategies[@]}"; do
    if [[ -f data/parallel/$file.log ]]; then
      cat "data/parallel/$file.log" >>"$snapshot" || exit 1
    fi
  done
  mv -f "$snapshot" data/latest.log || exit 1
  cat "$1" >>"../live-review/signals-$(date +%F).log"
)

run_strategy() (
  local strategy=$1 path=data/parallel/$1 rc=0 phase=signal args base
  exec 8>"$path.lock" || exit 1
  flock -n -E 75 8 || {
    rc=$?
    if [[ $rc == 75 ]]; then
      echo "$(date -Is) $strategy still running, skipped overlapping tick" >&2
      exit 0
    fi
    exit "$rc"
  }
  if [ "$strategy" = btc15 ] || [ "$strategy" = btc6h ]; then
    args=(demos/btc15-paper.mjs "$strategy")
  else
    base=${strategy%1h}
    args=(demos/zec1h-paper.mjs "${base^^}")
  fi
  {
    echo "$(date -Ins) $strategy start"
    timeout -k 5s 100s ./bin/node "${args[@]}" || rc=$?
    if (( rc == 0 )); then
      phase=execution
      timeout -k 5s 45s ./bin/node execution/worker.mjs \
        --source "$TRADE_LIVE_DB" --state "$PWD/data" --strategy "$strategy" || rc=$?
    fi
    if (( rc != 0 )); then
      echo "$(date -Ins) $strategy failed phase=$phase rc=$rc"
    else
      echo "$(date -Ins) $strategy done"
    fi
  } >"$path.next" 2>&1 || exit 1
  mv -f "$path.next" "$path.log" || exit 1
  if $publish; then
    publish_result "$path.log" || exit 1
  else
    cat "$path.log"
  fi
  exit "$rc"
)

pids=()
for strategy in "${strategies[@]}"; do
  run_strategy "$strategy" &
  pids+=("$!")
done
rc=0
for pid in "${pids[@]}"; do
  wait "$pid" || rc=1
done
exit "$rc"
