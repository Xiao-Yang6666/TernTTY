"""Integration test. Run on a designated Docker host with a cached alpine:3.23 image."""
import pathlib
import runpy
import subprocess
import unittest

api = runpy.run_path(str(pathlib.Path(__file__).resolve().parents[1] / "src/docker_files.py"))
docker = api["DOCKER"]


class DockerFiles(unittest.TestCase):
    def setUp(self):
        self.cid = subprocess.check_output([
            docker, "run", "--pull=never", "--rm", "--network=none", "--tmpfs", "/readonly:ro",
            "--tmpfs", "/ephemeral:rw", "-d", "alpine:3.23", "sleep", "180"
        ]).decode().strip()
        self.addCleanup(subprocess.run, [docker, "rm", "-f", self.cid], check=True)

    def op(self, op, path, data=b"", **kw):
        q = dict(id=self.cid, op=op, path=path, agent=False, expected=None, replace=False, to="", size=len(data))
        q.update(kw)
        return api["execute"](q, data)

    def test_plain_container(self):
        cid = subprocess.check_output([
            docker, "run", "--pull=never", "--rm", "--network=none",
            "-d", "alpine:3.23", "sleep", "120"
        ]).decode().strip()
        self.addCleanup(subprocess.run, [docker, "rm", "-f", cid], check=True)
        self.assertEqual(self.op("list", "/tmp", id=cid)[0]["storage"], "layer")

    def test_files(self):
        p = "/tmp/project"
        self.op("mkdir", p, agent=True)
        name = p + "/a ' file.yaml"
        self.op("create", name, b"one", agent=True)
        self.assertEqual(self.op("list", p)[0]["entries"][0]["name"], "a ' file.yaml")
        doc = self.op("read", name, agent=True)[0]
        self.assertEqual(doc["content"], "one")
        self.op("write", name, b"two", agent=True, expected=doc["revision"], replace=True)
        with self.assertRaisesRegex(ValueError, "更改"):
            self.op("write", name, b"three", expected=doc["revision"], replace=True)
        self.assertEqual(self.op("read", name)[0]["content"], "two")
        self.op("rename", name, to=p + "/b")
        self.op("delete", p + "/b")
        self.op("rmdir", p)
        data = bytes(range(256)) * 512
        self.op("upload", "/tmp/binfile", data)
        self.assertEqual(self.op("download", "/tmp/binfile")[1], data)
        self.assertTrue(self.op("list", "/readonly")[0]["readonly"])
        with self.assertRaises(ValueError):
            self.op("mkdir", "/readonly/x")
        with self.assertRaises(ValueError):
            self.op("list", "/ephemeral", agent=True)
        with self.assertRaises(ValueError):
            self.op("read", "/tmp/../etc/hosts")
        self.assertTrue(self.op("list", "/")[0]["count"])


if __name__ == "__main__":
    unittest.main()
