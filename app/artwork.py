import json
import os
import re
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
LINKS_FILE = BASE_DIR / "data" / "tmdb_links.json"

YEAR_RE = re.compile(r"\((\d{4})\)\s*$")
TRAILING_ARTICLE_RE = re.compile(r"^(.+),\s*(The|A|An)$", re.IGNORECASE)
PARENS_RE = re.compile(r"\s*\([^)]*\)")
NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
AMAZON_V1_RE = re.compile(r"\._V1_[^.]*\.jpg$", re.IGNORECASE)

_LINKS_MAP: dict[str, dict] | None = None
_CACHE: dict[int, tuple[float, dict]] = {}
_CACHE_LOCK = threading.Lock()

CACHE_TTL = 86400  # 24h
NEGATIVE_TTL = 3600  # 1h
MAX_CACHE_SIZE = 2500
USER_AGENT = "MovieMatchStudio/2.1 (+https://github.com/moviematch)"


def _build_ssl_context() -> ssl.SSLContext:
    for mod_name in ("certifi", "pip._vendor.certifi"):
        try:
            mod = __import__(mod_name, fromlist=["where"])
            cafile = mod.where()
            if cafile:
                return ssl.create_default_context(cafile=cafile)
        except Exception:
            continue
    return ssl.create_default_context()


_SSL_CONTEXT = _build_ssl_context()


def _load_links() -> dict[str, dict]:
    global _LINKS_MAP
    if _LINKS_MAP is not None:
        return _LINKS_MAP
    if LINKS_FILE.exists():
        try:
            _LINKS_MAP = json.loads(LINKS_FILE.read_text(encoding="utf-8"))
            return _LINKS_MAP
        except Exception:
            pass
    _LINKS_MAP = {}
    return _LINKS_MAP


def clean_movielens_title(raw_title: str) -> tuple[str, int | None]:
    text = (raw_title or "").strip()
    year = None
    m = YEAR_RE.search(text)
    if m:
        year = int(m.group(1))
        text = text[: m.start()].strip()

    # Remove secondary/foreign titles in parentheses e.g. "Spirited Away (Sen to Chihiro...)"
    primary = PARENS_RE.sub("", text).strip() or text

    # Move trailing articles: "Matrix, The" -> "The Matrix"
    art = TRAILING_ARTICLE_RE.match(primary)
    if art:
        primary = f"{art.group(2)} {art.group(1)}".strip()

    return primary, year


def _norm(text: str) -> str:
    return NON_ALNUM_RE.sub(" ", (text or "").lower()).strip()


def _http_get_json(url: str, headers: dict | None = None, timeout: float = 5.0) -> dict | None:
    req_headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_SSL_CONTEXT) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def _pick_youtube_trailer(videos_obj: dict | None) -> str | None:
    items = (videos_obj or {}).get("results") or []
    for preferred_type in ("Trailer", "Teaser"):
        for v in items:
            if v.get("site") == "YouTube" and v.get("type") == preferred_type and v.get("key"):
                return str(v["key"])
    return None


def _fetch_from_tmdb(tmdb_id: int, api_key: str) -> dict | None:
    is_bearer = len(api_key) > 45 and "." in api_key
    headers = {"Authorization": f"Bearer {api_key}"} if is_bearer else {}
    auth_qs = "" if is_bearer else f"&api_key={urllib.parse.quote(api_key)}"

    url_vi = f"https://api.themoviedb.org/3/movie/{tmdb_id}?language=vi-VN&append_to_response=videos,credits{auth_qs}"
    data = _http_get_json(url_vi, headers=headers, timeout=5.0)
    if not data or not (data.get("poster_path") or data.get("backdrop_path")):
        url_en = f"https://api.themoviedb.org/3/movie/{tmdb_id}?language=en-US&append_to_response=videos,credits{auth_qs}"
        data = _http_get_json(url_en, headers=headers, timeout=5.0)

    if not data:
        return None

    overview = (data.get("overview") or "").strip()
    youtube_key = _pick_youtube_trailer(data.get("videos"))
    if not overview or not youtube_key:
        data_en = _http_get_json(
            f"https://api.themoviedb.org/3/movie/{tmdb_id}?language=en-US&append_to_response=videos{auth_qs}",
            headers=headers,
            timeout=4.0,
        )
        if data_en:
            if not overview:
                overview = (data_en.get("overview") or "").strip()
            if not youtube_key:
                youtube_key = _pick_youtube_trailer(data_en.get("videos"))

    poster_path = data.get("poster_path")
    backdrop_path = data.get("backdrop_path")
    poster_url = f"https://image.tmdb.org/t/p/w500{poster_path}" if poster_path else None
    backdrop_url = f"https://image.tmdb.org/t/p/w1280{backdrop_path}" if backdrop_path else poster_url

    if not poster_url and not backdrop_url:
        return None

    cast_items = ((data.get("credits") or {}).get("cast") or [])[:4]
    cast_names = ", ".join(str(c.get("name")) for c in cast_items if c.get("name")) or None

    return {
        "poster_url": poster_url,
        "backdrop_url": backdrop_url,
        "overview": overview or None,
        "tagline": (data.get("tagline") or "").strip() or None,
        "cast": cast_names,
        "runtime_min": data.get("runtime") or None,
        "preview_url": None,
        "youtube_key": youtube_key,
        "has_detail": True,
        "source": "tmdb",
        "tmdb_id": tmdb_id,
    }


