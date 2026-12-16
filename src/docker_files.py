"""Private SSH pipe protocol. Paths are positional arguments, never shell source."""
import hashlib
import json
import os
import re
import subprocess
import sys

DOCKER = "/usr/bin/docker"
SCRIPT = r'''
set -eu
umask 077
op=$1 path=$2 dest=$3 version=$4 replace=$5 size=$6
check() {
    p=$1
    while [ "$p" != / ] && [ -n "$p" ]; do
        [ ! -L "$p" ] || exit 41
        p=${p%/*}
    done
}
check "$path"
case "$op" in
list)
    [ -d "$path" ] || exit 42
    cd "$path"
    for p in ./* ./.[!.]* ./..?*; do
        [ -e "$p" ] || [ -L "$p" ] || continue
        printf '%s\0' "${p#./}"
        stat -c '%f %s %Y %a' "$p"
    done ;;
read|download)
    [ -f "$path" ] || exit 42
    [ "$(stat -c %s "$path")" -le "$size" ] || exit 45
    cat "$path" ;;
mkdir) mkdir "$path" ;;
delete) [ -f "$path" ] && rm "$path" ;;
rmdir) rmdir "$path" ;;
rename)
    check "$dest"
    [ ! -e "$dest" ] || exit 43
    [ -d "$path" ] || [ -f "$path" ] || exit 42
    mv -nT "$path" "$dest"
    [ ! -e "$path" ] || exit 43 ;;
write|create|upload)
    parent=${path%/*}
    tmp=$(mktemp "$parent/.tern-XXXXXXXX")
    trap 'rm -f "$tmp"' EXIT
    cat > "$tmp"
    [ "$(stat -c %s "$tmp")" -eq "$size" ] || exit 46
    check "$path"
    if [ "$replace" = yes ]; then
        [ -f "$path" ] || exit 44
        [ "$(stat -c %h "$path")" = 1 ] || exit 41
        [ -w "$path" ] || exit 47
        mode=$(stat -c %a "$path")
        [ "$mode" -le 777 ] || exit 47
        owner=$(stat -c '%u:%g' "$path")
        [ "$(stat -c '%u:%g' "$tmp")" = "$owner" ] || chown "$owner" "$tmp"
        chmod "$mode" "$tmp"
        if [ -n "$version" ]; then
            hash=$(sha256sum < "$path")
            [ "${hash%% *}" = "$version" ] || exit 44
        fi
        mv -fT "$tmp" "$path"
    else
        [ ! -e "$path" ] || exit 43
        ln -T "$tmp" "$path" || exit 43
    fi ;;
*) exit 48 ;;
esac
'''


def check_path(path):
    if path == "/":
        return
    if not path.startswith("/") or len(path) > 2048 or any(
        x in ("", ".", "..") for x in path[1:].split("/")
    ) or re.search(r"[\x00-\x1f\\]", path):
        raise ValueError("路径无效")
    if path.split("/")[1] in ("proc", "sys", "dev"):
        raise ValueError("不支持虚拟设备或内核目录")


def execute(q, data):
    cid, op, path = q["id"], q["op"], q["path"]
    if not re.fullmatch("[a-f0-9]{64}", cid):
        raise ValueError("需要完整的容器 ID")
    check_path(path)
    if op == "rename":
        check_path(q["to"])
        if os.path.dirname(path) != os.path.dirname(q["to"]):
            raise ValueError("仅可在当前目录重命名")
    change = op not in ("list", "read", "download")
    if change and path == "/":
        raise ValueError("禁止修改根目录")
    fmt = "{{.Id}} {{.State.Running}} {{.HostConfig.ReadonlyRootfs}} {{json .Mounts}}\t{{json (index .HostConfig \"Tmpfs\")}}"
    meta = subprocess.run([DOCKER, "inspect", "--type", "container", "-f", fmt, cid],
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5)
    if meta.returncode or not meta.stdout.startswith((cid + " true ").encode()):
        raise ValueError("容器已停止或不存在，请刷新列表")
    _, _, ro, raw = meta.stdout.decode().split(" ", 3)
    raw, tmpfs = raw.split("\t", 1)
    mounts = json.loads(raw) or []
    for d, opts in (json.loads(tmpfs) or {}).items():
        mounts.insert(0, dict(Type="tmpfs", Destination=d, RW="ro" not in opts.split(",")))
    mounts.sort(key=lambda m: -len(m["Destination"]))

    def storage(p):
        for m in mounts:
            d = m["Destination"].rstrip("/")
            if p == d or p.startswith(d + "/"):
                if q["agent"]:
                    raise ValueError("MCP 不允许通过容器访问挂载目录")
                return {"storage": m["Type"], "mount": d or "/", "readonly": not m["RW"]}
        return {"storage": "layer", "readonly": ro == "true"}

    info = storage(path)
    if change and (info["readonly"] or info.get("mount") == path or
                   (op == "rename" and storage(q["to"]) != info)):
        raise ValueError("只读文件系统或挂载点，不允许修改")
    limit = 65536 if q["agent"] else (16777216 if op in ("upload", "download") else 2097152)
    if len(data) > limit or len(data) != q["size"]:
        raise ValueError("文件过大或传输不完整")
    size = limit if op in ("read", "download") else len(data)
    cmd = [DOCKER, "exec", "-i", cid, "/bin/sh", "-c", SCRIPT, "tern", op, path,
           q["to"], q["expected"] or "", "yes" if q["replace"] else "no", str(size)]
    result = subprocess.run(cmd, input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=35)
    if result.returncode:
        raise ValueError({
            41: "不支持链接文件", 42: "路径不存在或类型不匹配", 43: "目标已存在",
            44: "远端内容已更改，请对比后再保存", 45: "文件超过大小限制",
            46: "传输不完整", 47: "文件权限不允许修改",
        }.get(result.returncode, "容器文件操作失败，请检查权限以及 /bin/sh、stat 等工具"))
    out = result.stdout
    if op == "list":
        rows = []
        for record in out.split(b"\n"):
            if not record:
                continue
            name, fields = record.split(b"\0")
            flags, length, timestamp, mode = fields.split()
            kind = int(flags, 16) & 0xf000
            name = name.decode()
            if "/" in name or name in (".", "..") or any(ord(c) < 32 for c in name):
                continue
            rows.append(dict(name=name, size=int(length), time=int(timestamp), mode=mode.decode(),
                             dir=kind == 0x4000, link=kind == 0xa000, regular=kind == 0x8000))
            if len(rows) > (500 if q["agent"] else 10000):
                raise ValueError("目录项目过多，请选择子目录")
        return dict(info, entries=rows, path=path, count=len(rows)), b""
    if op in ("read", "download"):
        if len(out) > limit:
            raise ValueError("读取超过限制")
        data = out
    info.update(size=len(data), revision=hashlib.sha256(data).hexdigest())
    if op == "read":
        if b"\0" in data:
            raise ValueError("二进制文件请下载后查看")
        info["content"] = data.decode()
    return info, out if op == "download" else b""


if __name__ == "__main__":
    try:
        request = json.loads(sys.stdin.buffer.readline(32768))
        response, body = execute(request, sys.stdin.buffer.read(16777217))
    except UnicodeError:
        response, body = {"error": "只支持 UTF-8 文件名和文本"}, b""
    except ValueError as error:
        response, body = {"error": str(error)[:140]}, b""
    except Exception:
        response, body = {"error": "请检查 Docker、容器状态和文件工具"}, b""
    sys.stdout.buffer.write(json.dumps(response, ensure_ascii=False).encode() + b"\n" + body)
