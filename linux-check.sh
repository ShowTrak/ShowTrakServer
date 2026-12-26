#!/usr/bin/env bash
# Installs a ShowTrak app's .deb on a throwaway Linux machine the way a user
# does (with apt), looks at what was packed, starts the app on a virtual
# display, sees it stay up and answer, and removes it again. Fails when a
# check does. Meant for a hosted CI runner.
#
#   linux-check.sh <owner/repo> <version> <run:ID:ARTIFACT | tag:TAG> <binary> <data folder> [probe url]
set -uo pipefail

repo=$1 version=$2 source=$3 bin=$4 data_folder=$5 probe_url=${6:-}
work=${RUNNER_TEMP:-/tmp}/linux-check
arch=$(dpkg --print-architecture)
failures=()

say() { printf '%s\n' "$*"; }
section() { printf '\n=== %s\n' "$*"; }
check() { # check <0 when true> <what>
  if [ "$1" = 0 ]; then say "  ok    $2"; else say "  FAIL  $2"; failures+=("$2"); fi
}
yes_no() { "$@" >/dev/null 2>&1; echo $?; }
# The processes whose program is the installed app, whatever they were started as.
running() {
  local p
  for p in /proc/[0-9]*; do
    [ "$(readlink "$p/exe" 2>/dev/null)" = "$real" ] && echo "${p#/proc/}"
  done
  return 0
}
stop_app() {
  local pids
  pids=$(running); [ -n "$pids" ] && kill -TERM $pids 2>/dev/null
  sleep 4
  pids=$(running); [ -n "$pids" ] && kill -KILL $pids 2>/dev/null
  sleep 1
  return 0
}

section "Package: $repo $version on $arch ($(. /etc/os-release && echo "$PRETTY_NAME"), glibc $(ldd --version | head -1 | awk '{print $NF}'))"
rm -rf "$work"; mkdir -p "$work/new"
case $source in
  run:*)
    IFS=: read -r _ run artifact <<<"$source"
    gh run download "$run" --repo "$repo" --name "$artifact" --dir "$work/new" || { say "could not download $artifact of run $run"; exit 1; }
    say "  the files are the artifact $artifact of workflow run $run" ;;
  tag:*)
    gh release download "${source#tag:}" --repo "$repo" --pattern "*_${arch}.deb" --dir "$work/new" || { say "could not download ${source#tag:}"; exit 1; }
    say "  the file is from the published release ${source#tag:}" ;;
esac
deb=$(find "$work/new" -name "*_${arch}.deb" | head -1)
check "$([ -n "$deb" ] && echo 0 || echo 1)" "there is a .deb for $arch"
[ -n "$deb" ] || exit 1
say "  $(basename "$deb")  $(stat -c %s "$deb") bytes  sha256 $(sha256sum "$deb" | cut -d' ' -f1)"
package=$(dpkg-deb -f "$deb" Package)
say "  Package $package, Version $(dpkg-deb -f "$deb" Version), Architecture $(dpkg-deb -f "$deb" Architecture)"
say "  Depends: $(dpkg-deb -f "$deb" Depends)"
check "$([ "$(dpkg-deb -f "$deb" Architecture)" = "$arch" ] && echo 0 || echo 1)" "the package is built for $arch"

section "Install (apt-get install ./$(basename "$deb"))"
sudo apt-get update -qq >/dev/null 2>&1
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq xvfb >/dev/null 2>&1
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y "$deb" >"$work/apt.log" 2>&1
code=$?
say "  apt-get install: exit code $code"; [ $code = 0 ] || tail -20 "$work/apt.log"
check "$code" 'the package installs with its dependencies'
installed=$(dpkg-query -W -f='${Version}' "$package" 2>/dev/null)
say "  installed version: ${installed:-none}"
path=$(command -v "$bin" || true)
check "$([ -n "$path" ] && echo 0 || echo 1)" "$bin is on the PATH (${path:-nowhere})"
[ -n "$path" ] || exit 1
real=$(readlink -f "$path"); root=$(dirname "$real"); resources=$root/resources
say "  $path -> $real"
say "  $(dpkg -L "$package" | wc -l) installed paths, $(du -sm "$root" | cut -f1) MB in $root"
say "  sandbox helper: $(stat -c '%A %U' "$root/chrome-sandbox" 2>/dev/null || echo 'none')"
say "  desktop entry: $(dpkg -L "$package" | grep -E '\.desktop$' | head -1)"

section 'What was packed'
check "$([ -f "$resources/app.asar" ] && echo 0 || echo 1)" 'resources/app.asar is there'
unpacked=$resources/app.asar.unpacked
if [ -d "$unpacked" ]; then
  say "  app.asar.unpacked: $(find "$unpacked" -type f | wc -l) files, $(du -sm "$unpacked" | cut -f1) MB"
  find "$unpacked" -name '*.node' | while read -r addon; do
    say "  native addon ${addon#"$unpacked"/}: $(file -b "$addon" | cut -d, -f1-2)"
    missing=$(ldd "$addon" 2>/dev/null | grep -c 'not found')
    [ "$missing" = 0 ] || say "     $missing shared librar(ies) not found: $(ldd "$addon" | grep 'not found' | tr -s ' \t' ' ' | tr '\n' ';')"
  done
  if [ -d "$unpacked/node_modules/sqlite3" ]; then
    check "$(yes_no test -f "$unpacked/node_modules/sqlite3/build/Release/node_sqlite3.node")" "sqlite3's built addon is packed"
    say "  sqlite3 folder: $(ls "$unpacked/node_modules/sqlite3" | tr '\n' ' ')"
    addon=$unpacked/node_modules/sqlite3/build/Release/node_sqlite3.node
    [ -f "$addon" ] && check "$([ "$(ldd "$addon" | grep -c 'not found')" = 0 ] && echo 0 || echo 1)" "every shared library sqlite3's addon needs is on this system"
  fi
