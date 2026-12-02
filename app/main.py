"""Digit Collector — collect, label and export handwritten digit datasets."""
from __future__ import annotations

import csv
import hmac
import io
import logging
import os
import re
import secrets
import tempfile
import threading
import time
import uuid
import zipfile
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal, Optional

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Query, Request, UploadFile
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from dotenv import load_dotenv
from pydantic import BaseModel, Field

from .db import Database
from .processing import EmptyImageError, process

log = logging.getLogger("digit-collector")
logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")

BASE_DIR = Path(__file__).resolve().parent.parent
# Settings come from a .env file next to this project (real environment variables win).
load_dotenv(BASE_DIR / ".env", override=False)

STATIC_DIR = BASE_DIR / "static"
_data_dir = Path(os.environ.get("DATA_DIR", "data")).expanduser()
DATA_DIR = (_data_dir if _data_dir.is_absolute() else BASE_DIR / _data_dir).resolve()
RAW_DIR = DATA_DIR / "raw"
PROC_DIR = DATA_DIR / "processed"
for d in (RAW_DIR, PROC_DIR):
    d.mkdir(parents=True, exist_ok=True)

SPLITS = ("train", "test1", "test2")
MAX_UPLOAD_BYTES = int(os.environ.get("MAX_UPLOAD_MB", "8")) * 1024 * 1024
UNDO_WINDOW = timedelta(minutes=30)
RATE_LIMIT_PER_MIN = int(os.environ.get("RATE_LIMIT_PER_MIN", "120"))

ADMIN_TOKEN = os.environ.get("ADMIN_TOKEN", "").strip()
if not ADMIN_TOKEN:
    ADMIN_TOKEN = secrets.token_urlsafe(18)
    log.warning("ADMIN_TOKEN not set — generated a temporary one for this run: %s", ADMIN_TOKEN)

db = Database(DATA_DIR / "digits.sqlite3")

app = FastAPI(title="Digit Collector", version="1.0.0", docs_url="/api/docs", redoc_url=None)
app.add_middleware(GZipMiddleware, minimum_size=1024)


# --------------------------------------------------------------------------- helpers
_rate: dict[str, deque] = defaultdict(deque)
_rate_lock = threading.Lock()


def client_ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for")
    return fwd.split(",")[0].strip() if fwd else (request.client.host if request.client else "?")


def rate_limit(request: Request) -> None:
    now = time.monotonic()
    ip = client_ip(request)
    with _rate_lock:
        q = _rate[ip]
        while q and now - q[0] > 60:
            q.popleft()
        if len(q) >= RATE_LIMIT_PER_MIN:
            raise HTTPException(429, "Too many submissions — slow down a little.")
        q.append(now)


def require_admin(x_admin_token: str = Header(default="")) -> None:
    if not x_admin_token or not hmac.compare_digest(x_admin_token, ADMIN_TOKEN):
        raise HTTPException(401, "Invalid admin token.")


_clean_re = re.compile(r"[^\w .'\-]", re.UNICODE)


def clean_text(value: str, limit: int = 60) -> str:
    return _clean_re.sub("", value or "").strip()[:limit]


def clean_ink(value: str) -> str:
    """Accept '#rrggbb' or 'mixed'; anything else is stored as unknown ('')."""
    value = (value or "").strip().lower()
    return value if value == "mixed" or re.fullmatch(r"#[0-9a-f]{6}", value) else ""


def sample_paths(sample_id: str) -> tuple[Path, Path]:
    return RAW_DIR / f"{sample_id}.png", PROC_DIR / f"{sample_id}.png"


def row_to_dict(r, admin: bool = False) -> dict:
    d = {
        "id": r["id"],
        "label": r["label"],
        "split": r["split"],
        "source": r["source"],
        "verified": bool(r["verified"]),
        "created_at": r["created_at"],
        "processed_url": f"/media/processed/{r['id']}.png",
        "raw_url": f"/media/raw/{r['id']}.png",
    }
    if admin:
        d.update(
            contributor=r["contributor"],
            handedness=r["handedness"],
            gender=r["gender"],
            tool=r["tool"],
            ink=r["ink"],
            device=r["device"],
            width=r["width"],
            height=r["height"],
        )
    return d


# --------------------------------------------------------------------------- public API
@app.get("/api/health")
def health():
    return {"status": "ok"}


@app.get("/api/config")
def get_config():
    s = db.settings()
    return {
        "active_split": s["active_split"],
        "target_per_class": int(s["target_per_class"]),
        "splits": SPLITS,
    }


