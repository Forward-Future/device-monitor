#!/bin/bash
# Opt in on a developer Mac. The running watcher is replaced only by this installer.
set -euo pipefail
cd "$(dirname "$0")"
[[ $(uname -m) == arm64 && -d "/Applications/Device Monitor.app" ]]
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
command -v npm
command -v node
dir="$HOME/Library/Application Support/DeviceMonitorUpdater"
label=com.forwardfuture.device-monitor.updater
plist="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"
mkdir -p "$dir" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
swiftc visible.swift -o "$dir/visible.new"
/usr/bin/python3 - "$plist.new" "$dir" "$label" <<'PY'
import os, plistlib, sys
file, directory, label = sys.argv[1:]
log = os.path.expanduser('~/Library/Logs/DeviceMonitorUpdater.log')
compile(open('watch.py').read(), 'watch.py', 'exec')
with open(file, 'wb') as out:
    plistlib.dump(dict(Label=label, RunAtLoad=True, KeepAlive=True, ProcessType='Background',
        ThrottleInterval=60, EnvironmentVariables={'PATH': os.environ['PATH']},
        ProgramArguments=['/usr/bin/python3', '-u', directory + '/watch.py'],
        StandardOutPath=log, StandardErrorPath=log), out)
PY
if launchctl print "$domain/$label" >/dev/null 2>&1; then
    launchctl bootout "$domain/$label"
fi
mv "$dir/visible.new" "$dir/visible"
install -m 600 watch.py "$dir/watch.py"
install -m 600 sync.py "$dir/sync.py"
mv "$plist.new" "$plist"
launchctl bootstrap "$domain" "$plist"
