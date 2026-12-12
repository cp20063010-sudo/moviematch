import random
import re
import time
from collections import Counter, defaultdict
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.artwork import get_movie_artwork
from app.database import SessionLocal, get_db
from app.queries import (
    GET_ALL_MOVIES_LIGHT,
    GET_DIRECT_SIMILARITY,
    GET_FEATURED_MOVIES,
    GET_MOVIE,
    GET_MOVIES_BY_IDS,
    GET_SIMILARITY_COUNTS,
    GET_SIMILAR_FOR_SEEDS,
    GET_SIMILAR_MOVIES,
    SEARCH_MOVIES,
)

BASE_DIR = Path(__file__).resolve().parent
YEAR_RE = re.compile(r"\((\d{4})\)\s*$")
CACHE_TTL_SECONDS = 600

app = FastAPI(
    title="MovieMatch Studio",
    description=(
        "He thong goi y phim MovieLens theo item-item collaborative filtering "
        "(Adjusted Cosine + Significance Weighting), ho tro Multi-Movie Taste Mixer, "
        "Cold-Start Fallback, so sanh phim, poster/backdrop Netflix va phan tich du lieu."
    ),
    version="2.1.0",
)

app.mount("/static", StaticFiles(directory=BASE_DIR / "static"), name="static")
templates = Jinja2Templates(directory=BASE_DIR / "templates")

_CATALOG_CACHE: dict = {"ts": 0.0, "movies": [], "by_id": {}, "genres": [], "global_mean": 3.5}
_STATS_CACHE: dict = {"ts": 0.0, "data": None}


class MixSeedItem(BaseModel):
    movie_id: int = Field(ge=1)
    weight: float = Field(default=1.0, ge=0.25, le=3.0)


class MixRequest(BaseModel):
    items: list[MixSeedItem] = Field(min_length=1, max_length=5)
    limit: int = Field(default=20, ge=1, le=30)


def parse_year(title: str) -> int | None:
    match = YEAR_RE.search(title or "")
    if not match:
        return None
    year = int(match.group(1))
    return year if 1880 <= year <= 2030 else None


def split_genres(genres_raw: str) -> list[str]:
    if not genres_raw or genres_raw == "(no genres listed)":
        return []
    return [g.strip() for g in genres_raw.split("|") if g.strip() and g.strip() != "(no genres listed)"]


def enrich_movie(row: dict) -> dict:
    item = dict(row)
    title = str(item.get("title", ""))
    item["year"] = parse_year(title)
    item["genre_list"] = split_genres(str(item.get("genres", "")))
    item["average_rating"] = round(float(item.get("average_rating") or 0.0), 4)
    item["rating_count"] = int(item.get("rating_count") or 0)
    return item


def weighted_rating(avg: float, count: int, global_mean: float, m: float = 25.0) -> float:
    if count <= 0:
        return 0.0
    return (count / (count + m)) * avg + (m / (count + m)) * global_mean


def get_catalog_cache(db: Session) -> dict:
    now = time.time()
    if _CATALOG_CACHE["movies"] and (now - _CATALOG_CACHE["ts"]) < CACHE_TTL_SECONDS:
        return _CATALOG_CACHE

    rows = db.execute(GET_ALL_MOVIES_LIGHT).mappings().all()
    if not rows:
        return {"ts": 0.0, "movies": [], "genres": [], "global_mean": 3.5}

    movies = [enrich_movie(dict(r)) for r in rows]
    rated = [m for m in movies if m["rating_count"] > 0]
    total_votes = sum(m["rating_count"] for m in rated)
    global_mean = (
        sum(m["average_rating"] * m["rating_count"] for m in rated) / total_votes
        if total_votes > 0
        else 3.5
    )

    genre_counter: Counter[str] = Counter()
    for m in movies:
        m["weighted_score"] = round(
            weighted_rating(m["average_rating"], m["rating_count"], global_mean, m=25.0), 4
        )
        for g in m["genre_list"]:
            genre_counter[g] += 1

    sorted_genres = [g for g, _ in genre_counter.most_common()]
    _CATALOG_CACHE["ts"] = now
    _CATALOG_CACHE["movies"] = movies
    _CATALOG_CACHE["by_id"] = {int(m["movie_id"]): m["title"] for m in movies}
    _CATALOG_CACHE["genres"] = sorted_genres
    _CATALOG_CACHE["global_mean"] = global_mean
    return _CATALOG_CACHE


