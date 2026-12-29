"""Exercise the isolated reader via its real stdin/stdout protocol."""
import io
import json
from pathlib import Path
import subprocess
import sys
import unittest
import zipfile


def extract(entries):
    payload = io.BytesIO()
    with zipfile.ZipFile(payload, "w", zipfile.ZIP_DEFLATED) as z:
        for key, data in entries:
            z.writestr(key, data)
    return subprocess.run(
        [sys.executable, "-I", "-B", str(Path(__file__).with_name("review-reader.py"))],
        capture_output=True, input=payload.getvalue(), timeout=10, check=False,
    )


class BundleTest(unittest.TestCase):
    def test_source_positions(self):
        result = extract([("日志/", ""), ("日志/a.log", "\ufeff21:44 test\n\n通过"),
                          ("b.diff", "+ new"), ("c.json", '{"status":"ok"}')])
        self.assertEqual(result.returncode, 0, result.stderr)
        parts = json.loads(result.stdout)
        self.assertEqual([v["text"] for v in parts], ["21:44 test", "通过", "+ new", '{"status":"ok"}'])
        self.assertEqual(parts[1]["at"], "压缩包第 1 项 · log · 第 3 行")
        self.assertEqual(parts[3]["at"], "压缩包第 3 项 · json · 第 1 行")

    def test_never_return_partial_results(self):
        link = zipfile.ZipInfo("linked.log")
        link.external_attr = 0o120777 << 16
        # ZipInfo normalizes backslashes on Windows when given a string.
        separator = zipfile.ZipInfo("placeholder")
        separator.filename = "x\\a.txt"
        for name, value in [("../a.md", "x"), ("C:/a.txt", "x"), (separator, "x"),
                            ("inner.zip", "test"), ("run.py", "x"), ("a.log", "\x00"),
                            ("pic.png", "text"), ("a.md", "x" * 50000), (link, "x"),
                            ("a.txt", "\n"), ("A.LOG", "y")]:
            with self.subTest(name=str(name)):
                result = extract([("a.Log", "first"), (name, value)])
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, b"")

    def test_count_is_bounded(self):
        rows = [(f"{i}.txt", "report") for i in range(33)]
        self.assertEqual(extract(rows[:-1]).returncode, 0)
        self.assertNotEqual(extract(rows).returncode, 0)

    def test_multiple_logs_cross_the_previous_total_without_truncating(self):
        row = "test result 100 passed\n" * 1450
        result = extract([("a.log", row), ("b.log", row), ("end.txt", "complete")])
        self.assertEqual(result.returncode, 0, result.stderr)
        parts = json.loads(result.stdout)
        self.assertEqual(len(parts), 2901)
        self.assertEqual(parts[-1]["text"], "complete")
        for entries in [[("x.log", row * 5), ("y.log", row)], [("invalid.pdf", b"not a pdf")]]:
            self.assertNotEqual(extract(entries).returncode, 0)


if __name__ == "__main__":
    unittest.main()
