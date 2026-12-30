import tempfile
import unittest
from argparse import Namespace
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

import nightly


class NightlyTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.wiki = Path(directory.name)
        (self.wiki / "templates").mkdir()
        (self.wiki / "templates/daily.md").write_text('date: YYYY-MM-DD\ntimezone: ""\n# Daily log\n')
        self.day = "2026-12-31"
        self.labels = ["Example", "Second", "Third"]
        self.snapshot = dict(version=2, day=self.day, sessions=2, activeMs=3781000, labels=self.labels, sites=[
            dict(site="Example", sessions=2, activeMs=3781000, url="private", title="private")
        ])

    def report(self, stamp="22:00 CST"):
        return nightly.report(self.snapshot, self.day, self.labels, stamp)

    def test_aggregate_only(self):
        block = self.report()
        self.assertIn("| Example | 2 | 1h 3m 1s |", block)
        self.assertIn("| Second | 0 | 0s |", block)
        self.assertNotIn("private", block)

    def test_reject_wrong_day_unknown_site_and_wrong_count(self):
        for changes in [dict(day="2026-12-30"), dict(sessions=3), dict(activeMs=-1),
                        dict(sites=[dict(site="Unknown", sessions=2, activeMs=3781000)])]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                nightly.report(self.snapshot | changes, self.day, self.labels, "22:00 CST")

    def test_union_is_not_a_sum(self):
        self.snapshot["sites"].append(dict(site="Second", sessions=1, activeMs=60000))
        self.snapshot.update(sessions=3, activeMs=3811000, hasLegacy=True)
        self.assertIn("**1h 3m 31s**", self.report())
        self.assertIn("older usage", self.report())
        self.snapshot.update(activeMs=30000)
        with self.assertRaises(ValueError):
            self.report()

    def test_zero_needs_matching_config(self):
        self.snapshot.update(sites=[], sessions=0, activeMs=0, labels=[])
        with self.assertRaises(ValueError):
            self.report()
        self.snapshot.update(labels=self.labels)
        self.assertIn("| **Total** | **0** | **0s** |", self.report())

    def test_refresh_preserves_notes(self):
        path = nightly.save(self.wiki, self.day, self.report("21:59 CST"))
        self.assertIsNone(nightly.recorded(path, self.day))
        self.assertIn("date: " + self.day, path.read_text())
        path.write_text("Before\n" + path.read_text() + "After\n")
        for _ in range(2):
            nightly.save(self.wiki, self.day, self.report())
        self.assertTrue(path.read_text().startswith("Before\n"))
        self.assertTrue(path.read_text().endswith("After\n"))
        self.assertEqual(path.read_text().count("## Website usage"), 1)
        self.assertEqual(nightly.recorded(path, self.day), self.report())

    def test_malformed_markers_preserve_file(self):
        path = nightly.daily_path(self.wiki, self.day)
        path.parent.mkdir(parents=True)
        path.write_text(nightly.BEGIN + "notes")
        with self.assertRaises(ValueError):
            nightly.save(self.wiki, self.day, self.report())
        self.assertEqual(path.read_text(), nightly.BEGIN + "notes")

    def test_early_scheduler_waits_until_2200(self):
        with patch.object(nightly, "datetime") as clock, patch.object(nightly.time, "sleep") as sleep:
            clock.now.return_value = datetime(2026, 12, 31, 21, 58, 43)
            nightly.wait_for_capture_time()
            sleep.assert_called_once_with(77)
            clock.now.return_value = datetime(2026, 12, 31, 22, 0)
            nightly.wait_for_capture_time()
            sleep.assert_called_once_with(77)

    def test_at_2200_captures_today_once(self):
        args = Namespace(scheduled=True, manual=False, preview=False)
        with patch.object(nightly, "WIKI", self.wiki), patch.object(nightly, "datetime") as clock, \
                patch.object(nightly, "collect", return_value=self.snapshot) as collect, patch("builtins.print"):
            clock.now.return_value = datetime(2026, 12, 31, 22, 0)
            nightly.run(args, self.labels)
            clock.now.return_value = datetime(2026, 12, 31, 22, 2)
            nightly.run(args, self.labels)
            collect.assert_called_once_with(self.day, False)

    def test_after_midnight_reuses_scheduled_day(self):
        args = Namespace(scheduled=True, manual=False, preview=False)
        with patch.object(nightly, "WIKI", self.wiki), patch.object(nightly, "datetime") as clock, \
                patch.object(nightly, "collect", return_value=self.snapshot) as collect, patch("builtins.print"):
            clock.now.return_value = datetime(2027, 1, 1, 1, 15)
            nightly.run(args, self.labels)
            nightly.run(args, self.labels)
            collect.assert_called_once_with(self.day, False)
            path = nightly.daily_path(self.wiki, self.day)
            self.assertIn("captured 2027-01-01 01:15", nightly.recorded(path, self.day))


if __name__ == "__main__":
    unittest.main()