@app.post("/api/samples", status_code=201, dependencies=[Depends(rate_limit)])
async def create_sample(
    image: UploadFile = File(...),
    label: int = Form(..., ge=0, le=9),
    source: Literal["draw", "photo"] = Form("draw"),
    contributor: str = Form(""),
    handedness: Literal["left", "right"] = Form(...),
    gender: Literal["male", "female"] = Form(...),
    tool: str = Form(""),
    ink: str = Form(""),
    session_id: str = Form(""),
    user_agent: Optional[str] = Header(default=None),
):
    data = await image.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "Image is too large.")
    if not data:
        raise HTTPException(400, "Empty upload.")
    try:
        raw_png, proc_png, (w, h) = process(data)
    except EmptyImageError as e:
        raise HTTPException(422, str(e))
    except Exception:
        raise HTTPException(400, "Could not read this image.")

    sid = uuid.uuid4().hex
    raw_path, proc_path = sample_paths(sid)
    raw_path.write_bytes(raw_png)
    proc_path.write_bytes(proc_png)

    ua = (user_agent or "").lower()
    device = "mobile" if any(k in ua for k in ("mobi", "android", "iphone")) else (
        "tablet" if "ipad" in ua or "tablet" in ua else "desktop"
    )
    split = db.settings()["active_split"]
    try:
        with db.connect() as con:
            con.execute(
                "INSERT INTO samples(id,label,split,source,contributor,handedness,tool,device,"
                "session_id,width,height,ink,gender) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    sid, label, split, source,
                    clean_text(contributor), handedness, clean_text(tool, 20),
                    device, clean_text(session_id, 64), w, h, clean_ink(ink), gender,
                ),
            )
            row = con.execute("SELECT * FROM samples WHERE id=?", (sid,)).fetchone()
    except Exception:
        raw_path.unlink(missing_ok=True)
        proc_path.unlink(missing_ok=True)
        raise
    return row_to_dict(row)


