from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS samples (
    id           TEXT PRIMARY KEY,
    label        INTEGER NOT NULL CHECK (label BETWEEN 0 AND 9),
    split        TEXT NOT NULL,
    source       TEXT NOT NULL,          -- 'draw' | 'photo'
    contributor  TEXT NOT NULL DEFAULT '',
    handedness   TEXT NOT NULL DEFAULT '',
    tool         TEXT NOT NULL DEFAULT '',
    device       TEXT NOT NULL DEFAULT '',
    session_id   TEXT NOT NULL DEFAULT '',
    width        INTEGER NOT NULL,
    height       INTEGER NOT NULL,
    verified     INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_samples_split_label ON samples(split, label);
CREATE INDEX IF NOT EXISTS idx_samples_created ON samples(created_at);

CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

DEFAULT_SETTINGS = {
    "active_split": "train",
    "target_per_class": "20",
}

# Columns added after the first release: (name, SQL definition).
MIGRATIONS = [
    ("ink", "TEXT NOT NULL DEFAULT ''"),
    ("gender", "TEXT NOT NULL DEFAULT ''"),
]


class Database:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as con:
            con.execute("PRAGMA journal_mode=WAL")
            con.executescript(SCHEMA)
            existing = {r["name"] for r in con.execute("PRAGMA table_info(samples)")}
            for name, definition in MIGRATIONS:
                if name not in existing:
                    con.execute(f"ALTER TABLE samples ADD COLUMN {name} {definition}")
            for k, v in DEFAULT_SETTINGS.items():
                con.execute("INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)", (k, v))

    @contextmanager
    def connect(self):
        con = sqlite3.connect(self.path, timeout=15)
        con.row_factory = sqlite3.Row
        try:
            yield con
            con.commit()
        except Exception:
            con.rollback()
            raise
        finally:
            con.close()

    def settings(self) -> dict[str, str]:
        with self.connect() as con:
            return {r["key"]: r["value"] for r in con.execute("SELECT key, value FROM settings")}

    def set_setting(self, key: str, value: str) -> None:
        with self.connect() as con:
            con.execute(
                "INSERT INTO settings(key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (key, value),
            )