def compute_cold_start_fallback(movie: dict, catalog: dict, limit: int = 12) -> list[dict]:
    seed_genres = set(split_genres(str(movie.get("genres", ""))))
    if not seed_genres:
        return []

    target_id = int(movie["movie_id"])
    scored = []
    for cand in catalog["movies"]:
        if cand["movie_id"] == target_id or cand["rating_count"] < 15:
            continue
        cand_genres = set(cand["genre_list"])
        if not cand_genres:
            continue
        overlap = len(seed_genres & cand_genres)
        if overlap == 0:
            continue
        jaccard = overlap / len(seed_genres | cand_genres)
        quality = cand["weighted_score"] / 5.0
        score = 0.65 * jaccard + 0.35 * quality
        scored.append((score, cand["rating_count"], cand, jaccard))

    scored.sort(key=lambda x: (x[0], x[1]), reverse=True)
    results = []
    for idx, (score, _, cand, jaccard) in enumerate(scored[:limit], start=1):
        results.append(
            {
                "movie_id": cand["movie_id"],
                "title": cand["title"],
                "genres": cand["genres"],
                "genre_list": cand["genre_list"],
                "year": cand["year"],
                "average_rating": cand["average_rating"],
                "rating_count": cand["rating_count"],
                "similarity": round(score, 4),
                "genre_overlap": round(jaccard * 100, 1),
                "common_raters": 0,
                "rank": idx,
                "is_fallback": True,
            }
        )
    return results


def row_to_dict(row):
    return dict(row) if row is not None else None


@app.get("/", response_class=HTMLResponse, include_in_schema=False)
def home(
    request: Request,
    q: str = Query(default="", max_length=100),
    db: Session = Depends(get_db),
):
    movies = []
    clean_query = q.strip()
    if clean_query:
        rows = db.execute(
            SEARCH_MOVIES,
            {"pattern": f"%{clean_query}%", "limit": 24},
        ).mappings().all()
        movies = [enrich_movie(dict(r)) for r in rows]

    catalog = get_catalog_cache(db)
    featured_rows = db.execute(GET_FEATURED_MOVIES, {"limit": 12}).mappings().all()
    featured = [enrich_movie(dict(r)) for r in featured_rows]

    return templates.TemplateResponse(
        request=request,
        name="index.html",
        context={
            "query": clean_query,
            "movies": movies,
            "featured": featured,
            "genres": catalog["genres"],
            "total_movies": len(catalog["movies"]),
        },
    )


@app.get(
    "/recommendations/{movie_id}",
    response_class=HTMLResponse,
    include_in_schema=False,
)
def recommendation_page(
    request: Request,
    movie_id: int,
    db: Session = Depends(get_db),
):
    movie_row = db.execute(GET_MOVIE, {"movie_id": movie_id}).mappings().first()
    if movie_row is None:
        raise HTTPException(status_code=404, detail="Khong tim thay phim.")

    movie = enrich_movie(dict(movie_row))
    rec_rows = db.execute(
        GET_SIMILAR_MOVIES,
        {"movie_id": movie_id, "limit": 20},
    ).mappings().all()
    recommendations = [enrich_movie(dict(r)) for r in rec_rows]

    fallback_used = False
    if not recommendations:
        catalog = get_catalog_cache(db)
        recommendations = compute_cold_start_fallback(movie, catalog, limit=12)
        fallback_used = len(recommendations) > 0

    rec_genres = sorted({g for item in recommendations for g in item.get("genre_list", [])})

    return templates.TemplateResponse(
        request=request,
        name="recommendations.html",
        context={
            "movie": movie,
            "recommendations": recommendations,
            "fallback_used": fallback_used,
            "rec_genres": rec_genres,
        },
    )


