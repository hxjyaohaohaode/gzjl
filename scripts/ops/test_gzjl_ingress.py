import json
import subprocess as sp
import unittest
from unittest.mock import Mock, call, patch

import gzjl_ingress as guard


class IngressTest(unittest.TestCase):
    def setUp(self):
        self.net = {
            "Name": "gzjl_https", "Driver": "bridge", "Internal": True, "Id": "net1",
            "Containers": {"app": {"Name": "gzjl-web-prod1"}},
        }
        self.identity = "cid1 /pilot-web-1 true pilot web"
        self.docker = Mock(side_effect=self.command)
        for target, mock in [("docker", self.docker), ("time", Mock())]:
            p = patch.object(guard, target, mock)
            p.start()
            self.addCleanup(p.stop)

    def command(self, *args):
        if args[:2] == ("network", "inspect"):
            return json.dumps([self.net])
        if args[:2] == ("container", "inspect"):
            return self.identity
        self.assertEqual(args, ("network", "connect", "net1", "cid1"))
        self.net["Containers"]["cid1"] = {"Name": "pilot-web-1"}

    def test_probe_requires_ready_json(self):
        for status, response, expected in [
            (0, b'{"status":"ready"}', True), (22, b'{"status":"ready"}', False),
            (0, b'{"status":"ok"}', False), (0, b"502", False),
            (0, b"<html>", False), (28, b"", False),
        ]:
            with patch.object(sp, "run", return_value=Mock(returncode=status, stdout=response)):
                self.assertEqual(guard.ready(), expected)

    def test_healthy_skips_docker(self):
        with patch.object(guard, "ready", return_value=True):
            self.assertEqual(guard.check("pilot"), "ready")
        self.docker.assert_not_called()

    def test_repair_once_and_verify(self):
        with patch.object(guard, "ready", side_effect=[False, True]) as probe:
            self.assertIn("reattached", guard.check("pilot"))
            self.assertEqual(probe.call_count, 2)
        self.assertFalse(guard.reconnect("pilot"))
        self.assertEqual(self.docker.call_args_list.count(
            call("network", "connect", "net1", "cid1")), 1)

    def test_still_not_ready_is_an_error_without_repeat_changes(self):
        with patch.object(guard, "ready", return_value=False):
            with self.assertRaisesRegex(RuntimeError, "reattached but"):
                guard.check("pilot")
            with self.assertRaisesRegex(RuntimeError, "endpoints present"):
                guard.check("pilot")
        self.assertEqual(self.docker.call_args_list.count(
            call("network", "connect", "net1", "cid1")), 1)

    def test_wrong_gateway_or_stopped_service(self):
        for field in ["false pilot web", "true other web", "true pilot worker"]:
            self.identity = "cid1 /pilot-web-1 " + field
            with self.assertRaisesRegex(RuntimeError, "identity"):
                guard.reconnect("pilot")
        self.assertNotIn("cid1", self.net["Containers"])

    def test_unrelated_network_or_missing_backend(self):
        for change in [{"Name": "other"}, {"Driver": "overlay"}, {"Internal": False},
                       {"Containers": {"db": {"Name": "gzjl-pg18"}}}]:
            with patch.dict(self.net, change), self.assertRaises(RuntimeError):
                guard.reconnect("pilot")
        self.assertEqual(self.docker.call_args_list,
                         [call("network", "inspect", "gzjl_https")] * 4)


if __name__ == "__main__":
    unittest.main()
