#!/bin/sh
set -eu

pid_file=/var/run/nginx.pid
stopping=false
reload=false

stop_nginx() {
  stopping=true
  for file in "$pid_file" "$pid_file.oldbin"; do
    if [ -r "$file" ]; then
      pid=$(cat "$file")
      kill -QUIT "$pid" 2>/dev/null || true
    fi
  done
}

trap stop_nginx QUIT TERM INT
# A changed configuration is announced with HUP to this process. It is only noted
# here: the loop below passes it on once the master's number is known.
trap 'reload=true' HUP

# A killed container keeps its files, and the number in them is of a process
# that is gone: with it the wait for the new number would end at once.
rm -f "$pid_file" "$pid_file.oldbin"

# nginx runs as a child so this shell remains PID 1 when nginx replaces its
# master. It also reaps the old master after nginx's live upgrade completes.
/usr/sbin/nginx -g 'daemon on; worker_shutdown_timeout 30s;'

# That command returns as soon as it has forked: the master writes its PID file
# later. No event tells a shell of the file, so ask while an nginx process runs.
while [ ! -s "$pid_file" ] && pidof nginx >/dev/null; do
  sleep 0.1 &
  wait "$!" || true
done
# A stop asked for before the number was known has reached nobody.
if [ "$stopping" = true ]; then
  stop_nginx
fi

while [ "$stopping" = false ]; do
  # A new master creates the file before it writes its number into it.
  if [ ! -s "$pid_file" ]; then
    # USR2 renames the old PID file before writing the replacement.
    if [ -r "$pid_file.oldbin" ]; then
      sleep 1 &
      wait "$!" || true
      continue
    fi
    echo "nginx master PID file is missing" >&2
    exit 1
  fi
  pid=$(cat "$pid_file")
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "nginx master $pid is not running" >&2
    exit 1
  fi
  if [ "$reload" = true ]; then
    # Cleared first: a HUP that comes during the kill is passed on next time.
    reload=false
    kill -HUP "$pid" 2>/dev/null || true
  fi
  sleep 1 &
  wait "$!" || true
done

deadline=$(( $(date +%s) + 55 ))
while [ "$(date +%s)" -lt "$deadline" ]; do
  running=false
  for file in "$pid_file" "$pid_file.oldbin"; do
    if [ -r "$file" ] && kill -0 "$(cat "$file")" 2>/dev/null; then
      running=true
    fi
  done
  [ "$running" = false ] && exit 0
  sleep 1
done

echo "nginx masters did not stop within 55 seconds" >&2
exit 1
