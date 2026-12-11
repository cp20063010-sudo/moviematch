import csv
import json
from pathlib import Path

SRC = Path("data/ml-latest-small/links.csv")
DST = Path("app/data/tmdb_links.json")

mapping = {}
if SRC.exists():
    with SRC.open("r", encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            mid = (row.get("movieId") or "").strip()
            imdb = (row.get("imdbId") or "").strip()
            tmdb_raw = (row.get("tmdbId") or "").strip()
            if not mid:
                continue
            entry = {}
            if imdb:
                entry["imdb"] = imdb
            if tmdb_raw.isdigit():
                entry["tmdb"] = int(tmdb_raw)
            if entry:
                mapping[mid] = entry

DST.parent.mkdir(parents=True, exist_ok=True)
DST.write_text(json.dumps(mapping, separators=(",", ":")), encoding="utf-8")
print(f"[OK] Da tao {DST} voi {len(mapping):,} bo phim ({DST.stat().st_size / 1024:.1f} KB)")
