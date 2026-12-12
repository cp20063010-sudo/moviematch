"""
MovieMatch Studio (DA4) — Dedicated Authentication & Member Store Module.
Uses `DA4_DATABASE_URL` (dedicated Neon `da4-moviematch-db`, schema `da4_moviematch.*`) so the
9,742-movie catalog in `DATABASE_URL` stays 100% untouched, with seamless fallback to `DATABASE_URL`
or local SQLite (`data/moviematch_auth.db`).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from fastapi import Cookie, FastAPI, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, RedirectResponse
from pydantic import BaseModel, Field

try:
    import psycopg
    from psycopg.rows import dict_row
except ImportError:  # pragma: no cover
    psycopg = None
    dict_row = None

BASE_DIR = Path(__file__).resolve().parents[1]
TEMPLATE_DIR = Path(__file__).resolve().parent / "templates"
DATA_DIR = Path(os.getenv("MOVIEMATCH_DATA_DIR") or (BASE_DIR / "data"))
DATA_DIR.mkdir(parents=True, exist_ok=True)
DB_PATH = DATA_DIR / "moviematch_auth.db"

PG_SCHEMA = (os.getenv("DA4_DB_SCHEMA") or "da4_moviematch").strip() or "da4_moviematch"
SESSION_COOKIE = "moviematch_session"
SESSION_TTL_DAYS = 7
OTP_TTL_MINUTES = 15
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")

DEFAULT_MEMBER_EMAIL = (os.getenv("MOVIEMATCH_DEMO_EMAIL") or "cinema@moviematch.studio").strip().lower()
DEFAULT_MEMBER_PASSWORD = (os.getenv("MOVIEMATCH_DEMO_PASSWORD") or "Movie@2026!").strip()
COREAUTH_HUB_URL = (os.getenv("COREAUTH_HUB_URL") or "https://coreauth-hub.onrender.com").rstrip("/")


def _normalize_pg_url(raw: str) -> str:
    clean = (raw or "").strip()
    if clean.lower().startswith("psql "):
        clean = clean[5:].strip()
    if len(clean) >= 2 and clean[0] == clean[-1] and clean[0] in ("'", '"'):
        clean = clean[1:-1].strip()
    if clean.startswith("postgresql+psycopg://"):
        clean = clean.replace("postgresql+psycopg://", "postgresql://", 1)
    elif clean.startswith("postgres://"):
        clean = clean.replace("postgres://", "postgresql://", 1)
    if clean.startswith("postgresql://") and ("neon.tech" in clean or "render.com" in clean) and "sslmode=" not in clean:
        sep = "&" if "?" in clean else "?"
        clean = f"{clean}{sep}sslmode=require"
    return clean


def _extract_safe_host(url: str) -> str:
    if not url:
        return f"sqlite:data/{DB_PATH.name}"
    parsed = urlparse(url)
    host = parsed.hostname or "postgres"
    dbname = (parsed.path or "").lstrip("/") or "neondb"
    return f"{host}/{dbname}"


# Prefer dedicated DA4_DATABASE_URL (Neon `da4-moviematch-db`) so movie catalog DB stays untouched!
RAW_DB_URL = _normalize_pg_url(os.getenv("DA4_DATABASE_URL") or os.getenv("DATABASE_URL") or "")
IS_POSTGRES = RAW_DB_URL.startswith("postgresql://") and psycopg is not None
DB_HOST = _extract_safe_host(RAW_DB_URL) if IS_POSTGRES else f"sqlite:data/{DB_PATH.name}"
T = f"{PG_SCHEMA}." if IS_POSTGRES else ""


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _utcnow_iso() -> str:
    return _utcnow().isoformat()


def _sha256(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _hash_password(plain: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(plain.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)
    return "scrypt$" + base64.b64encode(salt).decode("ascii") + "$" + base64.b64encode(dk).decode("ascii")


def _verify_password(plain: str, stored: str) -> bool:
    try:
        scheme, salt_b64, dk_b64 = stored.split("$", 2)
        if scheme != "scrypt":
            return False
        salt = base64.b64decode(salt_b64)
        expected = base64.b64decode(dk_b64)
        actual = hashlib.scrypt(plain.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)
        return hmac.compare_digest(actual, expected)
    except Exception:
        return False


class _DBConn:
    def __init__(self, conn: Any, is_pg: bool):
        self._conn = conn
        self._is_pg = is_pg

    def execute(self, sql: str, params: tuple[Any, ...] = ()):
        if self._is_pg:
            sql = sql.replace("?", "%s")
        return self._conn.execute(sql, params) if params else self._conn.execute(sql)


@contextmanager
def get_movie_auth_conn():
    if IS_POSTGRES:
        raw = psycopg.connect(RAW_DB_URL, row_factory=dict_row, connect_timeout=15)
        w = _DBConn(raw, is_pg=True)
        try:
            yield w
            raw.commit()
        except Exception:
            raw.rollback()
            raise
        finally:
            raw.close()
    else:
        raw = sqlite3.connect(str(DB_PATH), timeout=10.0, check_same_thread=False)
        raw.row_factory = sqlite3.Row
        raw.execute("PRAGMA foreign_keys = ON")
        w = _DBConn(raw, is_pg=False)
        try:
            yield w
            raw.commit()
        except Exception:
            raw.rollback()
            raise
        finally:
            raw.close()


def get_movie_auth_db_status() -> dict[str, Any]:
    return {
        "engine": f"Neon PostgreSQL ({PG_SCHEMA}.*)" if IS_POSTGRES else "SQLite Local (data/moviematch_auth.db)",
        "is_postgres": IS_POSTGRES,
        "schema": PG_SCHEMA if IS_POSTGRES else "sqlite_local",
        "host": DB_HOST,
    }


def _sync_profile(conn: _DBConn, user_id: str, email: str, full_name: str, role: str, now: str) -> None:
    exists = conn.execute(f"SELECT user_id FROM {T}user_profiles WHERE user_id = ?", (user_id,)).fetchone()
    if exists:
        conn.execute(
            f"UPDATE {T}user_profiles SET email = ?, full_name = ?, role = ?, last_synced_at = ? WHERE user_id = ?",
            (email, full_name, role, now, user_id),
        )
    else:
        cfg = json.dumps({"preferred_genres": ["Sci-Fi", "Animation", "Drama"], "watchlist_limit": 50}, ensure_ascii=False)
        conn.execute(
            f"""
            INSERT INTO {T}user_profiles
                (user_id, email, full_name, role, project_config_json, provisioned_at, last_synced_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (user_id, email, full_name, role, cfg, now, now),
        )


