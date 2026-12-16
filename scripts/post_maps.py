#!/usr/bin/env python3
"""
post_maps.py — publish maps from the Mac to the public library on meshmobility.com.

The Mac folder ~/code/MeshMobility/mesh_mobility_maps/ and its library.json are the
master list of public maps. The site serves Andi's library/drafts/ and its library.json.

    python3 scripts/post_maps.py                       # re-post listed maps that changed
    python3 scripts/post_maps.py TX_Garland_2026-12-15.jpd MO_KansasCity_2026-12-15.jpd
                                                       # add these maps to the library, then post
    python3 scripts/post_maps.py --unlisted            # maps on the Mac not yet in the library
    python3 scripts/post_maps.py --dry-run [maps...]   # show what would happen, change nothing

Rules:
  - Only maps being posted get their library entry recomputed; other entries are left alone.
  - Never deletes anything on Andi (Andi also holds maps saved through the site).
  - Refuses to overwrite an Andi map that is newer than the Mac copy; it names it instead.
  - Backs up every Andi file it replaces to library/backup-<UTC stamp>.tgz first.
  - A new map's entry is computed from the file (stations, circles, center, size, date);
    an existing entry keeps its hand-set country/state/city/developer.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import subprocess
import sys

MAPS_DIR = os.path.expanduser(os.environ.get("MM_MAPS_DIR", "~/code/MeshMobility/mesh_mobility_maps"))
HOST = os.environ.get("MM_HOST", "andi")
REMOTE_DIR = os.environ.get("MM_REMOTE_DIR", "/opt/andi/apps/mesh_mobility/library/drafts")
INDEX = "library.json"

US_STATES = set("""AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE
NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY""".split())


def md5(path: str) -> str:
    with open(path, "rb") as f:
        return hashlib.md5(f.read()).hexdigest()


def ssh(cmd: str, stdin: bytes | None = None) -> str:
    r = subprocess.run(["ssh", "-o", "ConnectTimeout=10", HOST, cmd], input=stdin, capture_output=True)
    if r.returncode != 0:
        sys.exit(f"ssh {HOST} failed: {r.stderr.decode().strip()}")
    return r.stdout.decode()


def remote_state(names: list[str]) -> dict[str, tuple[str, float]]:
    """{filename: (md5, mtime)} for the named files that exist on Andi."""
    out = ssh(f"cd {REMOTE_DIR} && for f in " + " ".join(f"'{n}'" for n in names) +
              "; do [ -f \"$f\" ] && echo \"$(md5sum \"$f\" | cut -c1-32) $(stat -c %Y \"$f\") $f\"; done")
    state = {}
    for line in out.splitlines():
        h, mtime, name = line.split(" ", 2)
        state[name] = (h, float(mtime))
    return state


def entry_for(filename: str, old: dict | None) -> dict:
    """Library entry computed from the .jpd; hand-set naming fields survive from the old entry."""
    path = os.path.join(MAPS_DIR, filename)
    with open(path) as f:
        data = json.load(f)
    structs = data.get("structures", [])
    if not structs:
        raise ValueError(f"{filename}: no structures — not a map, or an empty one")
    lats = [s["center_lat"] for s in structs if s.get("center_lat") is not None]
    lons = [s["center_lon"] for s in structs if s.get("center_lon") is not None]
    name = filename[:-4]
    parts = name.split("_")
    date = parts[-1] if len(parts) > 1 and len(parts[-1]) == 10 and parts[-1][4] == "-" else ""
    words = parts[:-1] if date else parts
    if words and words[0] in US_STATES:
        country, state, words = "US", words[0], words[1:]
    else:
        country, state, words = (words[0], "", words[1:]) if len(words) > 1 else ("", "", words)
    city = " ".join(words) + (f" {date[5:]}" if date else "")
    e = {
        "filename": filename,
        "country": country,
        "state": state,
        "city": city.strip(),
        "name": name,
        "stations": sum(1 for s in structs if s.get("structure_type") == "station"),
        "circles": sum(1 for s in structs if s.get("structure_type") == "traffic_circle"),
        "total": len(structs),
        "center_lat": round(sum(lats) / len(lats), 4) if lats else None,
        "center_lon": round(sum(lons) / len(lons), 4) if lons else None,
        "size_kb": round(os.path.getsize(path) / 1024),
        "modified": dt.datetime.fromtimestamp(os.path.getmtime(path), dt.timezone.utc).strftime("%Y-%m-%d"),
        "developer": "JPods",
    }
    if old:
        for k in ("country", "state", "city", "developer"):
            if k in old:
                e[k] = old[k]
    return e


def main() -> None:
    ap = argparse.ArgumentParser(description="Publish Mac maps to meshmobility.com's library.")
    ap.add_argument("maps", nargs="*", help=".jpd files in the maps folder to add to the library")
    ap.add_argument("--dry-run", action="store_true", help="show the plan; change nothing")
    ap.add_argument("--unlisted", action="store_true", help="list Mac maps not in the library")
    args = ap.parse_args()

    index_path = os.path.join(MAPS_DIR, INDEX)
    with open(index_path) as f:
        index = json.load(f)
    listed = {e["filename"]: e for e in index["networks"]}

    if args.unlisted:
        for fn in sorted(os.listdir(MAPS_DIR)):
            if fn.endswith(".jpd") and fn not in listed:
                print(fn)
        return

    for m in args.maps:
        m = os.path.basename(m)
        if not m.endswith(".jpd") or not os.path.isfile(os.path.join(MAPS_DIR, m)):
            sys.exit(f"Not a map in {MAPS_DIR}: {m}")

    names = list(dict.fromkeys(list(listed) + [os.path.basename(m) for m in args.maps]))
    missing = [n for n in names if not os.path.isfile(os.path.join(MAPS_DIR, n))]
    if missing:
        sys.exit("Listed in library.json but not on the Mac: " + ", ".join(missing))

    remote = remote_state(names + [INDEX])
    to_send, refused = [], []
    for n in names:
        local = os.path.join(MAPS_DIR, n)
        r = remote.get(n)
        if r and r[0] == md5(local):
            continue
        if r and r[1] > os.path.getmtime(local):
            refused.append(n)
            continue
        to_send.append(n)

    # Recompute entries only for maps being posted; every other entry stays as it is.
    entries = dict(listed)
    for n in to_send:
        entries[n] = entry_for(n, listed.get(n))
    new_index = {**index, "networks": [entries[n] for n in names]}  # existing order; new maps last
    index_edited = new_index != index
    index_changed = index_edited or md5(index_path) != remote.get(INDEX, ("",))[0]

    added = [n for n in names if n not in listed]
    print(f"Library: {len(names)} maps ({len(added)} added). To post: {len(to_send)}"
          f"{', plus library.json' if index_changed else ''}.")
    for n in to_send:
        print(f"  {'new ' if n not in remote else 'upd '} {n}")
    for n in refused:
        print(f"  SKIP {n}: Andi's copy is newer than the Mac's — pull it or touch the Mac copy first")
    if args.dry_run:
        print("Dry run: nothing changed.")
        return
    if not to_send and not index_changed:
        print(f"Nothing posted; {len(refused)} skipped." if refused
              else "meshmobility.com already matches the Mac library.")
        return

    # Write the Mac index first: it is the master.
    if index_edited:
        with open(index_path, "w") as f:
            json.dump(new_index, f, indent=2, ensure_ascii=False)
            f.write("\n")

    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    replaced = [n for n in to_send if n in remote] + ([INDEX] if INDEX in remote else [])
    ssh(f"cd {REMOTE_DIR} && tar czf ../backup-{stamp}.tgz " + " ".join(f"'{n}'" for n in replaced))
    tar = subprocess.run(["tar", "--no-xattrs", "-cf", "-", "-C", MAPS_DIR, *to_send, INDEX],
                         capture_output=True, check=True).stdout
    ssh(f"cd {REMOTE_DIR} && tar xf - 2>/dev/null", stdin=tar)

    after = remote_state(to_send + [INDEX])
    bad = [n for n in to_send + [INDEX] if after.get(n, ("",))[0] != md5(os.path.join(MAPS_DIR, n))]
    if bad:
        sys.exit("Posted but checksums do not match on Andi: " + ", ".join(bad))
    print(f"Posted {len(to_send)} map(s) and library.json; backup library/backup-{stamp}.tgz. "
          f"Live at https://meshmobility.com/library")


if __name__ == "__main__":
    main()
