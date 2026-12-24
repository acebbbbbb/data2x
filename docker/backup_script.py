#!/usr/bin/env python3
"""DATA2X /data/data2x consistent backup.

Strategy: SQLite online backup API (read-only connection, does not stop writes),
plus .d2xkey and the dbt project. Writes a .tar.gz per run, keeps the newest N,
verifies the archive by re-extracting it and running PRAGMA integrity_check.

Usage:
    python3 data2x_backup.py              # backup now
    python3 data2x_backup.py --list       # list backups
    python3 data2x_backup.py --verify F   # verify an existing archive
"""
import os
import sqlite3
import sys
import tarfile
import tempfile
import shutil
import time

SRC = "/data/data2x"
DBT = "/data/data2x-dbt"  # split 部署的 modeling 专属目录；旧单体仍在 SRC/dbt
DB = os.path.join(SRC, "data2x.db")
KEY = os.path.join(SRC, ".d2xkey")
PREFIX = "data2x-"
DST = "/data/backup"
KEEP = 14


def log(msg):
    print(time.strftime("%Y-%m-%d %H:%M:%S ") + msg, flush=True)


def db_facts(path):
    """integrity_check + per-table row counts for a sqlite file."""
    con = sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=30)
    try:
        ic = con.execute("PRAGMA integrity_check").fetchone()[0]
        tables = [r[0] for r in con.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
        counts = {}
        for t in tables:
            try:
                counts[t] = con.execute('SELECT count(*) FROM "%s"' % t).fetchone()[0]
            except Exception as exc:
                counts[t] = -1
        return ic, counts
    finally:
        con.close()


def snapshot(stage):
    """Consistent hot copy of the live DB via the sqlite backup API."""
    snap = os.path.join(stage, "data2x.db")
    src = sqlite3.connect("file:%s?mode=ro" % DB, uri=True, timeout=60)
    dst = sqlite3.connect(snap)
    try:
        src.backup(dst)
        # the snapshot must be a self-contained file, not rely on a WAL sidecar
        dst.execute("PRAGMA journal_mode=DELETE")
        dst.commit()
    finally:
        dst.close()
        src.close()
    return snap


def make_tar(stage, tag, out):
    with tarfile.open(out, "w:gz", compresslevel=6) as tf:
        tf.add(stage, arcname=tag)
    return out


def verify_tar(path):
    """Open the archive, extract the db and re-check it independently."""
    tmp = tempfile.mkdtemp(prefix="d2x-verify-", dir=DST)
    try:
        with tarfile.open(path, "r:gz") as tf:
            names = tf.getnames()
            if not any(n.endswith("/data2x.db") for n in names):
                return False, "archive has no data2x.db", {}
            # Do not trust archive member names/symlinks: a malicious tar could
            # write outside tmp. Reject absolute/traversal paths and links,
            # then extract only regular files/directories (works on Python <3.12
            # where extractall(filter=...) is unavailable).
            root = os.path.realpath(tmp)
            members = []
            for member in tf.getmembers():
                target = os.path.realpath(os.path.join(root, member.name))
                if os.path.commonpath([root, target]) != root:
                    return False, "archive member escapes target: %s" % member.name, {}
                if not (member.isfile() or member.isdir()) or member.issym() or member.islnk():
                    return False, "archive contains unsupported link/special member: %s" % member.name, {}
                members.append(member)
            tf.extractall(tmp, members=members)
        db = None
        for root, _dirs, files in os.walk(tmp):
            if "data2x.db" in files:
                db = os.path.join(root, "data2x.db")
                break
        if not db:
            return False, "extracted db not found", {}
        ic, counts = db_facts(db)
        if ic != "ok":
            return False, "restored db integrity_check=%s" % ic, counts
        return True, "ok", counts
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def backup():
    if not os.path.exists(DB):
        log("FATAL %s missing" % DB)
        return 2
    os.makedirs(DST, exist_ok=True)
    ts = time.strftime("%Y%m%d-%H%M%S")
    tag = "data2x-" + ts
    stage = os.path.join(DST, ".stage-" + ts)
    os.makedirs(stage, mode=0o700)
    t0 = time.time()
    try:
        snap = snapshot(stage)
        ic, counts = db_facts(snap)
        if ic != "ok":
            log("FATAL snapshot integrity_check=%s" % ic)
            return 3
        if os.path.exists(KEY):
            shutil.copy2(KEY, os.path.join(stage, ".d2xkey"))
            os.chmod(os.path.join(stage, ".d2xkey"), 0o600)
        dbt = DBT if os.path.isdir(DBT) else os.path.join(SRC, "dbt")
        if os.path.isdir(dbt) and os.listdir(dbt):
            shutil.copytree(dbt, os.path.join(stage, "dbt"), symlinks=True)
        with open(os.path.join(stage, "MANIFEST.txt"), "w") as fh:
            fh.write("tag=%s\n" % tag)
            fh.write("created=%s\n" % time.strftime("%Y-%m-%d %H:%M:%S"))
            fh.write("host=%s\n" % os.uname().nodename)
            fh.write("integrity_check=%s\n" % ic)
            fh.write("live_db_bytes=%d\n" % os.path.getsize(DB))
            fh.write("live_db_mtime=%s\n" % time.strftime(
                "%Y-%m-%d %H:%M:%S", time.localtime(os.path.getmtime(DB))))
            for k in sorted(counts):
                fh.write("rows.%s=%d\n" % (k, counts[k]))
        out = os.path.join(DST, tag + ".tar.gz")
        make_tar(stage, tag, out)
    finally:
        shutil.rmtree(stage, ignore_errors=True)

    ok, why, restored = verify_tar(out)
    if not ok:
        log("FATAL verify failed: %s (%s)" % (out, why))
        return 4
    for t in sorted(counts):
        if t in restored and counts[t] != restored[t]:
            log("FATAL row count mismatch on %s: live=%d restored=%d" % (t, counts[t], restored[t]))
            return 5

    olds = sorted(p for p in os.listdir(DST)
                  if p.startswith(PREFIX) and p.endswith(".tar.gz"))
    for p in olds[:-KEEP]:
        os.remove(os.path.join(DST, p))
        log("pruned %s" % p)
    log("OK %s  %.1f MB  %.1fs  integrity=%s  tables=%d  kept=%d" % (
        out, os.path.getsize(out) / 2 ** 20, time.time() - t0, ic, len(counts), min(len(olds), KEEP)))
    return 0


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--list":
        for p in sorted(os.listdir(DST)):
            if p.endswith(".tar.gz"):
                full = os.path.join(DST, p)
                print("%-40s %8.1f MB  %s" % (p, os.path.getsize(full) / 2 ** 20,
                      time.strftime("%Y-%m-%d %H:%M", time.localtime(os.path.getmtime(full)))))
        return 0
    if len(sys.argv) > 2 and sys.argv[1] == "--verify":
        ok, why, counts = verify_tar(sys.argv[2])
        print("verify %s: %s (%s), tables=%d" % (sys.argv[2], "OK" if ok else "FAIL", why, len(counts)))
        return 0 if ok else 1
    return backup()


if __name__ == "__main__":
    sys.exit(main())