def _resize_amazon_image(url: str, width: int) -> str:
    if not url:
        return ""
    secure = url.replace("http://", "https://", 1)
    if AMAZON_V1_RE.search(secure):
        return AMAZON_V1_RE.sub(f"._V1_UX{width}_.jpg", secure)
    return secure


def _fetch_from_imdb(clean_title: str, year: int | None, imdb_code: str | None = None) -> dict | None:
    best = None

    # Exact lookup by IMDb ID from MovieLens links.csv (100% precision)
    if imdb_code:
        tt = imdb_code if imdb_code.startswith("tt") else f"tt{imdb_code.zfill(7)}"
        data = _http_get_json(f"https://v3.sg.media-imdb.com/suggestion/t/{urllib.parse.quote(tt)}.json", timeout=5.0)
        for item in (data or {}).get("d") or []:
            if item.get("id") == tt and (item.get("i") or {}).get("imageUrl"):
                best = item
                break

    # Title + year fuzzy lookup (works zero-config even without tmdb_links.json)
    if best is None:
        query_text = f"{clean_title} {year}" if year else clean_title
        first_ch = re.sub(r"[^a-z0-9]", "", clean_title.lower())
        bucket = first_ch[0] if first_ch else "x"
        encoded = urllib.parse.quote(query_text)
        data = _http_get_json(f"https://v3.sg.media-imdb.com/suggestion/{bucket}/{encoded}.json", timeout=5.0)
        candidates = (data or {}).get("d") or []

        if not candidates and year:
            encoded_only = urllib.parse.quote(clean_title)
            data = _http_get_json(f"https://v3.sg.media-imdb.com/suggestion/{bucket}/{encoded_only}.json", timeout=5.0)
            candidates = (data or {}).get("d") or []

        target_norm = _norm(clean_title)
        best_score = -1.0
        for item in candidates:
            img_info = item.get("i") or {}
            if not img_info.get("imageUrl"):
                continue

            qid = str(item.get("qid") or "").lower()
            label_norm = _norm(str(item.get("l") or ""))
            score = 0.0

            if qid in ("movie", "tvmovie", "video", "short"):
                score += 2.0
            elif qid in ("tvseries", "tvminiseries"):
                score += 0.5
            else:
                score -= 2.0

            if label_norm == target_norm:
                score += 5.0
            elif target_norm and (target_norm in label_norm or label_norm in target_norm):
                score += 3.0
            else:
                t_words = set(target_norm.split())
                r_words = set(label_norm.split())
                if t_words and r_words:
                    score += 2.5 * (len(t_words & r_words) / len(t_words | r_words))

            item_year = item.get("y")
            if year and isinstance(item_year, int):
                diff = abs(year - item_year)
                if diff == 0:
                    score += 3.5
                elif diff == 1:
                    score += 2.0
                elif diff <= 3:
                    score += 0.5
                else:
                    score -= 1.8

            if score > best_score:
                best_score = score
                best = item

        if best is not None and best_score < 2.8:
            best = None

    if not best:
        return None

    raw_img = str((best.get("i") or {}).get("imageUrl") or "")
    if not raw_img:
        return None

    return {
        "poster_url": _resize_amazon_image(raw_img, 500),
        "backdrop_url": _resize_amazon_image(raw_img, 1280),
        "overview": None,
        "tagline": None,
        "cast": str(best.get("s") or "").strip() or None,
        "runtime_min": None,
        "preview_url": None,
        "youtube_key": None,
        "has_detail": False,
        "source": "imdb",
        "imdb_id": best.get("id"),
    }


