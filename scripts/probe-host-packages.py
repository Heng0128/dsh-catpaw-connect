#!/usr/bin/env python3
"""从 DSH app.asar 提取指定宿主包到 .probe-tmp/host/，供本地验证 schema。"""
import json, os, sys

ASAR = r"C:\Users\snowb\AppData\Local\Programs\DeepSeek Harness\resources\app.asar"
OUT_ROOT = r"C:\Users\snowb\Desktop\work\dsh-catpaw-main\.probe-tmp\host\node_modules"
PKGS = sys.argv[1:] or ["@deepseek-ai/schemastery"]

with open(ASAR, "rb") as f:
    head = f.read(16)
    json_len = int.from_bytes(head[12:16], "little")
    base = 8 + int.from_bytes(head[4:8], "little")
    raw_head = f.read(json_len)
header, _ = json.JSONDecoder().raw_decode(raw_head.decode("utf-8", errors="replace"))

files = []
def walk(node, path):
    for name, meta in node.get("files", {}).items():
        p = f"{path}/{name}"
        if "files" in meta:
            walk(meta, p)
        else:
            files.append((p, meta))
walk(header, "")

total = 0
for pkg in PKGS:
    prefix = f"/dsh/node_modules/{pkg}/"
    count = 0
    for path, meta in files:
        if not path.startswith(prefix) or meta.get("unpacked"):
            continue
        rel = path[len(prefix):]
        dest = os.path.join(OUT_ROOT, pkg, rel.replace("/", os.sep))
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(ASAR, "rb") as f:
            f.seek(base + int(meta.get("offset", 0)))
            data = f.read(int(meta.get("size", 0)))
        with open(dest, "wb") as g:
            g.write(data)
        count += 1
    print(f"{pkg}: {count} 个文件")
    total += count
print("total", total)
