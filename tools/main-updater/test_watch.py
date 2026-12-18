import os
import stat
import unittest
import tempfile
from pathlib import Path
from unittest.mock import patch
import sync
import watch


class HealthTests(unittest.TestCase):
    def test_all_previous_devices_must_report_after_restart(self):
        before = {str(i): {"lastSeen": 99000} for i in range(7)}
        before["offline"] = {"lastSeen": 60000}
        expected = watch.online(before, 100000)
        self.assertEqual(len(expected), 7)
        for i in range(3):
            before[str(i)]["lastSeen"] = 101000
        self.assertFalse(watch.recovered(before, expected, 100000, 105000))
        for i in range(7):
            before[str(i)]["lastSeen"] = 106000
        self.assertTrue(watch.recovered(before, expected, 100000, 107000))
        self.assertFalse(watch.recovered(before, expected, 100000, 140000))

    def test_background_serve_discovery(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(watch, "data", Path(tmp)), \
                patch("watch.shutil.which", return_value="tailscale"), \
                patch("watch.sp.check_output") as command:
            (Path(tmp) / "settings.json").write_text('{"mode":"host"}')
            command.return_value = '{"Web":{"studio.tail.ts.net:7777":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:7777"}}}}}'
            self.assertIn("https://studio.tail.ts.net:7777/api/info", watch.baseline()[1])
            self.assertEqual(command.call_args.kwargs["env"]["TAILSCALE_BE_CLI"], "1")

    def test_failed_health_check_rolls_back(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(watch, "root", Path(tmp)), \
                patch.multiple(watch, running=lambda: True, run=lambda *args: "hidden",
                            version=lambda app: "test", baseline=lambda: (set(), []),
                            stop=lambda: None), patch.object(watch, "swap") as swap, \
                patch.object(watch, "start", side_effect=[RuntimeError("unhealthy"), None]):
            with self.assertRaisesRegex(RuntimeError, "unhealthy"):
                watch.apply("test")
            self.assertEqual(swap.call_count, 2)

    def test_sync_publish_preserves_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sh = root / "agent-macos.sh"
            ps = root / "agent.ps1"
            sh.write_bytes(b"old")
            ps.write_bytes(b"old")
            os.chmod(sh, 0o755)
            os.chmod(ps, 0o644)
            sync.publish(root, {"agent-macos.sh": b"new-sh", "agent.ps1": b"new-ps"})
            self.assertEqual(stat.S_IMODE(sh.stat().st_mode), 0o755)
            self.assertEqual(stat.S_IMODE(ps.stat().st_mode), 0o644)
            self.assertEqual(sh.read_bytes(), b"new-sh")


if __name__ == "__main__":
    unittest.main()