fi
npx --yes @electron/asar list "$resources/app.asar" >"$work/asar.txt" 2>"$work/asar.err" || say "  (could not list app.asar: $(head -2 "$work/asar.err"))"
if [ -s "$work/asar.txt" ]; then
  say "  app.asar: $(wc -l <"$work/asar.txt") entries; top-level packages: $(grep -E '^/node_modules/(@[^/]+/)?[^/]+$' "$work/asar.txt" | grep -vE '^/node_modules/@[^/]+$' | wc -l)"
  say "  entries under node_modules/@types: $(grep -c '^/node_modules/@types/' "$work/asar.txt")"
  say "  sqlite3 build inputs (deps, src): $(grep -cE '^/node_modules/sqlite3/(deps|src)(/|$)' "$work/asar.txt")"
  for gone in picocolors electron-squirrel-startup; do
    say "  node_modules/$gone: $(grep -c "^/node_modules/$gone/" "$work/asar.txt") entries"
  done
fi

section "Start $bin on a virtual display"
data=${XDG_DATA_HOME:-$HOME/.local/share}/$data_folder
started_with=''
for extra in '' '--no-sandbox'; do
  # shellcheck disable=SC2086
  xvfb-run -a "$path" $extra >"$work/app.out" 2>&1 &
  for _ in $(seq 1 30); do sleep 2; [ -n "$(running)" ] && break; done
  sleep 25
  if [ -n "$(running)" ]; then started_with=${extra:-no extra arguments}; break; fi
  say "  not running after a start with ${extra:-no extra arguments}; what it printed:"; tail -15 "$work/app.out" | cut -c1-300 | sed 's/^/     | /'
  stop_app
done
check "$([ -n "$started_with" ] && echo 0 || echo 1)" "$bin starts and is still running 25 seconds later (${started_with:-it did not start})"
[ "$started_with" = '--no-sandbox' ] && say '  note: it needed --no-sandbox on this machine'
say "  processes: $(running | wc -l)"
if [ -n "$probe_url" ] && [ -n "$started_with" ]; then
  answer=''
  for _ in $(seq 1 20); do answer=$(curl -fsS --max-time 5 "$probe_url" 2>/dev/null) && break; sleep 3; done
  check "$([ -n "$answer" ] && echo 0 || echo 1)" "it answers on $probe_url (${#answer} characters)"
  reported=$(printf '%s' "$answer" | jq -r '.Version // .Body.Version // empty' 2>/dev/null || true)
  [ -n "$reported" ] && check "$([ "$reported" = "$version" ] && echo 0 || echo 1)" "it reports version $reported"
fi
say "  what it printed (last lines):"; tail -6 "$work/app.out" | cut -c1-220 | sed 's/^/     | /'
bad=$(grep -ciE 'Cannot find module|MODULE_NOT_FOUND|Uncaught|UnhandledPromiseRejection|FATAL' "$work/app.out")
check "$([ "$bad" = 0 ] && echo 0 || echo 1)" "nothing it printed looks like a crash or a missing module ($bad line(s))"
[ "$bad" = 0 ] || grep -iE 'Cannot find module|MODULE_NOT_FOUND|Uncaught|UnhandledPromiseRejection|FATAL' "$work/app.out" | head -5 | cut -c1-300 | sed 's/^/     ! /'
log=$(find "$data/Logs" -type f 2>/dev/null | xargs -r ls -t 2>/dev/null | head -1)
if [ -n "$log" ]; then
  bad=$(grep -ciE 'uncaught|unhandled|Cannot find module|MODULE_NOT_FOUND|FATAL' "$log")
  say "  log $(basename "$log"): $(wc -l <"$log") line(s), $bad that look like a crash or a missing module; the last lines:"
  tail -6 "$log" | cut -c1-220 | sed 's/^/     | /'
  check "$([ "$bad" = 0 ] && echo 0 || echo 1)" 'nothing in the log looks like a crash or a missing module'
else
  say "  (no log file under $data/Logs)"
fi
say "  data folder $data: $(find "$data" -maxdepth 1 -mindepth 1 2>/dev/null | xargs -r -n1 basename | tr '\n' ' ')"

section 'Remove (apt-get remove)'
stop_app
check "$([ -z "$(running)" ] && echo 0 || echo 1)" 'the app stops when asked to'
sudo DEBIAN_FRONTEND=noninteractive apt-get remove -y "$package" >"$work/remove.log" 2>&1
code=$?
say "  apt-get remove: exit code $code"; [ $code = 0 ] || tail -10 "$work/remove.log"
check "$code" 'the package is removed'
check "$([ -z "$(command -v "$bin")" ] && echo 0 || echo 1)" "$bin is gone from the PATH"
check "$([ ! -e "$root" ] || [ -z "$(ls -A "$root" 2>/dev/null)" ] && echo 0 || echo 1)" "$root is gone"
check "$([ -d "$data" ] && echo 0 || echo 1)" "the data folder is left where it was"

section 'Result'
if [ ${#failures[@]} -gt 0 ]; then
  say "  ${#failures[@]} check(s) FAILED:"; for f in "${failures[@]}"; do say "   - $f"; done
  exit 1
fi
say '  every check passed'
