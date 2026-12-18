"""Sync an installed Mac app's collectors to existing, explicitly configured relays."""

import hashlib
import json
import os
import plistlib
import re
import subprocess
import sys
import tempfile
from pathlib import Path

APP = Path("/Applications/Device Monitor.app/Contents")
AGENTS = APP / "Resources/app.asar.unpacked/agent"
CONFIG = Path(__file__).with_name("relays.json")


def payloads(directory, version):
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("Invalid version")
    task = (directory / "taskmap.py").read_bytes()
    result = {"taskmap.py": task}
    for file in ("agent.sh", "agent-macos.sh"):
        text = (directory / file).read_bytes()
        first, rest = text.split(b"\n", 1)
        if file == "agent-macos.sh":
            # The LAN relay serves just one file per platform.
            marker = b'"$PY3" -I "$DIR/taskmap.py"'
            if rest.count(marker) != 1:
                raise ValueError("Review macOS task helper packaging")
            rest = rest.replace(
                marker, b'"$PY3" -I -c ' + b"'" + task.replace(b"'", b"'\\''") + b"'"
            )
        result[file] = first + b"\nDM_APP_VERSION=" + version.encode() + b"\n" + rest
        subprocess.run(["/bin/bash", "-n"], input=result[file], check=True)
    ps = (directory / "agent.ps1").read_bytes()
    marker = b"if ($env:DM_APP_VERSION) { $payload.appVersion = $env:DM_APP_VERSION }"
    if ps.count(marker) != 1:
        raise ValueError("Review Windows version field")
    result["agent.ps1"] = ps.replace(
        marker, b"$payload.appVersion = '" + version.encode() + b"'"
    )
    return result


def publish(directory, files):
    for name in ("agent-macos.sh", "agent.ps1"):
        dest = directory / name
        if not dest.exists() or dest.read_bytes() != files[name]:
            mode = (dest.stat().st_mode & 0o777) if dest.exists() else (0o755 if name.endswith(".sh") else 0o644)
            tmp = None
            try:
                with tempfile.NamedTemporaryFile(dir=directory, delete=False) as f:
                    tmp = f.name
                    f.write(files[name])
                os.chmod(tmp, mode)
                os.replace(tmp, dest)
                tmp = None
            finally:
                if tmp and os.path.exists(tmp):
                    os.unlink(tmp)
            print("Published", name)


def linux(host, label, files):
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]*", host) or not re.fullmatch(
        r"[\w.-]+", label
    ):
        raise ValueError("Invalid relay configuration")
    ssh = [
        "ssh",
        "-oBatchMode=yes",
        "-oStrictHostKeyChecking=yes",
        "-oConnectTimeout=8",
        "-oForwardAgent=no",
        host,
    ]
    changed = False
    for name in ("taskmap.py", "agent.sh"):
        digest = hashlib.sha256(files[name]).hexdigest()
        cmd = f"""set -eu
cd "$HOME/.local/share/device-monitor-studio"
test -f agent.sh
if echo '{digest}  {name}' | sha256sum -c --status 2>/dev/null; then
  cat >/dev/null
  exit 0
fi
tmp=$(mktemp .update.XXXXXXXX)
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
echo "{digest}  $tmp" | sha256sum -c --status
chmod {'755' if name == 'agent.sh' else '644'} "$tmp"
mv "$tmp" {name}
echo changed"""
        out = subprocess.run(
            ssh + [cmd],
            input=files[name],
            stdout=subprocess.PIPE,
            check=True,
            timeout=30,
        )
        changed |= b"changed" in out.stdout.splitlines()
    marker = CONFIG.with_name(host + ".synced")
    expected = hashlib.sha256(files["taskmap.py"] + files["agent.sh"]).hexdigest()
    if changed or not marker.exists() or marker.read_text() != expected:
        subprocess.run(
            ["launchctl", "kickstart", "-k", f"gui/{os.getuid()}/{label}"],
            check=True,
            timeout=30,
        )
        marker.write_text(expected)
        print("Updated", host)


def sync():
    config = json.loads(CONFIG.read_text())
    version = plistlib.loads((APP / "Info.plist").read_bytes())[
        "CFBundleShortVersionString"
    ]
    files = payloads(AGENTS, version)
    if config.get("lan"):
        publish(Path(config["lan"]), files)
    failed = False
    for host, label in config.get("linux", {}).items():
        try:
            linux(host, label, files)
        except (OSError, subprocess.SubprocessError) as exc:
            print(host, exc, file=sys.stderr)
            failed = True
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    sync()