@app.delete("/api/samples/{sample_id}/undo")
def undo_sample(sample_id: str, x_session_id: str = Header(default="")):
    """Let a contributor remove their own recent submission (mislabel, bad drawing)."""
    with db.connect() as con:
        row = con.execute("SELECT * FROM samples WHERE id=?", (sample_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Sample not found.")
        if not x_session_id or not hmac.compare_digest(row["session_id"], x_session_id):
            raise HTTPException(403, "You can only undo your own submissions.")
        created = datetime.strptime(row["created_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        if datetime.now(timezone.utc) - created > UNDO_WINDOW:
            raise HTTPException(403, "Undo window has expired — ask an admin.")
        con.execute("DELETE FROM samples WHERE id=?", (sample_id,))
    for p in sample_paths(sample_id):
        p.unlink(missing_ok=True)
    return {"deleted": sample_id}


@app.get("/api/stats", dependencies=[Depends(require_admin)])
def stats():
    counts = {s: [0] * 10 for s in SPLITS}
    with db.connect() as con:
        for r in con.execute("SELECT split, label, COUNT(*) n FROM samples GROUP BY split, label"):
            counts.setdefault(r["split"], [0] * 10)[r["label"]] = r["n"]
        by_source = {r["source"]: r["n"] for r in con.execute(
            "SELECT source, COUNT(*) n FROM samples GROUP BY source")}
        contributors = con.execute(
            "SELECT COUNT(DISTINCT NULLIF(contributor,'')) FROM samples").fetchone()[0]
        verified = con.execute("SELECT COUNT(*) FROM samples WHERE verified=1").fetchone()[0]
        total = con.execute("SELECT COUNT(*) FROM samples").fetchone()[0]
    return {
        "counts": counts,
        "total": total,
        "verified": verified,
        "contributors": contributors,
        "by_source": by_source,
    }


@app.get("/media/{kind}/{name}")
def media(kind: Literal["raw", "processed"], name: str):
    if not re.fullmatch(r"[0-9a-f]{32}\.png", name):
        raise HTTPException(404)
    path = (RAW_DIR if kind == "raw" else PROC_DIR) / name
    if not path.exists():
        raise HTTPException(404)
    return FileResponse(path, media_type="image/png",
                        headers={"Cache-Control": "public, max-age=86400, immutable"})


# --------------------------------------------------------------------------- admin API
class SettingsIn(BaseModel):
    active_split: Optional[Literal["train", "test1", "test2"]] = None
    target_per_class: Optional[int] = Field(default=None, ge=1, le=10000)


class SampleUpdate(BaseModel):
    label: Optional[int] = Field(default=None, ge=0, le=9)
    split: Optional[Literal["train", "test1", "test2"]] = None
    verified: Optional[bool] = None


@app.get("/api/admin/check", dependencies=[Depends(require_admin)])
def admin_check():
    return {"ok": True}


@app.put("/api/admin/settings", dependencies=[Depends(require_admin)])
def update_settings(body: SettingsIn):
    if body.active_split is not None:
        db.set_setting("active_split", body.active_split)
    if body.target_per_class is not None:
        db.set_setting("target_per_class", str(body.target_per_class))
    return get_config()


@app.get("/api/admin/samples", dependencies=[Depends(require_admin)])
def list_samples(
    split: Optional[str] = None,
    label: Optional[int] = Query(default=None, ge=0, le=9),
    verified: Optional[bool] = None,
    contributor: Optional[str] = None,
    limit: int = Query(default=60, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
):
    where, args = [], []
    if split:
        where.append("split=?"); args.append(split)
    if label is not None:
        where.append("label=?"); args.append(label)
    if verified is not None:
        where.append("verified=?"); args.append(int(verified))
    if contributor:
        where.append("contributor=?"); args.append(contributor)
    clause = ("WHERE " + " AND ".join(where)) if where else ""
    with db.connect() as con:
        total = con.execute(f"SELECT COUNT(*) FROM samples {clause}", args).fetchone()[0]
        rows = con.execute(
            f"SELECT * FROM samples {clause} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?",
            [*args, limit, offset],
        ).fetchall()
        contributors = [r[0] for r in con.execute(
            "SELECT DISTINCT contributor FROM samples WHERE contributor<>'' ORDER BY 1")]
    return {"total": total, "items": [row_to_dict(r, admin=True) for r in rows],
            "contributors": contributors}


@app.patch("/api/admin/samples/{sample_id}", dependencies=[Depends(require_admin)])
def update_sample(sample_id: str, body: SampleUpdate):
    sets, args = [], []
    for field in ("label", "split"):
        v = getattr(body, field)
        if v is not None:
            sets.append(f"{field}=?"); args.append(v)
    if body.verified is not None:
        sets.append("verified=?"); args.append(int(body.verified))
    if not sets:
        raise HTTPException(400, "Nothing to update.")
    with db.connect() as con:
        cur = con.execute(f"UPDATE samples SET {', '.join(sets)} WHERE id=?", [*args, sample_id])
        if cur.rowcount == 0:
            raise HTTPException(404, "Sample not found.")
        row = con.execute("SELECT * FROM samples WHERE id=?", (sample_id,)).fetchone()
    return row_to_dict(row, admin=True)


@app.delete("/api/admin/samples/{sample_id}", dependencies=[Depends(require_admin)])
def delete_sample(sample_id: str):
    with db.connect() as con:
        cur = con.execute("DELETE FROM samples WHERE id=?", (sample_id,))
        if cur.rowcount == 0:
            raise HTTPException(404, "Sample not found.")
    for p in sample_paths(sample_id):
        p.unlink(missing_ok=True)
    return {"deleted": sample_id}


@app.get("/api/admin/export", dependencies=[Depends(require_admin)])
def export(
    split: Literal["all", "train", "test1", "test2"] = "all",
    kind: Literal["processed", "raw", "both"] = "processed",
):
    """ZIP export:
       split=all  -> dataset/<split>/<digit>/<id>.png
       split=X    -> dataset_<X>/<digit>/<id>.png
       kind=both  -> processed/ and raw/ sub-trees under the root.
    """
    root = "dataset" if split == "all" else f"dataset_{split}"
    clause, args = ("", []) if split == "all" else ("WHERE split=?", [split])
    with db.connect() as con:
        rows = con.execute(f"SELECT * FROM samples {clause} ORDER BY split, label, created_at", args).fetchall()
    if not rows:
        scope = "yet" if split == "all" else f"in “{split}” yet"
        raise HTTPException(409, f"Nothing to export: no images {scope}.")

    tmp = tempfile.SpooledTemporaryFile(max_size=64 * 1024 * 1024)
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zf:
        meta = io.StringIO()
        w = csv.writer(meta)
        w.writerow(["id", "path", "label", "split", "source", "contributor", "handedness", "gender", "tool",
                    "ink", "device", "raw_width", "raw_height", "verified", "created_at"])
        for r in rows:
            sub = f"{r['label']}" if split != "all" else f"{r['split']}/{r['label']}"
            raw_p, proc_p = sample_paths(r["id"])
            rel = f"{sub}/{r['id']}.png"
            if kind in ("processed", "both") and proc_p.exists():
                zf.write(proc_p, f"{root}/{'processed/' if kind == 'both' else ''}{rel}")
            if kind in ("raw", "both") and raw_p.exists():
                zf.write(raw_p, f"{root}/{'raw/' if kind == 'both' else ''}{rel}")
            w.writerow([r["id"], rel, r["label"], r["split"], r["source"], r["contributor"],
                        r["handedness"], r["gender"], r["tool"], r["ink"], r["device"], r["width"], r["height"],
                        r["verified"], r["created_at"]])
        zf.writestr(f"{root}/metadata.csv", meta.getvalue())
        zf.writestr(
            f"{root}/README.txt",
            "Handwritten digit dataset\n"
            f"Exported {datetime.now(timezone.utc):%Y-%m-%d %H:%M UTC}, {len(rows)} images.\n"
            "Processed images: 28x28 grayscale PNG, white digit on black background,\n"
            "digit fit in a 20x20 box and centred by centre of mass (MNIST convention).\n"
            "Raw images: original colours (drawing or photo crop), longest side <= 1024 px.\n"
            "Load in Keras: tf.keras.utils.image_dataset_from_directory(path, color_mode='grayscale',\n"
            "               image_size=(28, 28), label_mode='int')\n",
        )
    size = tmp.tell()
    tmp.seek(0)
    filename = f"{root}_{kind}.zip"
    return StreamingResponse(
        iter(lambda: tmp.read(1024 * 256), b""),
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"',
                 "Content-Length": str(size)},
    )


# --------------------------------------------------------------------------- static
app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
