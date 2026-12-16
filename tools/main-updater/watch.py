"""Build the trusted main branch in isolation and install while the dashboard is closed."""

import fcntl, shutil, traceback, re
import subprocess as sp, os, json, tempfile, plistlib, time, ctypes, pathlib, datetime

P = pathlib.Path
app = P("/Applications/Device Monitor.app")


def run(*args):
    return sp.check_output(args, timeout=600, text=True).strip()


def version(path):
    info = plistlib.loads((path / "Contents/Info.plist").read_bytes())
    if info["CFBundleIdentifier"] != "com.devicemonitor.app":
        raise ValueError("Unexpected app")
    return info["CFBundleShortVersionString"]


def running():
    return (
        sp.run(
            [
                "pgrep",
                "-f",
                "^/Applications/Device Monitor[.]app/Contents/MacOS/Device Monitor( |$)",
            ],
            stdout=sp.DEVNULL,
        ).returncode
        == 0
    )


def stop():
    if running():
        run("osascript", "-e", 'tell application id "com.devicemonitor.app" to quit')
        for i in range(30):
            time.sleep(1)
            if not running():
                return
        raise RuntimeError("App still running")


data = P.home() / "Library/Application Support/Device Monitor"


def devices():
    path = data / "hub/devices.json"
    return json.loads(path.read_text()) if path.exists() else {}


def online(registry, now):
    return {key for key, row in registry.items() if 0 <= now - row["lastSeen"] < 30000}


def recovered(registry, expected, started, now):
    return expected <= online(registry, now) and all(
        registry[key]["lastSeen"] > started for key in expected
    )


def baseline():
    settings = data / "settings.json"
    if not settings.exists() or json.loads(settings.read_text()).get("mode") != "host":
        return None
    urls = ["http://127.0.0.1:7777/api/info"]
    cli = P("/Applications/Tailscale.app/Contents/MacOS/Tailscale")
    if cli.exists() or shutil.which("tailscale"):
        routes = json.loads(sp.check_output(
            [cli if cli.exists() else "tailscale", "serve", "status", "--json"],
            timeout=15, text=True, env=dict(os.environ, TAILSCALE_BE_CLI="1")
        ))
        for host, site in (routes.get("Web") or {}).items():
            proxy = site.get("Handlers", {}).get("/", {}).get("Proxy", "")
            if (proxy.rstrip("/") in ("http://127.0.0.1:7777", "http://localhost:7777")
                    and re.fullmatch(r"[a-zA-Z0-9.-]+[.]ts[.]net(:[0-9]+)?", host)):
                urls.append("https://" + host + "/api/info")
    return online(devices(), time.time() * 1000), urls


def healthy(url):
    try:
        body = sp.check_output(["/usr/bin/curl", "-q", "-fsS", "--max-time", "5", url],
                               timeout=7, text=True)
        return json.loads(body).get("app") == "device-monitor"
    except (sp.SubprocessError, ValueError, AttributeError):
        return False


def start(check):
    started = time.time() * 1000
    # Let Electron hide the dashboard itself, without hiding the entire app at launch.
    run("open", "-g", "--env", "TAILSCALE_BE_CLI=1", app, "--args", "--hidden")
    time.sleep(6)
    if check is None:
        if not running():
            raise RuntimeError("Start failed")
        return
    expected, urls = check
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        if running() and recovered(devices(), expected, started, time.time() * 1000):
            if all(healthy(url) for url in urls):
                print("Verified", len(expected), "fresh device reports and", len(urls), "hub routes")
                return
        time.sleep(3)
    raise RuntimeError("Hub routes or previously online devices did not recover")


def swap(other):
    lib = ctypes.CDLL(None, use_errno=True)
    if lib.renamex_np(bytes(app), bytes(other), 2):
        raise OSError(ctypes.get_errno(), "Swap failed")


root = P(__file__).resolve().parent
cache = root / "main.git"
state = root / "installed"
pending = root / "pending"
ready = pending / app.name
os.environ.update(GIT_TERMINAL_PROMPT="0", CI="true")


def latest():
    if not cache.exists():
        run("git", "init", "--bare", cache)
    git = ["git", "-C", cache]
    run(
        *git,
        "fetch",
        "--quiet",
        "--depth=1",
        "https://github.com/Forward-Future/device-monitor.git",
        "refs/heads/main"
    )
    return run(*git, "rev-parse", "FETCH_HEAD")


def build(commit):
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        src = P(tmp)
        archive = src / "source.tar"
        run("git", "-C", cache, "archive", "-o", archive, commit)
        run("tar", "xf", archive, "-C", src)
        with (root / "build.log").open("w") as log:
            for command in [
                "npm ci --no-audit --no-fund",
                "npm test",
                "/usr/bin/python3 -B build/test/taskmap_test.py",
                "/usr/bin/python3 -B tools/main-updater/test_watch.py",
                "npm run icon",
                "node_modules/.bin/electron-builder --mac dir --arm64",
            ]:
                sp.run(
                    command.split(),
                    cwd=src,
                    stdout=log,
                    stderr=sp.STDOUT,
                    check=True,
                    timeout=900,
                )
        candidate = src / "dist/mac-arm64" / app.name
        run("codesign", "--verify", "--deep", "--strict", candidate)
        if (
            version(candidate)
            != json.loads((src / "package.json").read_text())["version"]
        ):
            raise ValueError("Version mismatch")
        if pending.exists():
            shutil.rmtree(pending)
        pending.mkdir()
        candidate.rename(ready)
        (pending / "commit").write_text(commit)


def apply(commit):
    if running() and run(root / "visible") != "hidden":
        return False
    version(app)
    version(ready)
    run("codesign", "--verify", "--deep", "--strict", ready)
    active = running()
    if active:
        if run(root / "visible") != "hidden":
            return False
        check = baseline()
        if run(root / "visible") != "hidden":
            return False
        stop()
    try:
        swap(ready)
    except Exception:
        if active:
            start(check)
        raise
    if active:
        try:
            start(check)
        except Exception:
            stop()
            swap(ready)
            (root / "failed").write_text(commit)
            start(check)
            raise
    (root / "installed.tmp").write_text(commit)
    (root / "installed.tmp").replace(state)
    print("Installed", commit)
    shutil.rmtree(pending)
    return True


if __name__ == "__main__":
    with (root / "watch.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        while True:
            try:
                commit = latest()
                print(
                    datetime.datetime.now(), "main", commit, "installed", version(app)
                )
                failed = root / "failed"
                if failed.exists() and failed.read_text() == commit:
                    print("Skipping rolled-back revision", commit)
                elif not state.exists() or state.read_text().strip() != commit:
                    if (
                        not ready.exists()
                        or not (pending / "commit").exists()
                        or (pending / "commit").read_text() != commit
                    ):
                        build(commit)
                        if latest() != commit:
                            continue
                    print("Verified", commit, "waiting for dashboard to close")
                    deadline = time.monotonic() + 300
                    while time.monotonic() < deadline:
                        if (not running() or run(root / "visible") == "hidden") and (latest() != commit or apply(commit)):
                            break
                        time.sleep(5)
                    continue
            except Exception:
                traceback.print_exc()
            if (root / "relays.json").exists():
                try:
                    run("/usr/bin/python3", root / "sync.py")
                except Exception:
                    traceback.print_exc()
            time.sleep(300)
