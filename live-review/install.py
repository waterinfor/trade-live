"""Stage a reviewed runner update, check with Node, then switch each file atomically."""
import os
import subprocess
from pathlib import Path

os.umask(0o077)
home = Path.home() / "gate-io"
base = home/"live-review"
node = home/"moni-trade/bin/node"
staged = []
for coin,folder,minutes in [("btc",home/"btc-live/btc15-dual-5lots",15), ("zec",home/"zec-live",60)]:
    path = folder/(coin+"-run.mjs")
    original = path.read_text()
    if "reviewHooks" in original:
        continue
    backup = base/(path.name+".orig")
    if backup.exists() and backup.read_text() != original:
        raise ValueError("Runner changed since backup")
    backup.write_text(original)
    prefix = "  const row = source.prepare("
    assert original.count(prefix)==1 and original.count("  const status = await executeTarget(")==1
    query = original.split(prefix)[1].split(").get();")[0]
    old = prefix + query + ").get();"
    assert old in original and "ORDER BY bar_time DESC LIMIT 1" in query
    hook = os.path.relpath(base/"observe.mjs", folder)
    new = """  const reviewHooks = await import("""+repr(hook)+""").catch(() => null);
  const statement = source.prepare("""+query+""");
  const row = reviewHooks && mode === "--execute"
    ? await reviewHooks.readSignal(statement, """+str(minutes*60000)+""")
    : statement.get();"""
    modified = original.replace(old,new).replace("    const status = await executeTarget(",
        "    reviewHooks?.observe(venue, symbol, row.bar_time, target);\n    const status = await executeTarget(")
    temp = folder/(coin+"-review-stage.mjs")
    temp.write_text(modified)
    subprocess.run([node,"--check",temp],check=True)
    subprocess.run([node,temp,"--check"],timeout=35,check=True)
    staged.append((temp,path,original))

for temp,path,original in staged:
    if path.read_text()!=original:
        raise ValueError("Runner changed during staging")
    temp.replace(path)
    print("Updated",path.name)
