#!/bin/sh
# Restart a runsv-supervised chat-bridge after `make install` swapped the binary.
#
# Called with the path of the installed binary ($1). It sends TERM to every
# process whose command line contains that path and whose direct parent
# command (ps -o comm=) is runsv: runsv then restarts the service with the new
# binary. Instances started manually, outside a runit service, are never
# touched. If a kill is denied (permissions), it prints the sv hint and still
# exits 0 so the install does not fail.
set -u
bin=${1:-}
[ -n "$bin" ] || exit 0

found=0
failed=0
for pid in $(ps -eo pid=,args= | grep -F -- "$bin" | grep -v grep | awk '{print $1}'); do
  ppid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
  [ -n "$ppid" ] || continue
  pcomm=$(ps -o comm= -p "$ppid" 2>/dev/null | tr -d ' ')
  [ "$pcomm" = runsv ] || continue
  found=1
  if kill -TERM "$pid" 2>/dev/null; then
    echo "chat-bridge: restarting the runsv-supervised $pid"
  else
    failed=1
  fi
done
if [ "$failed" = 1 ]; then
  echo "run: sv restart chat-bridge (or sudo sv restart chat-bridge)"
fi
[ "$found" = 1 ] || echo "chat-bridge: no runsv-supervised instance at $bin"
