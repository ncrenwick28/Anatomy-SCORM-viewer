#!/usr/bin/env python3
"""Builds the compact anatomy names index the authoring app loads for annotation autocomplete.

Input:  data/anatomy/anatomy.sqlite.gz  (built from FMA, Uberon and Wikidata by the anatomy-meta-app project)
Output: public/anatomy/anatomy-names.v1.json.gz

The index holds names, Latin names, synonyms, abbreviations, kinds, systems/regions, TA98 ids and English
Wikipedia titles. It holds no Wikipedia text: descriptions are fetched when a lecturer picks a structure.

Usage: python3 scripts/build-anatomy-index.py [path/to/anatomy.sqlite.gz]
"""
import gzip
import json
import shutil
import sqlite3
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "data" / "anatomy" / "anatomy.sqlite.gz"
OUT = ROOT / "public" / "anatomy" / "anatomy-names.v1.json.gz"

# Alternative-name kinds, as stored in the index ("a" rows): 0 English synonym, 1 Latin name, 2 Latin synonym,
# 3 abbreviation, 4 UK-spelling synonym.
ALT_KIND = {("synonym", "en"): 0, ("preferred", "la"): 1, ("synonym", "la"): 2, ("abbrev", "en"): 3,
            ("synonym", "en-GB"): 4}


def main() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        db_path = Path(tmp) / "anatomy.sqlite"
        with gzip.open(SOURCE, "rb") as src, open(db_path, "wb") as dst:
            shutil.copyfileobj(src, dst)
        conn = sqlite3.connect(db_path)
        meta = dict(conn.execute("SELECT key, value FROM meta"))
        nodes = conn.execute("SELECT id, name_uk FROM tree_nodes ORDER BY tree, sort, id").fetchall()
        node_index = {node_id: i for i, (node_id, _) in enumerate(nodes)}
        kinds = [k for (k,) in conn.execute("SELECT DISTINCT kind FROM structures ORDER BY kind")]
        kind_index = {k: i for i, k in enumerate(kinds)}
        rows = conn.execute(
            """SELECT id, name_uk, name_us, name_latin, kind, wikipedia_title, ta98_id, system_node, region_node
               FROM structures ORDER BY rank DESC, name_uk""").fetchall()
        s_index = {}
        structures = []
        for sid, uk, us, latin, kind, wiki, ta98, system, region in rows:
            s_index[sid] = len(structures)
            structures.append([
                sid, uk, "" if us == uk else us, latin or "", kind_index[kind],
                "" if not wiki else ("=" if wiki == us else wiki), ta98 or "",
                node_index.get(system, -1), node_index.get(region, -1)])
        alts = []
        seen = set()
        for sid, uk, us, latin, *_ in rows:
            seen.add((sid, uk.lower()))
            seen.add((sid, us.lower()))
        for sid, name, kind, lang in conn.execute(
                "SELECT structure_id, name, kind, lang FROM names ORDER BY rowid"):
            code = ALT_KIND.get((kind, lang))
            if code is None or sid not in s_index:
                continue
            key = (sid, name.lower())
            if key in seen:
                continue
            seen.add(key)
            alts.append([s_index[sid], name, code])
        index = {
            "v": 1,
            "builtAt": meta.get("built_at", ""),
            "attribution": meta.get("attribution", ""),
            "kinds": kinds,
            "nodes": [name for _, name in nodes],
            "s": structures,
            "a": alts,
        }
        OUT.parent.mkdir(parents=True, exist_ok=True)
        data = json.dumps(index, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        with gzip.GzipFile(OUT, "wb", compresslevel=9, mtime=0) as f:
            f.write(data)
        print(f"{len(structures)} structures, {len(alts)} alternative names; "
              f"{len(data) / 1e6:.1f} MB JSON, {OUT.stat().st_size / 1e6:.2f} MB gzipped -> {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
