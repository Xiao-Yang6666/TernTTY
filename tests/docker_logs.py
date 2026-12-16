"""Exercise exactly the program sent to Docker hosts without running a container."""
import importlib.util
import json
import pathlib
import subprocess
import sys
import unittest
from unittest.mock import patch

path = pathlib.Path(__file__).resolve().parents[1] / "src/docker_logs.py"
spec = importlib.util.spec_from_file_location("collector", path)
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)


def request(**kwargs):
    return dict(dict(container="api", since="1h", mode="search", tail=10000,
                     limit=50, context=0, levels=[], keyword=""), **kwargs)


def query(text, **kwargs):
    return collector.analyze(text.encode(), request(**kwargs))


class Logs(unittest.TestCase):
    def test_after_64k(self):
        text = ("INFO " + "a" * 100 + "\n") * 990 + "ERROR TimeoutException\n"
        result = query(text, keyword="timeout", levels=["ERROR", "FATAL"])
        self.assertEqual(result["matched"], 1)
        self.assertEqual(result["rows"][0]["line"], 991)
        self.assertFalse(result["truncated"])

    def test_limits(self):
        r = query("WARN a\nERROR b\nERROR c\n", tail=2, limit=1)
        self.assertEqual(r["counts"], {"ERROR": 2})
        self.assertTrue(r["scanLimited"] and r["resultLimited"])
        self.assertEqual(r["rows"][0]["text"], "ERROR c")
        r = query(("ERROR " + "中" * 4096 + "\n") * 100)
        self.assertTrue(r["resultLimited"])
        self.assertTrue(r["rows"][-1]["clipped"])
        self.assertLess(len(json.dumps(r, ensure_ascii=False).encode()), 65536)

    def test_context_merges(self):
        r = query("before\nERROR x\ntraceback\nFATAL x\nafter\n", mode="context",
                  levels=["ERROR", "FATAL"], context=1)
        self.assertEqual([row["line"] for row in r["rows"]], list(range(1, 6)))
        self.assertEqual([row["hit"] for row in r["rows"]], [False, True, False, True, False])

    def test_summary(self):
        r = query("2026-12-16T00:00:01Z WARN slow\n2026-12-16T00:00:02Z WARN slow\n"
                  "\x1b[31mERROR java.io.IOException\x1b[0m\nINFO zero errors\n异常\n",
                  mode="summary")
        self.assertEqual(r["counts"], {"WARN": 2, "INFO": 1, "ERROR": 2})
        self.assertEqual(r["exceptions"], [{"name": "IOException", "count": 1}])
        self.assertEqual(r["repeated"], [{"message": "WARN slow", "count": 2}])
        self.assertFalse(r["rows"])

    def test_literal_and_empty(self):
        self.assertEqual(query("ERROR slow", keyword=".*")["matched"], 0)
        self.assertEqual(query("")["scanned"], 0)

    def test_command(self):
        with patch.object(collector.subprocess, "Popen") as popen, patch.object(sys, "stdin") as stdin, patch.object(sys, "stdout") as stdout:
            stdin.buffer.read.return_value = json.dumps(request(keyword="hello; '")).encode()
            child = popen.return_value.__enter__.return_value
            child.stdout.read.return_value = b"ERROR hello; '\n"
            child.wait.return_value = 0
            collector.main()
            self.assertEqual(popen.call_args[0][0], ["/usr/bin/docker", "logs", "--timestamps",
                             "--since", "1h", "--tail", "10001", "api"])
            self.assertEqual(popen.call_args[1]["stderr"], subprocess.STDOUT)
            self.assertEqual(json.loads(stdout.buffer.write.call_args[0][0])["matched"], 1)
            for code, expected in [(1, 43), (0, 42)]:
                child.wait.return_value = code
                if not code:
                    child.stdout.read.return_value = b"x" * (collector.SCAN_BYTES + 1)
                with self.assertRaises(SystemExit) as err:
                    collector.main()
                self.assertEqual(err.exception.code, expected)


if __name__ == "__main__":
    unittest.main()