@app.get("/api/movies/browse", tags=["Movies"])
def browse_movies_api(
    q: str = Query(default="", max_length=100),
    genre: str = Query(default="", max_length=40),
    decade: str = Query(default="", max_length=20),
    sort: str = Query(default="popular", max_length=24),
    limit: int = Query(default=24, ge=1, le=60),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
):
    catalog = get_catalog_cache(db)
    items = catalog["movies"]

    clean_q = q.strip().lower()
    if clean_q:
        items = [m for m in items if clean_q in m["title"].lower()]

    clean_genre = genre.strip()
    if clean_genre:
        items = [m for m in items if clean_genre in m["genre_list"]]

    clean_decade = decade.strip().lower()
    if clean_decade == "2010s":
        items = [m for m in items if m["year"] and 2010 <= m["year"] <= 2019]
    elif clean_decade == "2000s":
        items = [m for m in items if m["year"] and 2000 <= m["year"] <= 2009]
    elif clean_decade == "1990s":
        items = [m for m in items if m["year"] and 1990 <= m["year"] <= 1999]
    elif clean_decade == "1980s":
        items = [m for m in items if m["year"] and 1980 <= m["year"] <= 1989]
    elif clean_decade == "classic":
        items = [m for m in items if m["year"] and m["year"] < 1980]

    if sort == "hidden_gems":
        items = [m for m in items if 12 <= m["rating_count"] <= 60 and m["average_rating"] >= 3.85]
        items = sorted(items, key=lambda m: (m["average_rating"], m["rating_count"]), reverse=True)
    elif sort == "top_rated":
        items = [m for m in items if m["rating_count"] >= 20]
        items = sorted(items, key=lambda m: (m["weighted_score"], m["rating_count"]), reverse=True)
    elif sort == "newest":
        items = sorted(items, key=lambda m: (m["year"] or 0, m["rating_count"]), reverse=True)
    elif sort == "random":
        pool = [m for m in items if m["rating_count"] >= 20] or list(items)
        random.shuffle(pool)
        items = pool
    else:
        items = sorted(items, key=lambda m: (m["rating_count"], m["average_rating"]), reverse=True)

    total = len(items)
    page = items[offset : offset + limit]
    return {
        "total": total,
        "offset": offset,
        "limit": limit,
        "genres": catalog["genres"],
        "movies": page,
    }