def _fetch_from_wikipedia(clean_title: str, year: int | None, need_image: bool = True) -> dict | None:
    query = f"{clean_title} {year} film" if year else f"{clean_title} film"
    props = "pageimages|extracts" if need_image else "extracts"
    params = {
        "action": "query",
        "format": "json",
        "generator": "search",
        "gsrsearch": query,
        "gsrlimit": 3,
        "prop": props,
        "exintro": 1,
        "explaintext": 1,
        "exsentences": 3,
    }
    if need_image:
        params.update(
            {
                "piprop": "thumbnail|original",
                "pilicense": "any",
                "pithumbsize": 800,
            }
        )

    qs = urllib.parse.urlencode(params)
    data = _http_get_json(f"https://en.wikipedia.org/w/api.php?{qs}", timeout=5.0)
    pages = ((data or {}).get("query") or {}).get("pages") or {}
    if not pages:
        return None

    ordered = sorted(pages.values(), key=lambda p: p.get("index", 999))
    target_tokens = [tok for tok in _norm(clean_title).split() if len(tok) >= 2]

    for page in ordered:
        page_title = _norm(str(page.get("title") or ""))
        if target_tokens and not any(tok in page_title for tok in target_tokens[:2]):
            continue

        extract = (page.get("extract") or "").strip() or None
        if not need_image:
            if extract:
                return {"overview": extract}
            continue

        thumb = (page.get("thumbnail") or {}).get("source")
        orig = (page.get("original") or {}).get("source")
        img = thumb or orig
        if not img:
            continue
        # Avoid flat SVG text logos when real photographic poster is missing
        if ".svg" in img.lower() and not (orig and ".svg" not in orig.lower()):
            continue

        return {
            "poster_url": img,
            "backdrop_url": orig or img,
            "overview": extract,
            "tagline": None,
            "cast": None,
            "runtime_min": None,
            "preview_url": None,
            "youtube_key": None,
            "has_detail": True,
            "source": "wikipedia",
        }
    return None


def get_movie_artwork(movie_id: int, raw_title: str, include_detail: bool = False) -> dict:
    now = time.time()
    cached_result = None
    with _CACHE_LOCK:
        cached = _CACHE.get(movie_id)
        if cached and now < cached[0]:
            cached_result = cached[1]
            if not include_detail or cached_result.get("has_detail"):
                return cached_result

    links = _load_links()
    link_info = links.get(str(movie_id)) or {}
    tmdb_id = link_info.get("tmdb")
    imdb_code = link_info.get("imdb")
    tmdb_key = (os.getenv("TMDB_API_KEY") or "").strip()

    clean_title, year = clean_movielens_title(raw_title)
    result = dict(cached_result) if cached_result else None

    if result is None:
        # 1. Preferred: TMDB API (true 16:9 widescreen HD backdrop + official poster + Vietnamese overview)
        if tmdb_key and tmdb_id:
            result = _fetch_from_tmdb(int(tmdb_id), tmdb_key)

        # 2. Zero-config default: IMDb Suggestion CDN (fast official HD posters + cast)
        if result is None:
            result = _fetch_from_imdb(clean_title, year, imdb_code=imdb_code)

        # 3. Secondary free fallback: Wikipedia Action API (pilicense=any movie posters + overview)
        if result is None:
            result = _fetch_from_wikipedia(clean_title, year, need_image=True)

    # On Netflix Detail Hero, enrich IMDb artwork with Wikipedia plot synopsis once
    if result is not None and include_detail and not result.get("has_detail"):
        if not result.get("overview"):
            wiki_meta = _fetch_from_wikipedia(clean_title, year, need_image=False)
            if wiki_meta and wiki_meta.get("overview"):
                result["overview"] = wiki_meta["overview"]
        result["has_detail"] = True

    if result is None:
        result = {
            "movie_id": movie_id,
            "poster_url": None,
            "backdrop_url": None,
            "overview": None,
            "tagline": None,
            "cast": None,
            "runtime_min": None,
            "preview_url": None,
            "youtube_key": None,
            "has_detail": include_detail,
            "source": "fallback",
        }
        ttl = NEGATIVE_TTL
    else:
        result["movie_id"] = movie_id
        ttl = CACHE_TTL

    with _CACHE_LOCK:
        if len(_CACHE) >= MAX_CACHE_SIZE:
            oldest = sorted(_CACHE.items(), key=lambda kv: kv[1][0])[: MAX_CACHE_SIZE // 5]
            for k, _ in oldest:
                _CACHE.pop(k, None)
        _CACHE[movie_id] = (now + ttl, result)

    return result
