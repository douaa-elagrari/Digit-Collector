/* Digit Collector — front-end (no build step, no dependencies). */
(() => {
  "use strict";

  // ------------------------------------------------------------------ utilities
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  /** Tiny DOM builder — always uses textContent, so user data is never parsed as HTML. */
  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "dataset") Object.assign(el.dataset, v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat()) if (c != null) el.append(c instanceof Node ? c : String(c));
    return el;
  }

  const SVG_NS = "http://www.w3.org/2000/svg";
  /** Inline icon from the SVG sprite in index.html. */
  function icon(name, cls = "") {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", `i ${cls}`.trim());
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS(SVG_NS, "use");
    use.setAttribute("href", `#i-${name}`);
    svg.append(use);
    return svg;
  }

  function toast(msg, type = "ok", ms = 2600, iconName) {
    const t = h("div", { class: `toast ${type}`, role: type === "err" ? "alert" : "status" },
      icon(iconName || (type === "err" ? "alert" : "check")), h("span", {}, msg));
    $("#toasts").append(t);
    setTimeout(() => { t.classList.add("out"); setTimeout(() => t.remove(), 250); }, ms);
  }

  async function api(path, { method = "GET", body, headers = {}, raw = false } = {}) {
    const opts = { method, headers: { ...headers } };
    if (body instanceof FormData) opts.body = body;
    else if (body !== undefined) {
      opts.body = JSON.stringify(body);
      opts.headers["Content-Type"] = "application/json";
    }
    let res;
    try {
      res = await fetch(path, opts);
    } catch {
      throw new Error("Network error — check your connection.");
    }
    if (!res.ok) {
      let detail = `${res.status} ${res.statusText}`;
      try {
        const j = await res.json();
        if (typeof j.detail === "string") detail = j.detail;
        else if (Array.isArray(j.detail)) detail = j.detail.map((d) => d.msg).join("; ");
      } catch { /* not JSON */ }
      const err = new Error(detail);
      err.status = res.status;
      throw err;
    }
    return raw ? res : res.json();
  }

  const store = {
    get(k, fallback = null) {
      try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
    },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
  };

  const shuffle = (a) => {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };

  const canvasToBlob = (c) => new Promise((res, rej) =>
    c.toBlob((b) => (b ? res(b) : rej(new Error("Could not encode image."))), "image/png"));

  // ------------------------------------------------------------------ app state
  const state = {
    config: { active_split: "train", target_per_class: 20, splits: ["train", "test1", "test2"] },
    profile: store.get("dc_profile", null),
    sessionId: store.get("dc_session", null),
    sessionCount: 0,
    rounds: 0,
  };
  if (!state.sessionId) {
    state.sessionId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()).replace(/-/g, "");
    store.set("dc_session", state.sessionId);
  }

  let configReady = null;
  /** Fetch the server config once; every caller awaits the same request. */
  function loadConfig() {
    configReady ||= (async () => {
      try {
        state.config = await api("/api/config");
      } catch (e) {
        configReady = null; // allow a retry later
        toast(`Could not reach the server: ${e.message}`, "err", 5000);
      }
      $("#split-badge").textContent = state.config.active_split;
    })();
    return configReady;
  }

  // ------------------------------------------------------------------ profile
  const dialog = $("#profile-dialog");

  function renderProfile() {
    const p = state.profile;
    const name = p?.name?.trim();
    $("#profile-name").textContent = name || (p ? "Anonymous" : "Set profile");
    const handText = p?.hand === "left" ? "Left-handed" : p?.hand === "right" ? "Right-handed" : "";
    const genderText = p?.gender === "male" ? "Male" : p?.gender === "female" ? "Female" : "";
    $("#profile-hand").textContent = [handText, genderText].filter(Boolean).join(" · ");
    $("#avatar").textContent = name ? name[0].toUpperCase() : "?";
  }

  function openProfile() {
    const p = state.profile || {};
    $("#p-name").value = p.name || "";
    $$('input[name="hand"]').forEach((r) => (r.checked = r.value === p.hand));
    $$('input[name="gender"]').forEach((r) => (r.checked = r.value === p.gender));
    $("#p-consent").checked = !!p.consent;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }

  $("#profile-form").addEventListener("submit", (e) => {
    const hand = ($('input[name="hand"]:checked') || {}).value;
    const gender = ($('input[name="gender"]:checked') || {}).value;
    if (!$("#p-consent").checked || !["left", "right"].includes(hand) || !["male", "female"].includes(gender)) {
      e.preventDefault();
      return;
    }
    state.profile = { name: $("#p-name").value.trim().slice(0, 60), hand, gender, consent: true };
    store.set("dc_profile", state.profile);
    renderProfile();
    toast("Profile saved — happy writing!");
  });
  $("#profile-btn").addEventListener("click", openProfile);

  const profileComplete = () => !!state.profile?.consent
    && ["left", "right"].includes(state.profile?.hand)
    && ["male", "female"].includes(state.profile?.gender);

  function ensureConsent() {
    if (profileComplete()) return true;
    openProfile();
    return false;
  }

  async function uploadSample(blob, label, source, extra = {}) {
    const fd = new FormData();
    fd.append("image", blob, `${source}.png`);
    fd.append("label", String(label));
    fd.append("source", source);
    fd.append("contributor", state.profile?.name || "");
    fd.append("handedness", state.profile?.hand || "");
    fd.append("gender", state.profile?.gender || "");
    fd.append("session_id", state.sessionId);
    for (const [k, v] of Object.entries(extra)) fd.append(k, v);
    const sample = await api("/api/samples", { method: "POST", body: fd });
    state.sessionCount++;
    $("#sess-count").textContent = state.sessionCount;
    addRecent(sample);
    return sample;
  }

  // ------------------------------------------------------------------ recent list (undo)
  function addRecent(s) {
    const li = h("li", { title: `Label ${s.label} · ${s.split}` },
      h("img", { src: s.processed_url, alt: `Processed digit ${s.label}`, loading: "lazy" }),
      h("span", { class: "lbl" }, s.label),
      h("button", {
        class: "x", type: "button", "aria-label": `Undo digit ${s.label}`, title: "Undo (delete)",
        onclick: async () => {
          try {
            await api(`/api/samples/${s.id}/undo`, { method: "DELETE", headers: { "X-Session-Id": state.sessionId } });
            li.remove();
            state.sessionCount = Math.max(0, state.sessionCount - 1);
            $("#sess-count").textContent = state.sessionCount;
            $("#recent-empty").hidden = $("#recent-list").children.length > 0;
            toast(`Removed a “${s.label}”.`);
          } catch (e) { toast(e.message, "err"); }
        },
      }, icon("x")));
    const list = $("#recent-list");
    list.prepend(li);
    while (list.children.length > 30) list.lastElementChild.remove();
    $("#recent-empty").hidden = true;
  }

  // ------------------------------------------------------------------ drawing pad
  const pad = $("#pad");
  const ctx = pad.getContext("2d");
  const BASE = 400; // stroke widths are expressed relative to a 400px canvas
  const strokes = []; // [{w, pts:[[x,y],...]}] in normalised [0,1] coordinates
  let current = null;
  let penWidth = 18;

  function resizePad() {
    const r = pad.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    pad.width = Math.round(r.width * dpr);
    pad.height = Math.round(r.height * dpr);
    redraw();
  }

  function drawStroke(c, s, size) {
    const pts = s.pts;
    c.lineWidth = (s.w / BASE) * size;
    c.lineCap = "round";
    c.lineJoin = "round";
    c.strokeStyle = s.c || "#111827";
    c.fillStyle = s.c || "#111827";
    if (pts.length === 1) {
      c.beginPath();
      c.arc(pts[0][0] * size, pts[0][1] * size, c.lineWidth / 2, 0, Math.PI * 2);
      c.fill();
      return;
    }
    c.beginPath();
    c.moveTo(pts[0][0] * size, pts[0][1] * size);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i][0] + pts[i + 1][0]) / 2;
      const my = (pts[i][1] + pts[i + 1][1]) / 2;
      c.quadraticCurveTo(pts[i][0] * size, pts[i][1] * size, mx * size, my * size);
    }
    const last = pts[pts.length - 1];
    c.lineTo(last[0] * size, last[1] * size);
    c.stroke();
  }

  function redraw() {
    ctx.clearRect(0, 0, pad.width, pad.height);
    for (const s of strokes) drawStroke(ctx, s, pad.width);
    if (current) drawStroke(ctx, current, pad.width);
    const empty = strokes.length === 0 && !current;
    $("#canvas-empty").style.opacity = empty ? "1" : "0";
    $("#submit-draw").disabled = empty || currentLabel() == null;
  }

  function pointFrom(e) {
    const r = pad.getBoundingClientRect();
    return [
      Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
    ];
  }

  pad.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    pad.setPointerCapture(e.pointerId);
    current = { w: penWidth, c: inkColor, pts: [pointFrom(e)] };
    redraw();
  });
  pad.addEventListener("pointermove", (e) => {
    if (!current) return;
    e.preventDefault();
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of evs.length ? evs : [e]) current.pts.push(pointFrom(ev));
    redraw();
  });
  const endStroke = () => {
    if (!current) return;
    strokes.push(current);
    current = null;
    redraw();
  };
  pad.addEventListener("pointerup", endStroke);
  pad.addEventListener("pointercancel", endStroke);
  new ResizeObserver(resizePad).observe(pad);

  function clearPad() { strokes.length = 0; current = null; redraw(); }
  $("#clear-pad").addEventListener("click", clearPad);
  $("#undo-stroke").addEventListener("click", () => { strokes.pop(); redraw(); });

  $$(".pen").forEach((b) => b.addEventListener("click", () => {
    penWidth = Number(b.dataset.w);
    $$(".pen").forEach((x) => x.classList.toggle("active", x === b));
  }));

  // ---- ink colour (remembered between visits)
  let inkColor = "#111827";
  const customInk = $("#ink-custom");
  const customSwatch = $(".ink.custom");
  function setInk(color, swatch) {
    inkColor = color;
    $$(".ink").forEach((x) => {
      x.classList.toggle("active", x === swatch);
      x.setAttribute("aria-checked", String(x === swatch));
    });
    $(".pens").style.setProperty("--ink", color);
    store.set("dc_ink", color);
  }
  $$("button.ink").forEach((b) => b.addEventListener("click", () => setInk(b.dataset.c, b)));
  customInk.addEventListener("input", () => {
    customSwatch.style.setProperty("--c", customInk.value);
    setInk(customInk.value, customSwatch);
  });
  {
    const saved = store.get("dc_ink", null);
    const match = saved && $$("button.ink").find((b) => b.dataset.c === saved);
    if (match) setInk(saved, match);
    else if (saved && /^#[0-9a-f]{6}$/i.test(saved)) {
      customInk.value = saved;
      customSwatch.style.setProperty("--c", saved);
      setInk(saved, customSwatch);
    } else setInk(inkColor, $("button.ink"));
  }
  /** Ink used in the current drawing: one hex colour, or "mixed". */
  const drawingInk = () => {
    const colours = new Set(strokes.map((s) => s.c));
    return colours.size === 1 ? [...colours][0] : "mixed";
  };

  // ---- guided / free label selection
  let mode = "guided";
  let queue = shuffle([...Array(10).keys()]);
  const doneInRound = new Set();
  let freeLabel = null;

  const currentLabel = () => (mode === "guided" ? queue[0] : freeLabel);

  function renderPrompt() {
    const d = currentLabel();
    const el = $("#prompt-digit");
    el.textContent = d ?? "?";
    el.classList.remove("bump"); void el.offsetWidth; el.classList.add("bump");
    $("#prompt-hint").textContent = d == null ? "Pick a digit below" : "Draw this digit";
    $("#prompt-sub").textContent = mode === "guided"
      ? `${doneInRound.size} of 10 done in this round`
      : (d == null ? "Then draw it in the box" : "Pick another digit any time (keys 0–9)");
    $("#round-bar").style.width = `${doneInRound.size * 10}%`;
    $("#skip-btn").hidden = mode !== "guided";
    $("#draw-picker").hidden = mode !== "free";
    $$("#draw-picker button").forEach((b) => b.classList.toggle("active", Number(b.dataset.d) === freeLabel));
    $("#round-dots").replaceChildren(...[...Array(10).keys()].map((i) =>
      h("span", { class: doneInRound.has(i) ? "done" : (mode === "guided" && i === d ? "current" : "") }, i)));
    $("#sess-rounds").textContent = state.rounds;
    redraw();
  }

  function buildPicker(container, onPick) {
    container.replaceChildren(...[...Array(10).keys()].map((i) =>
      h("button", { type: "button", dataset: { d: i }, "aria-label": `Digit ${i}`, onclick: () => onPick(i) }, i)));
  }
  buildPicker($("#draw-picker"), (d) => { freeLabel = d; renderPrompt(); });

  $$(".seg[data-mode]").forEach((b) => b.addEventListener("click", () => {
    mode = b.dataset.mode;
    $$(".seg[data-mode]").forEach((x) => {
      x.classList.toggle("active", x === b);
      x.setAttribute("aria-pressed", String(x === b));
    });
    renderPrompt();
  }));

  $("#skip-btn").addEventListener("click", () => {
    queue.push(queue.shift());
    clearPad();
    renderPrompt();
  });

  function advanceGuided(label) {
    doneInRound.add(label);
    queue = queue.filter((d) => d !== label);
    if (queue.length === 0) {
      state.rounds++;
      doneInRound.clear();
      queue = shuffle([...Array(10).keys()]);
      toast(`Round ${state.rounds} complete: all 10 digits saved`, "ok", 3200, "sparkles");
    }
  }

  async function exportDrawing() {
    const size = 400;
    const c = document.createElement("canvas");
    c.width = c.height = size;
    const cx = c.getContext("2d");
    cx.fillStyle = "#fff";
    cx.fillRect(0, 0, size, size);
    for (const s of strokes) drawStroke(cx, s, size);
    return canvasToBlob(c);
  }

  let submitting = false;
  async function submitDrawing() {
    const label = currentLabel();
    if (submitting || strokes.length === 0 || label == null) return;
    if (!ensureConsent()) return;
    submitting = true;
    const btn = $("#submit-draw");
    btn.disabled = true;
    try {
      const blob = await exportDrawing();
      await uploadSample(blob, label, "draw", { ink: drawingInk() });
      if (mode === "guided") advanceGuided(label);
      clearPad();
      renderPrompt();
    } catch (e) {
      toast(e.message, "err", 4000);
    } finally {
      submitting = false;
      redraw();
    }
  }
  $("#submit-draw").addEventListener("click", submitDrawing);

  // ------------------------------------------------------------------ photo cropping
  const pc = $("#photo-canvas");
  const pctx = pc.getContext("2d");
  const preview = $("#crop-preview");
  const prevCtx = preview.getContext("2d");
  const photo = { img: null, scale: 1, boxes: [], sel: null, drag: null, saved: 0 };

  buildPicker($("#photo-picker"), (d) => savePhotoCrop(d));
  const setPickerEnabled = (on) => $$("#photo-picker button").forEach((b) => (b.disabled = !on));
  setPickerEnabled(false);

  function loadPhoto(file) {
    if (!file || !file.type.startsWith("image/")) { toast("Please choose an image file.", "err"); return; }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      photo.img = img;
      const maxSide = 1600;
      photo.scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
      pc.width = Math.round(img.naturalWidth * photo.scale);
      pc.height = Math.round(img.naturalHeight * photo.scale);
      photo.boxes = []; photo.sel = null; photo.saved = 0;
      $("#photo-count").textContent = "0 saved";
      $("#dropzone").hidden = true;
      $("#photo-work").hidden = false;
      clearPreview();
      drawPhoto();
    };
    img.onerror = () => toast("This image format can't be opened by your browser (try JPG/PNG).", "err", 4500);
    img.src = url;
  }

  function drawPhoto() {
    if (!photo.img) return;
    pctx.drawImage(photo.img, 0, 0, pc.width, pc.height);
    const lw = Math.max(2, pc.width / 400);
    pctx.lineWidth = lw;
    pctx.font = `700 ${Math.max(14, pc.width / 40)}px system-ui, sans-serif`;
    for (const b of photo.boxes) {
      pctx.strokeStyle = "#059669";
      pctx.fillStyle = "rgba(5,150,105,.15)";
      pctx.fillRect(b.x, b.y, b.w, b.h);
      pctx.strokeRect(b.x, b.y, b.w, b.h);
      pctx.fillStyle = "#059669";
      pctx.fillText(String(b.label), b.x + lw * 2, b.y - lw * 2 > 12 ? b.y - lw * 2 : b.y + b.h + 16);
    }
    if (photo.sel) {
      const s = norm(photo.sel);
      pctx.strokeStyle = "#4f46e5";
      pctx.setLineDash([lw * 4, lw * 3]);
      pctx.strokeRect(s.x, s.y, s.w, s.h);
      pctx.setLineDash([]);
    }
  }

  const norm = (s) => ({
    x: Math.min(s.x0, s.x1), y: Math.min(s.y0, s.y1),
    w: Math.abs(s.x1 - s.x0), h: Math.abs(s.y1 - s.y0),
  });

  function photoPoint(e) {
    const r = pc.getBoundingClientRect();
    return [
      Math.min(pc.width, Math.max(0, ((e.clientX - r.left) / r.width) * pc.width)),
      Math.min(pc.height, Math.max(0, ((e.clientY - r.top) / r.height) * pc.height)),
    ];
  }

  pc.addEventListener("pointerdown", (e) => {
    if (!photo.img) return;
    e.preventDefault();
    pc.setPointerCapture(e.pointerId);
    const [x, y] = photoPoint(e);
    photo.sel = { x0: x, y0: y, x1: x, y1: y };
    photo.drag = true;
    drawPhoto();
  });
  pc.addEventListener("pointermove", (e) => {
    if (!photo.drag) return;
    e.preventDefault();
    const [x, y] = photoPoint(e);
    photo.sel.x1 = x; photo.sel.y1 = y;
    drawPhoto();
  });
  const endSel = () => {
    if (!photo.drag) return;
    photo.drag = false;
    const s = norm(photo.sel);
    if (s.w < 8 || s.h < 8) { photo.sel = null; clearPreview(); drawPhoto(); return; }
    renderPreview(s);
    setPickerEnabled(true);
    $("#crop-hint").replaceChildren(icon("check", "inline"), " Now tap the digit it shows");
  };
  pc.addEventListener("pointerup", endSel);
  pc.addEventListener("pointercancel", endSel);

  function cropToCanvas(s) {
    // Crop from the full-resolution image, not the downscaled display.
    const k = 1 / photo.scale;
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(s.w * k));
    c.height = Math.max(1, Math.round(s.h * k));
    c.getContext("2d").drawImage(photo.img, s.x * k, s.y * k, s.w * k, s.h * k, 0, 0, c.width, c.height);
    return c;
  }

  function renderPreview(s) {
    const c = cropToCanvas(s);
    const W = preview.width;
    prevCtx.fillStyle = "#fff";
    prevCtx.fillRect(0, 0, W, W);
    const k = Math.min(W / c.width, W / c.height);
    const w = c.width * k, hgt = c.height * k;
    prevCtx.drawImage(c, (W - w) / 2, (W - hgt) / 2, w, hgt);
  }

  function clearPreview() {
    prevCtx.fillStyle = "#fff";
    prevCtx.fillRect(0, 0, preview.width, preview.height);
    setPickerEnabled(false);
    $("#crop-hint").replaceChildren(icon("crop", "inline"), " Drag a box around one digit");
  }

  let photoBusy = false;
  async function savePhotoCrop(label) {
    if (!photo.sel || photoBusy) return;
    if (!ensureConsent()) return;
    photoBusy = true;
    setPickerEnabled(false);
    const s = norm(photo.sel);
    try {
      const blob = await canvasToBlob(cropToCanvas(s));
      await uploadSample(blob, label, "photo", { tool: $("#tool-select").value });
      photo.boxes.push({ ...s, label });
      photo.saved++;
      $("#photo-count").textContent = `${photo.saved} saved`;
      toast(`Saved a “${label}”.`);
      photo.sel = null;
      clearPreview();
    } catch (e) {
      toast(e.message, "err", 4500);
      setPickerEnabled(true);
    } finally {
      photoBusy = false;
      drawPhoto();
    }
  }

  for (const id of ["#photo-input", "#photo-input-files"]) {
    $(id).addEventListener("change", (e) => { loadPhoto(e.target.files[0]); e.target.value = ""; });
  }
  $("#photo-reset").addEventListener("click", () => {
    photo.img = null; photo.sel = null;
    $("#photo-work").hidden = true;
    $("#dropzone").hidden = false;
  });
  const dz = $("#dropzone");
  ["dragenter", "dragover"].forEach((t) => dz.addEventListener(t, (e) => { e.preventDefault(); dz.classList.add("over"); }));
  ["dragleave", "drop"].forEach((t) => dz.addEventListener(t, (e) => { e.preventDefault(); dz.classList.remove("over"); }));
  dz.addEventListener("drop", (e) => loadPhoto(e.dataTransfer.files[0]));
  // Allow dropping a photo anywhere on the Photo tab.
  $("#tab-photo").addEventListener("dragover", (e) => e.preventDefault());
  $("#tab-photo").addEventListener("drop", (e) => { e.preventDefault(); if (e.dataTransfer.files[0]) loadPhoto(e.dataTransfer.files[0]); });

  // ------------------------------------------------------------------ progress
  let progressSplit = null;
  let lastStats = null;

  async function loadStats() {
    try {
      await loadConfig();
      lastStats = await adminApi("/api/stats");
    } catch (e) { toast(e.message, "err"); return; }
    const isAdmin = document.body.classList.contains("is-admin");
    progressSplit = (isAdmin && progressSplit) || state.config.active_split;
    renderStats();
  }

  function renderStats() {
    const st = lastStats;
    const target = state.config.target_per_class;
    const counts = st.counts[progressSplit] || Array(10).fill(0);
    const total = counts.reduce((a, b) => a + b, 0);
    const met = counts.filter((n) => n >= target).length;
    const neediest = counts.indexOf(Math.min(...counts));
    $("#kpis").replaceChildren(
      kpi("db", total, "images collected"),
      kpi("users", st.contributors, "contributors"),
      kpi("target", `${met}/10`, `digits reached ${target}`),
      kpi("sparkles", met === 10 ? "All set" : neediest, met === 10 ? "every digit is complete" : "needs the most help"),
    );
    $("#split-switch").replaceChildren(...state.config.splits.map((s) => {
      const n = (st.counts[s] || []).reduce((a, b) => a + b, 0);
      return h("button", {
        type: "button", class: `seg ${s === progressSplit ? "active" : ""}`, "aria-pressed": String(s === progressSplit),
        onclick: () => { progressSplit = s; renderStats(); },
      }, `${s} (${n})`);
    }));

    const max = Math.max(target, ...counts, 1) * 1.1;
    const bars = $("#bars");
    bars.replaceChildren(...counts.map((n, d) =>
      h("div", { class: "bar", title: `Digit ${d}: ${n} images` },
        h("div", { class: "col" },
          h("div", { class: `fill ${n >= target ? "met" : ""}`, style: `height:${(n / max) * 100}%` },
            h("span", { class: "n" }, n))),
        h("div", { class: "d" }, d))));
    {
      const line = h("div", { class: "target-line" }, h("span", {}, `target ${target}`));
      // Position the line against the real pixel height of the bar columns.
      requestAnimationFrame(() => {
        const col = bars.querySelector(".col");
        if (!col) return;
        const colRect = col.getBoundingClientRect(), barsRect = bars.getBoundingClientRect();
        line.style.bottom = `${barsRect.bottom - colRect.bottom + colRect.height * (target / max)}px`;
      });
      bars.append(line);
    }
    const missing = counts.reduce((a, n) => a + Math.max(0, target - n), 0);
    const low = counts.map((n, d) => [n, d]).sort((a, b) => a[0] - b[0]).slice(0, 3).map(([, d]) => d);
    $("#target-note").textContent = missing
      ? `${missing} more images needed to reach ${target} per digit. Most needed: ${low.join(", ")}.`
      : `Every digit has reached ${target}. Thank you! More writers still make the dataset better.`;
  }
  const kpi = (ic, v, label) => h("div", { class: "kpi" },
    h("span", { class: "kpi-icon" }, icon(ic)), h("strong", {}, v), h("span", {}, label));

  // ------------------------------------------------------------------ admin
  let adminToken = sessionStorage.getItem("dc_admin") || "";
  const PAGE = 60;
  let galOffset = 0;
  const adminHeaders = () => ({ "X-Admin-Token": adminToken });

  async function adminApi(path, opts = {}) {
    try {
      return await api(path, { ...opts, headers: { ...(opts.headers || {}), ...adminHeaders() } });
    } catch (e) {
      if (e.status === 401) lockAdmin();
      throw e;
    }
  }

  function setAdminMode(on) {
    document.body.classList.toggle("is-admin", on);
    if (!on) progressSplit = null; // contributors only see the active round
  }

  function lockAdmin() {
    adminToken = "";
    sessionStorage.removeItem("dc_admin");
    setAdminMode(false);
    // Leader-only pages are not available any more: go back to the contributor view.
    if (["admin", "progress"].includes(activeTab)) location.hash = "#draw";
  }

  /** Fill the admin page from the current config and load the review gallery. */
  async function showAdminArea() {
    await loadConfig();
    $("#set-split").value = state.config.active_split;
    $("#set-target").value = state.config.target_per_class;
    loadGallery();
  }

  // ---- leader sign-in dialog
  const leaderDialog = $("#leader-dialog");
  function openLeaderDialog() {
    $("#admin-token").value = "";
    $("#login-error").hidden = true;
    if (typeof leaderDialog.showModal === "function") leaderDialog.showModal();
    else leaderDialog.setAttribute("open", "");
  }
  function closeLeaderDialog() {
    if (leaderDialog.open) leaderDialog.close();
  }
  // Closing the leader dialog without signing in: carry on as a contributor.
  leaderDialog.addEventListener("close", () => {
    if (!document.body.classList.contains("is-admin") && !profileComplete()) openProfile();
  });
  $("#leader-link").addEventListener("click", openLeaderDialog);
  $("#leader-cancel").addEventListener("click", closeLeaderDialog);

  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const token = $("#admin-token").value.trim();
    const err = $("#login-error");
    err.hidden = true;
    try {
      await api("/api/admin/check", { headers: { "X-Admin-Token": token } });
    } catch (ex) {
      err.textContent = ex.status === 401 ? "That password is not correct." : ex.message;
      err.hidden = false;
      $("#admin-token").select();
      return;
    }
    adminToken = token;
    sessionStorage.setItem("dc_admin", adminToken);
    setAdminMode(true);
    closeLeaderDialog();
    toast("Signed in as group leader.");
    if (activeTab === "admin") showAdminArea(); else location.hash = "#admin";
  });
  $("#logout-btn").addEventListener("click", () => { lockAdmin(); toast("Signed out."); });

  $("#settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      state.config = await adminApi("/api/admin/settings", {
        method: "PUT",
        body: {
          active_split: $("#set-split").value,
          target_per_class: Number($("#set-target").value),
        },
      });
      $("#split-badge").textContent = state.config.active_split;
      toast("Settings saved.");
    } catch (err) { toast(err.message, "err"); }
  });

  $("#export-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("#export-btn");
    const btnLabel = btn.querySelector("span");
    btn.disabled = true;
    btnLabel.textContent = "Preparing…";
    try {
      const q = new URLSearchParams({
        split: $("#exp-split").value, kind: $("#exp-kind").value,
      });
      const res = await adminApi(`/api/admin/export?${q}`, { raw: true });
      const blob = await res.blob();
      const cd = res.headers.get("Content-Disposition") || "";
      const name = (cd.match(/filename="([^"]+)"/) || [])[1] || "dataset.zip";
      const a = h("a", { href: URL.createObjectURL(blob), download: name });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      toast(`Downloaded ${name}`);
    } catch (err) { toast(err.message, "err"); }
    finally { btn.disabled = false; btnLabel.textContent = "Download ZIP"; }
  });

  // filters
  $("#f-label").append(...[...Array(10).keys()].map((i) => h("option", { value: i }, `Digit ${i}`)));
  ["#f-split", "#f-label", "#f-verified", "#f-contrib"].forEach((id) =>
    $(id).addEventListener("change", () => { galOffset = 0; loadGallery(); }));
  $("#f-raw").addEventListener("change", () => loadGallery());
  $("#prev-page").addEventListener("click", () => { galOffset = Math.max(0, galOffset - PAGE); loadGallery(); });
  $("#next-page").addEventListener("click", () => { galOffset += PAGE; loadGallery(); });

  let galItems = [];
  async function loadGallery() {
    const q = new URLSearchParams({ limit: PAGE, offset: galOffset });
    for (const [id, key] of [["#f-split", "split"], ["#f-label", "label"], ["#f-verified", "verified"], ["#f-contrib", "contributor"]]) {
      const v = $(id).value;
      if (v !== "") q.set(key, v);
    }
    let data;
    try { data = await adminApi(`/api/admin/samples?${q}`); } catch (e) { toast(e.message, "err"); return; }
    galItems = data.items;

    const sel = $("#f-contrib"), cur = sel.value;
    sel.replaceChildren(h("option", { value: "" }, "All contributors"),
      ...data.contributors.map((c) => h("option", { value: c }, c)));
    sel.value = cur;

    $("#gal-total").textContent = `${data.total} images`;
    const page = Math.floor(galOffset / PAGE) + 1, pages = Math.max(1, Math.ceil(data.total / PAGE));
    $("#page-info").textContent = `Page ${page} / ${pages}`;
    $("#prev-page").disabled = galOffset === 0;
    $("#next-page").disabled = galOffset + PAGE >= data.total;

    const showRaw = $("#f-raw").checked;
    $("#gallery").replaceChildren(...(galItems.length ? galItems.map((s) => tile(s, showRaw))
      : [h("p", { class: "empty-state" }, "No images match these filters.")]));
  }

  function tile(s, showRaw) {
    const el = h("div", { class: `tile ${s.verified ? "verified" : ""} ${showRaw ? "raw-mode" : ""}` });
    const update = async (patch) => {
      try {
        Object.assign(s, await adminApi(`/api/admin/samples/${s.id}`, { method: "PATCH", body: patch }));
        el.replaceWith(tile(s, showRaw));
      } catch (e) { toast(e.message, "err"); }
    };
    const labelSel = h("select", { "aria-label": "Label", onchange: (e) => update({ label: Number(e.target.value) }) },
      ...[...Array(10).keys()].map((i) => h("option", { value: i }, i)));
    labelSel.value = s.label;
    const splitSel = h("select", { "aria-label": "Split", onchange: (e) => update({ split: e.target.value }) },
      ...state.config.splits.map((x) => h("option", { value: x }, x)));
    splitSel.value = s.split;
    el.append(
      h("div", { class: "img", title: "Click to toggle verified", onclick: () => update({ verified: !s.verified }) },
        h("img", { src: showRaw ? s.raw_url : s.processed_url, alt: `Digit labelled ${s.label}`, loading: "lazy" }),
        h("span", { class: "tag" }, s.source),
        s.verified ? h("span", { class: "check-mark" }, icon("check")) : null),
      h("div", { class: "ctl" }, labelSel, splitSel,
        h("button", {
          class: "del", type: "button", title: "Delete", "aria-label": "Delete image",
          onclick: async () => {
            if (!confirm("Delete this image permanently?")) return;
            try { await adminApi(`/api/admin/samples/${s.id}`, { method: "DELETE" }); el.remove(); toast("Deleted."); }
            catch (e) { toast(e.message, "err"); }
          },
        }, icon("trash"))),
      h("div", { class: "who", title: s.created_at },
        /^#[0-9a-f]{6}$/.test(s.ink || "") ? h("span", { class: "ink-dot", style: `--c:${s.ink}`, title: `Ink ${s.ink}` })
          : s.ink === "mixed" ? h("span", { class: "ink-dot mixed", title: "Mixed inks" }) : null,
        `${s.contributor || "anonymous"} · ${s.handedness || "hand n/a"} · ${s.gender || "n/a"}`));
    return el;
  }

  $("#verify-page").addEventListener("click", async () => {
    const todo = galItems.filter((s) => !s.verified);
    if (!todo.length) { toast("Everything on this page is already verified."); return; }
    try {
      await Promise.all(todo.map((s) => adminApi(`/api/admin/samples/${s.id}`, { method: "PATCH", body: { verified: true } })));
      toast(`Verified ${todo.length} images.`);
      loadGallery();
    } catch (e) { toast(e.message, "err"); }
  });

  // ------------------------------------------------------------------ tabs & keyboard
  const TABS = ["draw", "photo", "progress", "admin"];
  let activeTab = "draw";

  function showTab() {
    const t = location.hash.slice(1);
    activeTab = TABS.includes(t) ? t : "draw";
    // Progress and Admin are for leaders only. Everyone else stays on Draw;
    // the old #admin link just opens the sign-in dialog on top of it.
    let wantsSignIn = false;
    if (["progress", "admin"].includes(activeTab) && !document.body.classList.contains("is-admin")) {
      wantsSignIn = activeTab === "admin";
      history.replaceState(null, "", "#draw");
      activeTab = "draw";
    }
    for (const name of TABS) {
      $(`#tab-${name}`).hidden = name !== activeTab;
      $(`.tabs [data-tab="${name}"]`).setAttribute("aria-selected", String(name === activeTab));
    }
    if (activeTab === "draw") resizePad();
    if (activeTab === "progress") loadStats();
    if (activeTab === "admin") showAdminArea();
    if (wantsSignIn && !leaderDialog.open) openLeaderDialog();
  }
  window.addEventListener("hashchange", showTab);

  document.addEventListener("keydown", (e) => {
    const tag = (e.target.tagName || "").toLowerCase();
    if (["input", "select", "textarea"].includes(tag) || dialog.open || leaderDialog.open) return;
    if (activeTab === "draw") {
      if (e.key === "Enter") { e.preventDefault(); submitDrawing(); }
      else if (e.key === "Escape") clearPad();
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); strokes.pop(); redraw(); }
      else if (mode === "free" && /^[0-9]$/.test(e.key)) { freeLabel = Number(e.key); renderPrompt(); }
    } else if (activeTab === "photo" && /^[0-9]$/.test(e.key) && photo.sel) {
      savePhotoCrop(Number(e.key));
    }
  });

  // ------------------------------------------------------------------ theme
  const root = document.documentElement;
  const systemDark = matchMedia("(prefers-color-scheme: dark)");

  function applyTheme(theme, animate = false) {
    if (animate) {
      root.classList.add("theme-anim");
      setTimeout(() => root.classList.remove("theme-anim"), 350);
    }
    root.dataset.theme = theme;
    $("#theme-color").content = theme === "dark" ? "#0b0b12" : "#f7f7fb";
    const next = theme === "dark" ? "light" : "dark";
    $("#theme-btn").setAttribute("aria-label", `Switch to ${next} mode`);
    $("#theme-btn").title = `${next[0].toUpperCase()}${next.slice(1)} mode`;
  }
  applyTheme(root.dataset.theme || (systemDark.matches ? "dark" : "light"));

  $("#theme-btn").addEventListener("click", () => {
    const theme = root.dataset.theme === "dark" ? "light" : "dark";
    try { localStorage.setItem("dc_theme", theme); } catch { /* private mode */ }
    applyTheme(theme, true);
  });
  // Follow the device setting until the user picks a theme themselves.
  systemDark.addEventListener("change", (e) => {
    let saved = null;
    try { saved = localStorage.getItem("dc_theme"); } catch { /* ignore */ }
    if (!saved) applyTheme(e.matches ? "dark" : "light", true);
  });

  // ------------------------------------------------------------------ boot
  (async () => {
    renderProfile();
    renderPrompt();
    // Leaders who unlocked admin earlier in this tab keep their extra menu.
    if (adminToken) {
      try { await api("/api/admin/check", { headers: adminHeaders() }); setAdminMode(true); }
      catch { lockAdmin(); }
    }
    showTab();
    await loadConfig();
    const isAdmin = document.body.classList.contains("is-admin");
    if (!profileComplete() && !isAdmin && !leaderDialog.open) openProfile();
  })();
})();
