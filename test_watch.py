import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import watch


class WatchTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file = Path(tmp.name) / "state" / "state.json"
        self.start = datetime(2026, 12, 2, 9, tzinfo=watch.KST)
        self.messages = []

    def tick(self, t, a, b, ok=True, run_id=None):
        def send(text):
            self.messages.append(text)
            return ok
        return watch.record(self.file, self.start + timedelta(minutes=t),
                            dict(HOST_A=a, HOST_B=b), str(t) if run_id is None else run_id, send)

    def test_single_and_recovery_only_for_same_host(self):
        self.tick(0, False, True)
        self.assertFalse(self.messages)
        self.tick(10, False, True)
        self.assertIn(watch.NAMES['HOST_A'], self.messages[-1])
        self.assertNotIn(watch.NAMES['HOST_B'], self.messages[-1])
        self.tick(20, False, True)
        self.assertEqual(len(self.messages), 1)
        self.tick(29, True, True)
        self.assertIn('복구', self.messages[-1])
        self.assertNotIn(watch.NAMES['HOST_B'], self.messages[-1])
        self.tick(39, True, True)
        self.assertEqual(len(self.messages), 2)

    def test_combined_then_partial_recovery(self):
        self.tick(0, False, False)
        self.tick(10, False, False)
        self.assertEqual(len(self.messages), 1)
        self.assertIn('긴급', self.messages[-1])
        self.tick(20, False, True)
        self.assertIn(watch.NAMES['HOST_B'], self.messages[-1])
        self.assertNotIn(watch.NAMES['HOST_A'], self.messages[-1])
        self.tick(30, True, True)
        self.assertIn(watch.NAMES['HOST_A'], self.messages[-1])
        self.assertEqual(len(self.messages), 3)

    def test_gap_or_same_run_not_counted_twice(self):
        self.tick(0, True, False, run_id='1')
        self.tick(5, True, False, run_id='1')
        self.tick(811, True, False)
        self.assertFalse(self.messages)
        self.tick(821, True, False)
        self.assertIn(watch.NAMES['HOST_B'], self.messages[-1])

    def test_gap_does_not_resolve_confirmed_incident(self):
        self.tick(0, False, True)
        self.tick(10, False, True)
        self.tick(820, False, True)
        self.assertFalse(any('복구' in m for m in self.messages))
        self.tick(830, True, True)
        self.assertIn('복구', self.messages[-1])

    def test_failed_delivery_retried(self):
        self.tick(0, False, True)
        self.assertNotEqual(self.tick(10, False, True, ok=False), 0)
        self.assertEqual(self.tick(20, False, True), 0)
        self.assertEqual(len(self.messages), 2)
        self.tick(30, True, True, ok=False)
        self.tick(40, True, True)
        self.assertEqual(len(self.messages), 4)

    def test_legacy_double_outage_retains_real_recovery(self):
        self.file.parent.mkdir()
        self.file.write_text(json.dumps(dict(problem=dict(since="12-02 08:30",
                                   last_alert=self.start.isoformat()), down_runs=4)))
        self.tick(10, True, False)
        self.assertEqual(len(self.messages), 1)
        self.assertIn(watch.NAMES['HOST_A'], self.messages[0])
        self.assertNotIn(watch.NAMES['HOST_B'], self.messages[0])

    def test_missing_configuration_never_probes(self):
        with patch.dict(os.environ, {"HOST_A":"example.invalid"}, clear=True), patch.object(watch,'answers') as probe:
            self.assertNotEqual(watch.main(), 0)
            probe.assert_not_called()


if __name__ == '__main__':
    unittest.main()
