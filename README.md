# Digit Collector ✏️

A responsive web app for collecting a **handwritten digit dataset (0–9)** for the
CNN lab (Part II). Group members draw digits on a phone, tablet or laptop, or
photograph digits written on paper and crop them. Group leaders review, fix and
export the dataset as a ZIP in the folder layout the lab requires.

## Features

| For contributors | For group leaders (Admin tab) |
| --- | --- |
| **Draw** mode: finger / stylus / mouse canvas, 8 ink colours + custom colour, 3 pen sizes, undo, clear | Set the **active round** (`train` → `test1` → `test2`) and per-class target |
| **Guided** rounds prompt every digit 0–9 in random order (balanced classes) | **Review gallery**: filter by split, digit, contributor or status; relabel; move split; delete |
| **Photo** mode: take/upload a photo of paper, drag a box around each digit, tap its label | **Verify** images (click to toggle, or verify a whole page) |
| Live 28×28 preview of each saved digit + **undo** (30 min) | **Export ZIP**: processed 28×28, raw, or both + `metadata.csv` |
| Pseudonym + handedness + gender (for the bias section of the report) | Progress dashboard: images per class vs. target |

### Preprocessing (MNIST convention)
Each upload is stored twice:
- `raw/` — original image in its real colours (drawing or photo crop, ≤1024 px)
- `processed/` — 28×28, white digit on black, background/paper noise removed,
  thin pen strokes thickened to ~2 px, digit fitted in a 20×20 box and centred
  by centre of mass (exactly how MNIST was built).

Keeping raw images lets you try your own preprocessing in the notebook.

### Export layout
```
dataset/                    (split = all)
├── train/0/*.png … train/9/*.png
├── test1/0..9/
├── test2/0..9/
├── metadata.csv            id, label, split, source, contributor, handedness, gender, tool, ink, device, …
└── README.txt
```
Exporting one split gives `dataset_<split>/0..9/`, which loads directly:
```python
ds = tf.keras.utils.image_dataset_from_directory(
    "dataset_train", color_mode="grayscale", image_size=(28, 28), label_mode="int")
```

### Contributor view vs. leader view
Share the plain link (`https://your-site/`) with everyone. People start as contributors
and only see **Draw · Photo**. Leaders click **"Group leader? Sign in"** at the bottom of
the page (or open `https://your-site/#admin`) and enter the `ADMIN_TOKEN`; the Admin and
Progress tabs then appear for them until they press *Sign out* or close the tab. Admin actions are protected on the server, so hiding the tab is only a
convenience: nobody can use them without the token.

## Run locally
```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
ADMIN_TOKEN=my-secret uvicorn app.main:app --reload
# open http://localhost:8000  (phones on the same Wi-Fi: http://<your-ip>:8000 with --host 0.0.0.0)
```
If `ADMIN_TOKEN` is not set, a temporary one is printed in the server log.

Tests: `pip install -r requirements-dev.txt && pytest -q`

## Deploy

Data (SQLite + PNGs) lives in `DATA_DIR`, so the host **must provide a persistent disk**.

**Docker (any VPS)**
```bash
echo "ADMIN_TOKEN=$(openssl rand -hex 16)" > .env
docker compose up -d --build        # http://<server>:8000, data in the digit-data volume
```

**Render** — push this folder to GitHub, then *New + → Blueprint* and pick the repo.
`render.yaml` creates the web service with a 1 GB disk at `/data` and generates
`ADMIN_TOKEN` (copy it from *Environment*).

**Railway / Fly.io** — deploy the Dockerfile, attach a volume mounted at `/data`,
and set `ADMIN_TOKEN`.

Phones need **HTTPS** for the camera picker to behave reliably; all of the hosts
above provide it automatically.

### Environment variables
| Name | Default | Purpose |
| --- | --- | --- |
| `ADMIN_TOKEN` | random per run | Unlocks the Admin tab |
| `DATA_DIR` | `./data` (`/data` in Docker) | Images + database |
| `MAX_UPLOAD_MB` | `8` | Upload size limit |
| `RATE_LIMIT_PER_MIN` | `120` | Submissions per IP per minute |

## Suggested workflow for the lab
1. Leader sets the active round **train**; share the link.
2. Each member does several **guided rounds** (vary pen size and style) and/or
   uploads photos of digits on paper. Aim for ≥20 per class.
3. Leader reviews the gallery, fixes wrong labels, verifies, exports `train`.
4. Switch the round to **test1** and collect a separate set (ideally different writers/sessions).
5. After retraining in week 2, switch to **test2** and collect the second test set.
6. `metadata.csv` + the Progress tab give the statistics for the dataset report
   (images per class, writers, handedness, draw vs. photo, devices).

## API
Interactive docs at `/api/docs`. Admin endpoints need the `X-Admin-Token` header.