def init_movie_auth_db() -> None:
    ddl = [
        f"""
        CREATE TABLE IF NOT EXISTS {T}user_profiles (
            user_id VARCHAR(36) PRIMARY KEY,
            email VARCHAR(255) NOT NULL,
            full_name VARCHAR(140) NOT NULL,
            role VARCHAR(32) NOT NULL DEFAULT 'member',
            project_config_json TEXT NOT NULL DEFAULT '{{}}',
            provisioned_at VARCHAR(48) NOT NULL,
            last_synced_at VARCHAR(48) NOT NULL
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS {T}ml_records (
            id VARCHAR(36) PRIMARY KEY,
            user_id VARCHAR(36) NOT NULL,
            model_version VARCHAR(64) NOT NULL DEFAULT 'item-cf-v2.1',
            summary_json TEXT NOT NULL DEFAULT '{{}}',
            latency_ms INTEGER NOT NULL DEFAULT 0,
            cache_hit INTEGER NOT NULL DEFAULT 0,
            created_at VARCHAR(48) NOT NULL
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS {T}users (
            id TEXT PRIMARY KEY,
            email TEXT UNIQUE NOT NULL,
            full_name TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'member',
            favorite_genre TEXT NOT NULL DEFAULT 'Sci-Fi',
            password_hash TEXT NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            last_login_at TEXT
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS {T}sessions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES {T}users(id) ON DELETE CASCADE,
            token_hash TEXT UNIQUE NOT NULL,
            device_info TEXT NOT NULL DEFAULT '',
            ip_address TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            revoked_at TEXT
        )
        """,
        f"CREATE INDEX IF NOT EXISTS ix_da4_sessions_token ON {T}sessions(token_hash)",
        f"""
        CREATE TABLE IF NOT EXISTS {T}password_resets (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES {T}users(id) ON DELETE CASCADE,
            code_hash TEXT NOT NULL,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            used_at TEXT
        )
        """,
    ]
    with get_movie_auth_conn() as conn:
        if IS_POSTGRES:
            conn.execute(f"CREATE SCHEMA IF NOT EXISTS {PG_SCHEMA}")
        for stmt in ddl:
            conn.execute(stmt)

        now = _utcnow_iso()
        if not conn.execute(f"SELECT 1 FROM {T}users WHERE email = ?", (DEFAULT_MEMBER_EMAIL,)).fetchone():
            uid = str(uuid.uuid4())
            conn.execute(
                f"""
                INSERT INTO {T}users (id, email, full_name, role, favorite_genre, password_hash, created_at)
                VALUES (?, ?, ?, 'member', 'Sci-Fi', ?, ?)
                """,
                (uid, DEFAULT_MEMBER_EMAIL, "Nguyễn Minh Anh", _hash_password(DEFAULT_MEMBER_PASSWORD), now),
            )
            _sync_profile(conn, uid, DEFAULT_MEMBER_EMAIL, "Nguyễn Minh Anh", "member", now)