@app.get("/api/movies/compare", tags=["Analytics"])
def compare_movies_api(
    movie_a: int = Query(ge=1),
    movie_b: int = Query(ge=1),
    db: Session = Depends(get_db),
):
    if movie_a == movie_b:
        raise HTTPException(status_code=400, detail="Vui long chon 2 bo phim khac nhau de so sanh.")

    row_a = db.execute(GET_MOVIE, {"movie_id": movie_a}).mappings().first()
    row_b = db.execute(GET_MOVIE, {"movie_id": movie_b}).mappings().first()
    if row_a is None or row_b is None:
        raise HTTPException(status_code=404, detail="Khong tim thay mot trong hai bo phim.")

    a = enrich_movie(dict(row_a))
    b = enrich_movie(dict(row_b))

    direct_rows = db.execute(GET_DIRECT_SIMILARITY, {"a": movie_a, "b": movie_b}).mappings().all()
    direct_ab = None
    direct_ba = None
    for d in direct_rows:
        if d["movie_id"] == movie_a and d["similar_movie_id"] == movie_b:
            direct_ab = dict(d)
        elif d["movie_id"] == movie_b and d["similar_movie_id"] == movie_a:
            direct_ba = dict(d)

    sim_a_rows = db.execute(GET_SIMILAR_MOVIES, {"movie_id": movie_a, "limit": 20}).mappings().all()
    sim_b_rows = db.execute(GET_SIMILAR_MOVIES, {"movie_id": movie_b, "limit": 20}).mappings().all()

    map_a = {r["movie_id"]: enrich_movie(dict(r)) for r in sim_a_rows}
    map_b = {r["movie_id"]: enrich_movie(dict(r)) for r in sim_b_rows}

    shared_ids = (set(map_a.keys()) & set(map_b.keys())) - {movie_a, movie_b}
    shared_neighbors = []
    for sid in shared_ids:
        item_a = map_a[sid]
        item_b = map_b[sid]
        avg_sim = (float(item_a["similarity"]) + float(item_b["similarity"])) / 2.0
        shared_neighbors.append(
            {
                "movie_id": sid,
                "title": item_a["title"],
                "genres": item_a["genres"],
                "genre_list": item_a["genre_list"],
                "year": item_a["year"],
                "average_rating": item_a["average_rating"],
                "rating_count": item_a["rating_count"],
                "similarity_to_a": round(float(item_a["similarity"]), 4),
                "similarity_to_b": round(float(item_b["similarity"]), 4),
                "avg_similarity": round(avg_sim, 4),
            }
        )
    shared_neighbors.sort(key=lambda x: x["avg_similarity"], reverse=True)

    genres_a = set(a["genre_list"])
    genres_b = set(b["genre_list"])
    shared_genres = sorted(genres_a & genres_b)
    union_genres = genres_a | genres_b
    genre_jaccard = (len(shared_genres) / len(union_genres)) if union_genres else 0.0

    direct_score = max(
        float(direct_ab["similarity"]) if direct_ab else 0.0,
        float(direct_ba["similarity"]) if direct_ba else 0.0,
    )
    neighbor_overlap_ratio = len(shared_neighbors) / 20.0
    compatibility_pct = round(
        min(100.0, (direct_score * 65.0 + neighbor_overlap_ratio * 25.0 + genre_jaccard * 30.0)),
        1,
    )

    return {
        "movie_a": a,
        "movie_b": b,
        "direct_edge": {
            "a_to_b": direct_ab,
            "b_to_a": direct_ba,
            "max_similarity": round(direct_score, 4),
        },
        "genre_overlap": {
            "shared": shared_genres,
            "only_a": sorted(genres_a - genres_b),
            "only_b": sorted(genres_b - genres_a),
            "jaccard_pct": round(genre_jaccard * 100, 1),
        },
        "shared_neighbors": shared_neighbors,
        "compatibility_pct": compatibility_pct,
    }


