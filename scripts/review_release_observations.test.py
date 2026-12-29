"""Offline verification of the trusted deployment receipt importer."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import review_release_observations as receipts


class ReleaseTest(unittest.TestCase):
    digest = "ab" * 32
    ok = f"TLS READY {digest[:16]} br 12 401 401\nRELEASE_OK {digest}\n"
    when = "2026-08-28T11:05:00.000Z"
    target = dict(root=Path("ops"), files=["deploy-7.log"], org="0c112f27-24bd-416b-ae08-196471c37599",
                  project="ed18960b-c19a-4a3e-b018-048695678cef", repo="work/project", repository_id=12)

    def test_same_digest_before_success(self):
        self.assertEqual(receipts.proof(self.ok), self.digest)
        self.assertEqual(receipts.proof(self.ok.rstrip() + " " + "a" * 40), self.digest)
        for log in [self.ok * 2, self.ok.split("\n")[1], self.ok.replace("ab", "ba", 1),
                    self.ok + "ROLLBACK\n", self.ok + "Traceback (most recent call last):",
                    self.ok + "RELEASE_FAILED\n", "\n".join(reversed(self.ok.splitlines()))]:
            self.assertIsNone(receipts.proof(log))

    def test_idempotent_without_raw_log_data(self):
        with patch.object(receipts, "observation", return_value=(self.when, self.digest)) as observed:
            sql = receipts.record(str, **self.target)
            observed.assert_called_once_with(Path("ops") / "deploy-7.log")
            self.assertEqual(sql, receipts.record(str, **self.target))
            self.assertIn("on conflict (id) do nothing", sql)
            self.assertIn(self.when, sql)
            self.assertNotIn("deploy-7", sql)
            self.assertNotIn("TLS READY", sql)
            self.assertNotEqual(sql, receipts.record(str, **{**self.target, "repository_id": 13}))

    def test_liability_is_bounded_before_reading(self):
        with patch.object(receipts, "observation") as observed:
            for invalid in [dict(files=[]), dict(files=["../deploy.log"]), dict(files=["/tmp/a.log"]),
                            dict(repository_id=True), dict(repository_id=-1), dict(repo="bad'repo"),
                            dict(org="wrong"), dict(project="wrong"), dict(files=["x.log"] * 101)]:
                with self.assertRaises(ValueError):
                    receipts.record(self.fail, **{**self.target, **invalid})
            observed.assert_not_called()


if __name__ == "__main__":
    unittest.main()