def _serialize_user(row: Any) -> dict[str, Any] | None:
    if row is None:
        return None
    d = dict(row)
    return {
        "id": d["id"],
        "email": d["email"],
        "full_name": d["full_name"],
        "role": d["role"],
        "favorite_genre": d.get("favorite_genre", "Sci-Fi"),
        "created_at": d.get("created_at"),
        "last_login_at": d.get("last_login_at"),
    }


def create_movie_user(full_name: str, email: str, password: str, favorite_genre: str = "Sci-Fi") -> dict[str, Any]:
    clean_email = email.strip().lower()
    uid = str(uuid.uuid4())
    now = _utcnow_iso()
    genre = (favorite_genre or "Sci-Fi").strip()[:40]
    with get_movie_auth_conn() as conn:
        if conn.execute(f"SELECT 1 FROM {T}users WHERE email = ?", (clean_email,)).fetchone():
            raise ValueError("EMAIL_EXISTS")
        conn.execute(
            f"""
            INSERT INTO {T}users (id, email, full_name, role, favorite_genre, password_hash, created_at, last_login_at)
            VALUES (?, ?, ?, 'member', ?, ?, ?, ?)
            """,
            (uid, clean_email, full_name.strip(), genre, _hash_password(password), now, now),
        )
        _sync_profile(conn, uid, clean_email, full_name.strip(), "member", now)
        row = conn.execute(f"SELECT * FROM {T}users WHERE id = ?", (uid,)).fetchone()
    return _serialize_user(row) or {}


def authenticate_movie_user(email: str, password: str) -> dict[str, Any] | None:
    clean_email = email.strip().lower()
    now = _utcnow_iso()
    with get_movie_auth_conn() as conn:
        row = conn.execute(f"SELECT * FROM {T}users WHERE email = ? AND is_active = 1", (clean_email,)).fetchone()
        if not row or not _verify_password(password, row["password_hash"]):
            return None
        conn.execute(f"UPDATE {T}users SET last_login_at = ? WHERE id = ?", (now, row["id"]))
        _sync_profile(conn, row["id"], row["email"], row["full_name"], row["role"], now)
        row = conn.execute(f"SELECT * FROM {T}users WHERE id = ?", (row["id"],)).fetchone()
    return _serialize_user(row)