@app.post("/api/recommendations/mix", tags=["Recommendations"])
def mix_recommendations_api(
    payload: MixRequest,
    db: Session = Depends(get_db),
):
    weight_by_id: dict[int, float] = {}
    for item in payload.items:
        weight_by_id[item.movie_id] = item.weight

    seed_ids = list(weight_by_id.keys())
    seed_rows = db.execute(GET_MOVIES_BY_IDS, {"movie_ids": seed_ids}).mappings().all()
    if not seed_rows:
        raise HTTPException(status_code=404, detail="Khong tim thay phim goc nao hop le.")

    seeds_by_id = {int(r["movie_id"]): enrich_movie(dict(r)) for r in seed_rows}
    valid_seed_ids = [sid for sid in seed_ids if sid in seeds_by_id]
    total_weight = sum(weight_by_id[sid] for sid in valid_seed_ids)

    edge_rows = db.execute(GET_SIMILAR_FOR_SEEDS, {"seed_ids": valid_seed_ids}).mappings().all()

    candidates: dict[int, dict] = {}
    for row in edge_rows:
        cand_id = int(row["movie_id"])
        seed_id = int(row["seed_movie_id"])
        if cand_id in seeds_by_id:
            continue

        sim = float(row["similarity"])
        common = int(row["common_raters"])
        w = weight_by_id[seed_id]

        if cand_id not in candidates:
            entry = enrich_movie(dict(row))
            entry["weighted_sum"] = 0.0
            entry["total_common_raters"] = 0
            entry["matched_seeds"] = []
            candidates[cand_id] = entry

        cand = candidates[cand_id]
        cand["weighted_sum"] += sim * w
        cand["total_common_raters"] += common
        cand["matched_seeds"].append(
            {
                "movie_id": seed_id,
                "title": seeds_by_id[seed_id]["title"],
                "similarity": round(sim, 4),
                "common_raters": common,
                "weight": w,
            }
        )

    ranked = []
    for cand in candidates.values():
        matched_count = len(cand["matched_seeds"])
        base_score = cand["weighted_sum"] / total_weight if total_weight > 0 else 0.0
        consensus_boost = 1.0 + 0.18 * (matched_count - 1)
        mix_score = min(1.0, base_score * consensus_boost)
        cand["matched_count"] = matched_count
        cand["mix_score"] = round(mix_score, 4)
        cand["matched_seeds"].sort(key=lambda s: s["similarity"], reverse=True)
        ranked.append(cand)

    ranked.sort(
        key=lambda c: (c["matched_count"], c["mix_score"], c["total_common_raters"], c["average_rating"]),
        reverse=True,
    )

    output = []
    for idx, cand in enumerate(ranked[: payload.limit], start=1):
        output.append(
            {
                "rank": idx,
                "movie_id": cand["movie_id"],
                "title": cand["title"],
                "genres": cand["genres"],
                "genre_list": cand["genre_list"],
                "year": cand["year"],
                "average_rating": cand["average_rating"],
                "rating_count": cand["rating_count"],
                "mix_score": cand["mix_score"],
                "matched_count": cand["matched_count"],
                "total_common_raters": cand["total_common_raters"],
                "matched_seeds": cand["matched_seeds"],
            }
        )

    seeds_out = [
        {**seeds_by_id[sid], "weight": weight_by_id[sid]}
        for sid in valid_seed_ids
    ]
    return {
        "seeds": seeds_out,
        "recommendations": output,
    }


@app.get("/api/stats", tags=["Analytics"])
def dataset_stats_api(db: Session = Depends(get_db)):
    now = time.time()
    if _STATS_CACHE["data"] and (now - _STATS_CACHE["ts"]) < CACHE_TTL_SECONDS:
        return _STATS_CACHE["data"]

    catalog = get_catalog_cache(db)
    movies = catalog["movies"]
    sim_row = db.execute(GET_SIMILARITY_COUNTS).mappings().first() or {}

    genre_counts: Counter[str] = Counter()
    genre_rating_sum: defaultdict[str, float] = defaultdict(float)
    genre_rated_count: Counter[str] = Counter()
    decade_counts: Counter[str] = Counter()

    for m in movies:
        for g in m["genre_list"]:
            genre_counts[g] += 1
            if m["rating_count"] > 0:
                genre_rating_sum[g] += m["average_rating"]
                genre_rated_count[g] += 1
        y = m["year"]
        if y:
            dec = f"{(y // 10) * 10}s" if y >= 1950 else "<1950"
            decade_counts[dec] += 1

    top_genres = [
        {
            "genre": g,
            "count": count,
            "avg_rating": round(
                genre_rating_sum[g] / genre_rated_count[g], 2
            ) if genre_rated_count[g] else 0.0,
        }
        for g, count in genre_counts.most_common(12)
    ]

    decade_order = ["<1950", "1950s", "1960s", "1970s", "1980s", "1990s", "2000s", "2010s"]
    decades = [
        {"decade": d, "count": decade_counts.get(d, 0)}
        for d in decade_order
        if decade_counts.get(d, 0) > 0
    ]

    top_classics = sorted(
        [m for m in movies if m["rating_count"] >= 50],
        key=lambda m: (m["weighted_score"], m["rating_count"]),
        reverse=True,
    )[:8]

    hidden_gems = sorted(
        [m for m in movies if 12 <= m["rating_count"] <= 55 and m["average_rating"] >= 4.0],
        key=lambda m: (m["average_rating"], m["rating_count"]),
        reverse=True,
    )[:8]

    total_movies = len(movies)
    covered_movies = int(sim_row.get("covered_movies") or 0)
    total_edges = int(sim_row.get("total_edges") or 0)
    total_ratings = sum(m["rating_count"] for m in movies)

    data = {
        "summary": {
            "total_movies": total_movies,
            "covered_movies": covered_movies,
            "coverage_pct": round((covered_movies / total_movies) * 100, 1) if total_movies else 0.0,
            "total_edges": total_edges,
            "total_ratings": total_ratings,
            "global_mean_rating": round(catalog["global_mean"], 2),
            "avg_similarity": round(float(sim_row.get("avg_similarity") or 0.0), 4),
            "avg_common_raters": round(float(sim_row.get("avg_common_raters") or 0.0), 1),
        },
        "top_genres": top_genres,
        "decades": decades,
        "top_classics": top_classics,
        "hidden_gems": hidden_gems,
    }
    if total_movies > 0:
        _STATS_CACHE["ts"] = now
        _STATS_CACHE["data"] = data
    return data


