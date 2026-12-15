"""Read the private deployment YAML, never a fallback trading key."""
import json
import os
from pathlib import Path
import stat
import sys
import yaml


def credentials():
    path = Path.home() / "gate-io" / "api-key.yaml"
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), encoding="utf-8-sig") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError("Expected owner-only API key file")
        try:
            data = yaml.safe_load(stream)
            pair = tuple(data[name].strip() for name in ("Key", "Secret"))
            if any(not v or any(c.isspace() for c in v) for v in pair):
                raise ValueError()
            return pair
        except Exception:
            raise ValueError("Invalid Gate credentials YAML") from None


if __name__ == "__main__":
    if not stat.S_ISFIFO(os.fstat(sys.stdout.fileno()).st_mode) and not stat.S_ISSOCK(os.fstat(sys.stdout.fileno()).st_mode):
        raise SystemExit("Credential output requires a private process pipe")
    key, secret = credentials()
    json.dump(dict(apiKey=key, secret=secret), sys.stdout)
