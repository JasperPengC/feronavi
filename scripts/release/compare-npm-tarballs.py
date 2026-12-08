"""Compare npm package files without extracting them or using gzip metadata."""

import hashlib
import sys
import tarfile
from pathlib import PurePosixPath


def archived_files(path):
    files = {}
    with tarfile.open(path, "r:gz") as archive:
        for entry in archive:
            name = PurePosixPath(entry.name)
            if (
                name.is_absolute()
                or not name.parts
                or name.parts[0] != "package"
                or ".." in name.parts
            ):
                raise ValueError(f"Unexpected npm archive path: {entry.name!r}")
            if entry.isdir():
                continue
            if not entry.isfile() or name in files:
                raise ValueError(f"Non-regular or repeated npm archive entry: {name}")
            with archive.extractfile(entry) as contents:
                files[name] = (entry.size, hashlib.file_digest(contents, "sha256").digest())
    if PurePosixPath("package/package.json") not in files:
        raise ValueError("Npm archive is missing package/package.json")
    return files


if __name__ == "__main__":
    local = archived_files(sys.argv[1])
    published = archived_files(sys.argv[2])
    differences = sorted(name for name in local.keys() | published.keys()
                         if local.get(name) != published.get(name))
    if differences:
        sys.exit("Npm archive differs from local files: " + ", ".join(map(str, differences)))
