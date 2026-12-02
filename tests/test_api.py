import importlib
import io
import os
import zipfile

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw

TOKEN = "test-token"


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.setenv("ADMIN_TOKEN", TOKEN)
    import app.main as main
    importlib.reload(main)
    return TestClient(main.app)


def digit_png(light_bg=True, size=400, thickness=20) -> bytes:
    bg, ink = (255, 0) if light_bg else (0, 255)
    img = Image.new("L", (size, size), bg)
    d = ImageDraw.Draw(img)
    d.line([(150, 90), (260, 90), (180, 320)], fill=ink, width=thickness)  # a "7"
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def blank_png() -> bytes:
    buf = io.BytesIO()
    Image.new("L", (200, 200), 255).save(buf, "PNG")
    return buf.getvalue()


def post(client, label=7, data=None, session="s1", hand="right", gender="female"):
    return client.post(
        "/api/samples",
        files={"image": ("d.png", data or digit_png(), "image/png")},
        data={"label": str(label), "source": "draw", "contributor": "Ana <b>", "handedness": hand, "gender": gender, "session_id": session},
    )


def test_processing_is_mnist_like():
    from app.processing import process

    for light in (True, False):
        _, proc, _ = process(digit_png(light_bg=light))
        arr = np.asarray(Image.open(io.BytesIO(proc)))
        assert arr.shape == (28, 28)
        # white digit on black, borders empty, digit roughly centred
        assert arr.max() > 200 and arr[0].max() == 0 and arr[:, 0].max() == 0
        ys, xs = np.nonzero(arr)
        assert max(ys.max() - ys.min(), xs.max() - xs.min()) <= 21
        w = arr.astype(float)
        cy = (np.indices(w.shape)[0] * w).sum() / w.sum()
        cx = (np.indices(w.shape)[1] * w).sum() / w.sum()
        assert abs(cy - 14) < 1.5 and abs(cx - 14) < 1.5


def test_create_stats_undo(client):
    r = post(client)
    assert r.status_code == 201, r.text
    s = r.json()
    assert s["label"] == 7 and s["split"] == "train"
    assert client.get(s["processed_url"]).status_code == 200

    st = client.get("/api/stats", headers={"X-Admin-Token": TOKEN}).json()
    assert st["total"] == 1 and st["counts"]["train"][7] == 1

    assert client.delete(f"/api/samples/{s['id']}/undo", headers={"X-Session-Id": "other"}).status_code == 403
    assert client.delete(f"/api/samples/{s['id']}/undo", headers={"X-Session-Id": "s1"}).status_code == 200
    assert client.get("/api/stats", headers={"X-Admin-Token": TOKEN}).json()["total"] == 0


def test_rejects_blank_and_bad_input(client):
    assert post(client, data=blank_png()).status_code == 422
    assert post(client, data=b"not an image").status_code == 400
    assert post(client, label=12).status_code == 422


def test_admin_flow_and_export(client):
    h = {"X-Admin-Token": TOKEN}
    assert client.get("/api/admin/check").status_code == 401
    assert client.get("/api/admin/check", headers={"X-Admin-Token": "nope"}).status_code == 401

    r = client.put("/api/admin/settings", json={"active_split": "test2"}, headers=h)
    assert r.json()["active_split"] == "test2" and "group_name" not in r.json()

    sid = post(client, label=3).json()["id"]
    post(client, label=5)
    items = client.get("/api/admin/samples", headers=h).json()
    assert items["total"] == 2 and items["items"][0]["contributor"] == "Ana b"

    r = client.patch(f"/api/admin/samples/{sid}", json={"label": 8, "verified": True}, headers=h)
    assert r.json()["label"] == 8 and r.json()["verified"] is True

    z = client.get("/api/admin/export?split=test2", headers=h)
    assert z.status_code == 200
    names = zipfile.ZipFile(io.BytesIO(z.content)).namelist()
    assert f"dataset_test2/8/{sid}.png" in names
    assert "dataset_test2/metadata.csv" in names

    # Export always includes every image, verified or not.
    z = client.get("/api/admin/export?split=all&kind=both", headers=h)
    names = zipfile.ZipFile(io.BytesIO(z.content)).namelist()
    assert f"dataset/processed/test2/8/{sid}.png" in names
    assert f"dataset/raw/test2/8/{sid}.png" in names
    assert sum(n.endswith(".png") for n in names) == 4

    assert client.delete(f"/api/admin/samples/{sid}", headers=h).status_code == 200
    assert client.get("/api/stats", headers={"X-Admin-Token": TOKEN}).json()["total"] == 1


def test_static_and_media_guard(client):
    assert "Digit Collector" in client.get("/").text
    assert client.get("/media/raw/..%2Fdigits.sqlite3").status_code == 404


def test_handedness_required(client):
    assert post(client, hand="").status_code == 422
    assert post(client, hand="both").status_code == 422
    assert post(client, hand="left").status_code == 201


def test_empty_export_is_refused(client):
    h = {"X-Admin-Token": TOKEN}
    r = client.get("/api/admin/export", headers=h)
    assert r.status_code == 409 and "no images" in r.json()["detail"]
    post(client)  # unverified image is still exported
    assert client.get("/api/admin/export", headers=h).status_code == 200


def test_ink_colour_saved_and_raw_keeps_colour(client):
    img = Image.new("RGB", (300, 300), "white")
    ImageDraw.Draw(img).line([(150, 40), (150, 260)], fill=(220, 38, 38), width=18)  # red "1"
    buf = io.BytesIO(); img.save(buf, "PNG")
    r = client.post("/api/samples", files={"image": ("d.png", buf.getvalue(), "image/png")},
                    data={"label": "1", "handedness": "left", "gender": "male", "ink": "#DC2626"})
    assert r.status_code == 201, r.text
    raw = Image.open(io.BytesIO(client.get(r.json()["raw_url"]).content))
    assert raw.mode == "RGB" and raw.getpixel((150, 150))[0] > 150 > raw.getpixel((150, 150))[1]
    proc = np.asarray(Image.open(io.BytesIO(client.get(r.json()["processed_url"]).content)))
    assert proc.shape == (28, 28) and proc.max() > 200
    items = client.get("/api/admin/samples", headers={"X-Admin-Token": TOKEN}).json()["items"]
    assert items[0]["ink"] == "#dc2626"
    bad = client.post("/api/samples", files={"image": ("d.png", buf.getvalue(), "image/png")},
                      data={"label": "1", "handedness": "left", "gender": "male", "ink": "javascript:x"})
    assert client.get("/api/admin/samples", headers={"X-Admin-Token": TOKEN}).json()["items"][0]["ink"] == ""
    assert bad.status_code == 201


def test_stats_are_leader_only(client):
    assert client.get("/api/stats").status_code == 401
    assert client.get("/api/stats", headers={"X-Admin-Token": TOKEN}).status_code == 200


def test_gender_required_and_exported(client):
    assert post(client, gender="").status_code == 422
    assert post(client, gender="other").status_code == 422
    assert post(client, gender="male").status_code == 201
    h = {"X-Admin-Token": TOKEN}
    assert client.get("/api/admin/samples", headers=h).json()["items"][0]["gender"] == "male"
    z = zipfile.ZipFile(io.BytesIO(client.get("/api/admin/export", headers=h).content))
    meta = z.read("dataset/metadata.csv").decode()
    assert "gender" in meta.splitlines()[0] and ",male," in meta
