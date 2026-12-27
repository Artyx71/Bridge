"""Read-only verifier for Bridge CI v1. Never create paths from members."""
import hashlib
import io
import json
import re
import resource
import stat
import sys
import zipfile

resource.setrlimit(resource.RLIMIT_AS, (256 << 20, 256 << 20))
resource.setrlimit(resource.RLIMIT_CPU, (8, 8))
limit = 64 << 20


def require(ok, message):
    if not ok:
        raise ValueError(message)


def unique(pairs):
    require(len(pairs) == len(dict(pairs)), "duplicate key")
    return dict(pairs)


def inspect():
    expected, required = json.loads(sys.argv[1])
    archive = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read(limit + 1)))
    require(0 < len(archive.infolist()) <= 256, "file count")
    names, files, parents = set(), {}, set()
    total = 0
    for entry in archive.infolist():
        path = entry.filename
        segments = path.split("/")
        key = path.lower()
        require(path == entry.orig_filename and len(path) <= 220 and key not in names and key not in parents
                and all(re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]*", s) and not s.endswith(".") for s in segments),
                "unsafe or duplicate path")
        names.add(key)
        for i in range(1, len(segments)):
            parent = "/".join(segments[:i]).lower()
            require(parent not in names, "ambiguous parent")
            parents.add(parent)
        require(stat.S_IFMT(entry.external_attr >> 16) in (0, stat.S_IFREG) and not entry.flag_bits & 1
                and entry.compress_type in (0, 8), "unsafe member")
        total += entry.file_size
        require(0 < entry.file_size <= 32 << 20 and total <= limit and
                entry.file_size <= max(4096, entry.compress_size * 200), "ZIP limits")
        content = archive.read(entry)
        require(len(content) == entry.file_size, "size")
        if path == "manifest.json":
            require(len(content) < 262144, "manifest limit")
            manifest = json.loads(content, object_pairs_hook=unique)
            require(all(type(manifest[k]) is type(v) and manifest[k] == v for k, v in expected.items()), "manifest binding")
        if path == "SHA256SUMS":
            require(len(content) < 131072, "index limit")
            sums = unique([(line[66:], line[:64]) for line in content.decode("ascii").splitlines()
                           if re.fullmatch(r"[a-f0-9]{64}  .+", line)])
            require(len(sums) == len(content.splitlines()), "invalid sums")
        else:
            files[path] = hashlib.sha256(content).hexdigest()
        if path in required:
            if key.endswith(".webm"):
                require(content.startswith(b"\x1aE\xdf\xa3") and b"webm" in content[:128] and
                        b"\x1fC\xb6u" in content and len(content) > 1024, "invalid video")
            elif key.endswith(".png"):
                require(content.startswith(b"\x89PNG\r\n\x1a\n") and b"IDAT" in content and content[-8:-4] == b"IEND", "invalid image")
            elif key.endswith(".json"):
                require(bool(json.loads(content, object_pairs_hook=unique)), "empty report")
            else:
                require(content.strip(), "empty evidence")
    require("manifest.json" in files and "SHA256SUMS".lower() in names and files == sums, "inventory mismatch")
    require(all(p in files for p in required), "missing evidence")
    return files


try:
    print(json.dumps(inspect(), sort_keys=True))
except Exception as error:
    sys.exit(str(error)[:80] if type(error) is ValueError else "invalid CI ZIP")