def create_movie_session(user_id: str, device_info: str = "", ip_address: str = "") -> str:
    raw = secrets.token_urlsafe(32)
    now = _utcnow()
    exp = now + timedelta(days=SESSION_TTL_DAYS)
    with get_movie_auth_conn() as conn:
        conn.execute(
            f"""
            INSERT INTO {T}sessions (id, user_id, token_hash, device_info, ip_address, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (str(uuid.uuid4()), user_id, _sha256(raw), device_info[:220], ip_address[:64], now.isoformat(), exp.isoformat()),
        )
    return raw


def get_movie_user_by_session(raw_token: str | None) -> dict[str, Any] | None:
    if not raw_token:
        return None
    now_iso = _utcnow_iso()
    with get_movie_auth_conn() as conn:
        row = conn.execute(
            f"""
            SELECT u.*
            FROM {T}sessions s
            JOIN {T}users u ON u.id = s.user_id
            WHERE s.token_hash = ?
              AND s.revoked_at IS NULL
              AND s.expires_at > ?
              AND u.is_active = 1
            """,
            (_sha256(raw_token), now_iso),
        ).fetchone()
    return _serialize_user(row)


def revoke_movie_session(raw_token: str | None) -> None:
    if not raw_token:
        return
    with get_movie_auth_conn() as conn:
        conn.execute(f"UPDATE {T}sessions SET revoked_at = ? WHERE token_hash = ?", (_utcnow_iso(), _sha256(raw_token)))


def request_movie_reset(email: str) -> tuple[bool, str | None]:
    clean_email = email.strip().lower()
    with get_movie_auth_conn() as conn:
        user = conn.execute(f"SELECT id FROM {T}users WHERE email = ? AND is_active = 1", (clean_email,)).fetchone()
        if not user:
            return False, None
        code = f"{secrets.randbelow(1_000_000):06d}"
        now = _utcnow()
        exp = now + timedelta(minutes=OTP_TTL_MINUTES)
        conn.execute(f"UPDATE {T}password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL", (now.isoformat(), user["id"]))
        conn.execute(
            f"""
            INSERT INTO {T}password_resets (id, user_id, code_hash, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (str(uuid.uuid4()), user["id"], _sha256(code), now.isoformat(), exp.isoformat()),
        )
    return True, code


def complete_movie_reset(email: str, code: str, new_password: str) -> bool:
    clean_email = email.strip().lower()
    now_iso = _utcnow_iso()
    with get_movie_auth_conn() as conn:
        user = conn.execute(f"SELECT id FROM {T}users WHERE email = ? AND is_active = 1", (clean_email,)).fetchone()
        if not user:
            return False
        tok = conn.execute(
            f"""
            SELECT id FROM {T}password_resets
            WHERE user_id = ? AND code_hash = ? AND used_at IS NULL AND expires_at > ?
            ORDER BY created_at DESC LIMIT 1
            """,
            (user["id"], _sha256(code.strip()), now_iso),
        ).fetchone()
        if not tok:
            return False
        conn.execute(f"UPDATE {T}password_resets SET used_at = ? WHERE id = ?", (now_iso, tok["id"]))
        conn.execute(f"UPDATE {T}users SET password_hash = ? WHERE id = ?", (_hash_password(new_password), user["id"]))
        conn.execute(f"UPDATE {T}sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", (now_iso, user["id"]))
    return True


class MovieLoginReq(BaseModel):
    email: str = Field(min_length=3, max_length=255)
    password: str = Field(min_length=1, max_length=128)


class MovieRegisterReq(BaseModel):
    full_name: str = Field(min_length=2, max_length=120)
    email: str = Field(min_length=5, max_length=255)
    password: str = Field(min_length=8, max_length=128)
    favorite_genre: str = Field(default="Sci-Fi", max_length=40)


class MovieForgotReq(BaseModel):
    email: str = Field(min_length=5, max_length=255)


class MovieResetReq(BaseModel):
    email: str = Field(min_length=5, max_length=255)
    code: str = Field(min_length=6, max_length=12)
    new_password: str = Field(min_length=8, max_length=128)


def _is_https(request: Request) -> bool:
    return request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"


def _client_ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for", "")
    if fwd:
        return fwd.split(",")[0].strip()[:64]
    return (request.client.host if request.client else "127.0.0.1")[:64]


def _set_cookie(resp: Response, request: Request, token: str) -> None:
    resp.set_cookie(
        key=SESSION_COOKIE,
        value=token,
        httponly=True,
        secure=_is_https(request),
        samesite="lax",
        max_age=SESSION_TTL_DAYS * 86400,
        path="/",
    )


def attach_movie_auth(app: FastAPI) -> None:
    """Attach Cinema Login UI + Neon `da4_moviematch.*` auth without affecting `/health` or `/api/movies/*`."""
    init_movie_auth_db()

    @app.middleware("http")
    async def movie_login_gate(request: Request, call_next):
        path = request.url.path
        if request.method == "GET" and (path == "/" or path.startswith("/recommendations/")):
            accept = request.headers.get("accept", "")
            if "text/html" in accept or "*/*" in accept or not accept:
                tok = request.cookies.get(SESSION_COOKIE)
                if not get_movie_user_by_session(tok):
                    return RedirectResponse(url="/login", status_code=302)
        return await call_next(request)

    @app.get("/login", response_class=HTMLResponse, include_in_schema=False)
    def movie_login_page(moviematch_session: str | None = Cookie(default=None)):
        if get_movie_user_by_session(moviematch_session):
            return RedirectResponse(url="/", status_code=302)
        login_file = TEMPLATE_DIR / "login.html"
        return HTMLResponse(login_file.read_text(encoding="utf-8"))

    @app.get("/api/auth/config", tags=["MovieMatch Auth"])
    def movie_auth_config():
        return {
            "demo_email": DEFAULT_MEMBER_EMAIL,
            "coreauth_hub_url": COREAUTH_HUB_URL,
            "db": get_movie_auth_db_status(),
        }

    @app.get("/api/auth/me", tags=["MovieMatch Auth"])
    def movie_auth_me(moviematch_session: str | None = Cookie(default=None)):
        user = get_movie_user_by_session(moviematch_session)
        return {
            "authenticated": bool(user),
            "user": user,
            "db": get_movie_auth_db_status(),
            "coreauth_hub_url": COREAUTH_HUB_URL,
        }

    @app.post("/api/auth/register", tags=["MovieMatch Auth"])
    def movie_register(body: MovieRegisterReq, request: Request, response: Response):
        email = body.email.strip().lower()
        if not EMAIL_RE.match(email):
            raise HTTPException(status_code=400, detail="Địa chỉ email không hợp lệ.")
        try:
            user = create_movie_user(body.full_name, email, body.password, body.favorite_genre)
        except ValueError:
            raise HTTPException(status_code=409, detail="Email này đã được đăng ký. Hãy chuyển sang tab Đăng nhập.")
        tok = create_movie_session(user["id"], request.headers.get("user-agent", ""), _client_ip(request))
        _set_cookie(response, request, tok)
        return {"ok": True, "user": user, "db": get_movie_auth_db_status()}

    @app.post("/api/auth/login", tags=["MovieMatch Auth"])
    def movie_login(body: MovieLoginReq, request: Request, response: Response):
        user = authenticate_movie_user(body.email, body.password)
        if not user:
            raise HTTPException(status_code=401, detail="Email hoặc mật khẩu chưa chính xác.")
        tok = create_movie_session(user["id"], request.headers.get("user-agent", ""), _client_ip(request))
        _set_cookie(response, request, tok)
        return {"ok": True, "user": user, "db": get_movie_auth_db_status()}

    @app.post("/api/auth/logout", tags=["MovieMatch Auth"])
    def movie_logout(response: Response, moviematch_session: str | None = Cookie(default=None)):
        revoke_movie_session(moviematch_session)
        response.delete_cookie(SESSION_COOKIE, path="/")
        return {"ok": True}

    @app.post("/api/auth/forgot-password", tags=["MovieMatch Auth"])
    def movie_forgot(body: MovieForgotReq):
        email = body.email.strip().lower()
        if not EMAIL_RE.match(email):
            raise HTTPException(status_code=400, detail="Địa chỉ email không hợp lệ.")
        found, code = request_movie_reset(email)
        return {
            "ok": True,
            "demo_code": code if found else None,
            "message": (
                "Đã khởi tạo mã OTP 6 số (hiệu lực 15 phút)."
                if found
                else "Nếu email tồn tại trên MovieMatch Studio, mã OTP 6 số đã được tạo."
            ),
        }

    @app.post("/api/auth/reset-password", tags=["MovieMatch Auth"])
    def movie_reset(body: MovieResetReq):
        if not complete_movie_reset(body.email, body.code, body.new_password):
            raise HTTPException(status_code=400, detail="Mã OTP không đúng hoặc đã hết hạn 15 phút.")
        return {"ok": True, "message": "Đổi mật khẩu thành công! Bạn có thể đăng nhập ngay."}
