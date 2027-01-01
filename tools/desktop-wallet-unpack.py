"""Unpack one operator-reviewed ZIP into the probe's private empty directory."""
import hashlib
import io
import os
from pathlib import Path
import shutil
import stat
import sys
import zipfile


def unpack(source, expected, destination):
    limit = 128 * 1024 * 1024
    with open(source, "rb") as archive:
        data = archive.read(limit + 1)
    if len(data) > limit or hashlib.sha256(data).hexdigest() != expected:
        sys.exit(2)

    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        items = archive.infolist()
        if len(items) > 10000 or sum(item.file_size for item in items) > 512 * 1024 * 1024:
            sys.exit(3)
        for item in items:
            # Write ordinary files exclusively. Reject ambiguous names instead
            # of silently normalizing them into a different extension.
            name = item.orig_filename
            parts = (name[:-1] if item.is_dir() else name).split("/")
            kind = stat.S_IFMT(item.external_attr >> 16)
            if (kind not in (0, stat.S_IFREG, stat.S_IFDIR) or name != item.filename
                    or any(char in name for char in "\\:\x00")
                    or any(not part or part.endswith((" ", ".")) for part in parts)):
                sys.exit(3)
            if item.is_dir():
                continue
            path = Path(destination, *parts)
            if os.name == "nt" and (os.path.isreserved(path) if hasattr(os.path, "isreserved") else path.is_reserved()):
                sys.exit(3)
            path.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(item) as member, path.open("xb") as output:
                shutil.copyfileobj(member, output)


if __name__ == "__main__":
    unpack(*sys.argv[1:])
