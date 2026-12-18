import datetime as dt
import gzip
import os
import shutil
import sqlite3
from pathlib import Path

os.umask(0o077)
base = Path(__file__).resolve().parent
home = Path.home() / "gate-io"
today = dt.date.today()
folder = base/"backup"/today.isoformat()
folder.mkdir(parents=True, exist_ok=True)
sources = {"btc": home/"btc-live/execution.sqlite", "zec": home/"zec-live/execution.sqlite",
           "btc-signals": home/"btc-live/signals.sqlite", "zec-signals": home/"zec-live/signals.sqlite",
           "review": base/"live-analytics.sqlite"}
for name, path in sources.items():
    temp = folder/(name+".tmp")
    src = sqlite3.connect(path.as_uri()+"?mode=ro", uri=True)
    dest = sqlite3.connect(temp)
    src.backup(dest, pages=256)
    if dest.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
        raise RuntimeError(name+" backup verification failed")
    dest.close()
    src.close()
    with temp.open("rb") as data, gzip.open(folder/(name+".partial"),"wb",compresslevel=3) as out:
        shutil.copyfileobj(data,out)
    (folder/(name+".partial")).replace(folder/(name+".sqlite.gz"))
    temp.unlink()
for name in ("btc","zec"):
    with (home/(name+"-live/worker.log")).open("rb") as data, gzip.open(folder/(name+".log.gz"),"wb") as out:
        shutil.copyfileobj(data,out)
for path in base.glob("*.md"):
    shutil.copy2(path,folder/path.name)
for old in folder.parent.iterdir():
    if old.is_symlink() or not old.is_dir():
        continue
    try:
        age = (today-dt.date.fromisoformat(old.name)).days
    except ValueError:
        continue
    if age >= 7:
        for name in [k+".sqlite.gz" for k in sources]+["btc.log.gz","zec.log.gz"]:
            (old/name).unlink(missing_ok=True)
