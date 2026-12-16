"""Fixed read-only remote collector, executed in isolated mode without installing files."""
import collections
import json
import re
import subprocess
import sys

SCAN_BYTES = 16 * 1024 * 1024
OUTPUT_BYTES = 56 * 1024
LEVEL = re.compile(r"\b(ERR(?:OR)?|FATAL|PANIC|CRITICAL|CRIT|WARN(?:ING)?|INFO|DEBUG|TRACE|SEVERE)\b", re.I)
EXCEPTION = re.compile(r"\b[A-Za-z_][\w$]*(?:Exception|Error)\b")
ANSI = re.compile(r"\x1b\[[0-9;]*m")
STAMP = re.compile(r"^\d{4}-\d\d-\d\dT[\d:.]+Z\s")
ALIASES = {"ERR": "ERROR", "CRIT": "FATAL", "CRITICAL": "FATAL", "PANIC": "FATAL",
           "SEVERE": "ERROR", "WARNING": "WARN", "TRACE": "DEBUG"}


def classify(body):
    token = LEVEL.search(body)
    if token:
        name = token.group().upper()
        return ALIASES.get(name, name)
    if EXCEPTION.search(body) or re.search(r"\b(?:exception|failed|failure)\b|异常|错误|失败", body, re.I):
        return "ERROR"
    return "WARN" if "警告" in body else "OTHER"


def analyze(raw, q):
    # Request one extra line to detect a partial time window without guessing.
    lines = raw.decode("utf-8", "replace").rsplit("\n", q["tail"] + 1)
    if lines and not lines[-1]:
        lines.pop()
    partial = len(lines) > q["tail"]
    lines = lines[-q["tail"]:]
    keyword = q["keyword"].casefold()
    levels = set(q["levels"])
    counts, exceptions, repeats = (collections.Counter() for _ in range(3))
    hits, records = [], []
    for i, line in enumerate(lines):
        text = ANSI.sub("", line.rstrip("\r"))
        body = STAMP.sub("", text)
        level = classify(body)
        hit = (not levels or level in levels) and keyword in text.casefold()
        if hit:
            hits.append(i)
            counts[level] += 1
            if q["mode"] == "summary":
                exceptions.update(set(EXCEPTION.findall(body)))
            if level in ("ERROR", "FATAL", "WARN"):
                message = re.sub(r"^\[?\d{4}-\d\d-\d\d[T ][\d:.,Z+-]+\]?\s*", "", body)
                repeats[message[:240]] += 1
        records.append((text, level, hit))

    result = dict(scanned=len(lines), matched=len(hits), counts=counts, since=q["since"],
                  scanLimited=partial, resultLimited=False, rows=[])
    if q["mode"] == "summary":
        result["exceptions"] = [dict(name=k[:128], count=n) for k, n in exceptions.most_common(10)]
        result["repeated"] = [dict(message=k, count=n) for k, n in repeats.most_common(10) if n > 1]
        result["resultLimited"] = len(exceptions) > 10 or sum(n > 1 for n in repeats.values()) > 10
    else:
        radius = q["context"]
        selected = hits[-q["limit"]:]
        result["resultLimited"] = len(selected) < len(hits)
        # Prefer the newest hits. Merge overlapping ranges and retain line numbers.
        rows = {}
        remaining = OUTPUT_BYTES
        for i in reversed(selected):
            for j in [i] + list(range(i + 1, min(i + radius + 1, len(lines)))) + list(range(i - 1, max(-1, i - radius - 1), -1)):
                if j in rows:
                    continue
                text, level, hit = records[j]
                row = dict(line=j + 1, text=text[:2048], level=level, hit=hit)
                remaining -= len(json.dumps(row, ensure_ascii=False).encode("utf-8")) + 1
                if remaining < 0:
                    result["resultLimited"] = True
                    break
                if len(text) > 2048:
                    result["resultLimited"] = True
                    row["clipped"] = True
                rows[j] = row
            if remaining < 0:
                break
        result["rows"] = [rows[j] for j in sorted(rows)]
    result["truncated"] = partial or result["resultLimited"]
    return result


def main():
    q = json.loads(sys.stdin.buffer.read(8192).decode("utf-8"))
    cmd = ["/usr/bin/docker", "logs", "--timestamps", "--since", q["since"],
           "--tail", str(q["tail"] + 1), q["container"]]
    with subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT) as proc:
        data = proc.stdout.read(SCAN_BYTES + 1)
        if len(data) > SCAN_BYTES:
            proc.kill()
            sys.exit(42)
        if proc.wait():
            sys.exit(43)
    sys.stdout.buffer.write(json.dumps(analyze(data, q), ensure_ascii=False).encode("utf-8"))


if __name__ == "__main__":
    main()
