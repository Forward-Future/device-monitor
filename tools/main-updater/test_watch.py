import unittest
import tempfile
from pathlib import Path
from unittest.mock import patch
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

    def test_failed_health_check_rolls_back(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(watch, "root", Path(tmp)), \
                patch.multiple(watch, running=lambda: True, run=lambda *args: "hidden",
                            version=lambda app: "test", baseline=lambda: (set(), []),
                            stop=lambda: None), patch.object(watch, "swap") as swap, \
                patch.object(watch, "start", side_effect=[RuntimeError("unhealthy"), None]):
            with self.assertRaisesRegex(RuntimeError, "unhealthy"):
                watch.apply("test")
            self.assertEqual(swap.call_count, 2)


if __name__ == "__main__":
    unittest.main()