@app.get("/api/movies", tags=["Movies"])
def search_movies_api(
    q: str = Query(min_length=1, max_length=100),
    limit: int = Query(default=10, ge=1, le=50),
    db: Session = Depends(get_db),
):
    rows = db.execute(
        SEARCH_MOVIES,
        {"pattern": f"%{q.strip()}%", "limit": limit},
    ).mappings().all()
    return [enrich_movie(dict(row)) for row in rows]


@app.get("/api/movies/{movie_id}/similar", tags=["Recommendations"])
def similar_movies_api(
    movie_id: int,
    limit: int = Query(default=20, ge=1, le=20),
    db: Session = Depends(get_db),
):
    movie_row = db.execute(GET_MOVIE, {"movie_id": movie_id}).mappings().first()
    if movie_row is None:
        raise HTTPException(status_code=404, detail="Khong tim thay phim.")

    movie = enrich_movie(dict(movie_row))
    rows = db.execute(
        GET_SIMILAR_MOVIES,
        {"movie_id": movie_id, "limit": limit},
    ).mappings().all()
    recommendations = [enrich_movie(dict(row)) for row in rows]

    fallback_used = False
    fallback_recs = []
    if not recommendations:
        catalog = get_catalog_cache(db)
        fallback_recs = compute_cold_start_fallback(movie, catalog, limit=min(limit, 12))
        fallback_used = len(fallback_recs) > 0

    return {
        "movie": movie,
        "recommendations": recommendations,
        "fallback_used": fallback_used,
        "fallback_recommendations": fallback_recs,
    }


@app.get("/api/movies/{movie_id}/artwork", tags=["Movies"])
def movie_artwork_api(
    movie_id: int,
    detail: bool = Query(default=False),
):
    title = _CATALOG_CACHE["by_id"].get(movie_id)
    if title is None:
        with SessionLocal() as db:
            movie_row = db.execute(GET_MOVIE, {"movie_id": movie_id}).mappings().first()
            if movie_row is None:
                raise HTTPException(status_code=404, detail="Khong tim thay phim.")
            title = str(movie_row["title"])
    return get_movie_artwork(movie_id, title, include_detail=detail)


@app.get("/health", include_in_schema=False)
def health(db: Session = Depends(get_db)):
    db.execute(text("SELECT 1"))
    return {"status": "ok", "database": "connected"}


from app.movie_auth import attach_movie_auth  # noqa: E402

attach_movie_auth(app)
