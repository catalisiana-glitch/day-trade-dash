const state = {
  snapshot: null,
  status: null,
  connected: false,
  muted: localStorage.getItem("dtd-muted") !== "0",
  watch: new Set(JSON.parse(localStorage.getItem("dtd-watch") || "[]")),
  panel: "hod",
  chartMode: "1m",
  detail: null,
  seenAlerts: new Set(),
  audio: null,
};

const $ = (id) => document.getElementById(id);

function fmtNum(n, d = 2) {
  if (n == null || Number.isNaN(n)) return "—";
  return Number(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtPct(n) {
  if (n == null || Number.isNaN(n)) return "—";
  const v = Number(n);
  return `${v > 0 ? "+" : ""}${v.toFixed(2)}%`;
}
function fmtVol(n) {
  if (n == null) return "—";
  const v = Number(n);
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(0)}K`;
  return String(Math.round(v));
}
function fmtFloat(n) {
  if (n == null) return "—";
  return `${(n / 1e6).toFixed(2)}M`;
}
function fmtCap(n) {
  if (n == null) return "—";
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  return `$${Math.round(n).toLocaleString()}`;
}
function clsPct(n) {
  if (n == null) return "num";
  return `num ${n >= 0 ? "up" : "down"}`;
}

function filters() {
  return {
    priceMin: Number($("priceMin").value || 0),
    priceMax: Number($("priceMax").value || 999),
    minGain: Number($("minGain").value || 0),
    minRvol: Number($("minRvol").value || 0),
    maxFloat: $("maxFloat").value ? Number($("maxFloat").value) : null,
    newsOnly: $("newsOnly").checked,
    q: $("searchBox").value.trim().toUpperCase(),
  };
}

function passFilter(row, f) {
  if (!row) return false;
  if (row.price != null && (row.price < f.priceMin || row.price > f.priceMax)) return false;
  if (f.minGain && (row.changePct == null || row.changePct < f.minGain)) return false;
  const rvol = row.relVolPace ?? row.relVolRaw;
  if (f.minRvol && (rvol == null || rvol < f.minRvol)) return false;
  if (f.maxFloat && (row.floatShares == null || row.floatShares > f.maxFloat)) return false;
  if (f.newsOnly && !row.news) return false;
  if (f.q && !(`${row.ticker} ${row.name || ""}`.toUpperCase().includes(f.q))) return false;
  return true;
}

function rowClass(row) {
  const bits = [];
  if (row.ultraLowFloat) bits.push("row-ulf");
  else if ((row.pillarScore || 0) >= 4 || (row.changePct || 0) >= 20) bits.push("row-hot");
  else if ((row.changePct || 0) >= 8 || (row.move5mPct || 0) >= 2) bits.push("row-build");
  return bits.join(" ");
}

function tagHtml(row) {
  const tag = row.strategy || "MOVER";
  let cls = "tag";
  if (tag.includes("HALT")) cls += " tag-halt";
  else if (tag.includes("ULF") || tag.includes("ULTRA")) cls += " tag-ulf";
  else if (tag.includes("5") || tag.includes("HOD")) cls += " tag-hot";
  return `<span class="${cls}">${tag}</span>`;
}

function dots(pillars) {
  if (!pillars) return "";
  const keys = ["price_2_20", "up_threshold", "rel_vol_5x", "float_under_20m", "fresh_news"];
  return `<span class="dots">${keys.map((k) => `<i class="dot ${pillars[k] ? "on" : ""}"></i>`).join("")}</span>`;
}

function newsCell(row) {
  const n = row.news || row.latestNews;
  if (!n?.headline) return "—";
  const href = n.url || row.yahooUrl;
  return `<a class="news-link" href="${href}" target="_blank" rel="noopener" title="${escapeHtml(n.headline)}">${escapeHtml(n.headline)}</a>`;
}

function escapeHtml(s) {
  return String(s || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function stockMap() {
  const map = new Map();
  for (const s of state.snapshot?.stocks || []) map.set(s.ticker, s);
  return map;
}

function renderHod() {
  const f = filters();
  const alerts = (state.snapshot?.alerts || []).filter((a) => {
    const live = stockMap().get(a.ticker) || a;
    return passFilter({ ...live, ...a, price: a.price ?? live.price, changePct: a.changePct ?? live.changePct }, f);
  });
  $("hodCount").textContent = String(alerts.length);
  const body = $("hodBody");
  if (!alerts.length) {
    body.innerHTML = `<tr><td class="empty" colspan="9">No HOD momentum alerts match the current filters.</td></tr>`;
    return;
  }
  body.innerHTML = alerts
    .map((a) => {
      const live = stockMap().get(a.ticker) || a;
      const row = { ...live, ...a };
      return `<tr class="${rowClass(row)}" data-sym="${a.ticker}">
        <td class="num">${a.timeEt || ""}</td>
        <td class="sym">${a.ticker}</td>
        <td class="num px" data-px="${a.ticker}">${fmtNum(a.price)}</td>
        <td class="${clsPct(a.changePct)}">${fmtPct(a.changePct)}</td>
        <td class="${clsPct(a.move5mPct)}">${fmtPct(a.move5mPct)}</td>
        <td class="num hide-sm">${fmtVol(a.volume)}</td>
        <td class="num hide-sm">${a.relVol != null ? `${fmtNum(a.relVol, 1)}×` : "—"}</td>
        <td class="num hide-sm ${a.ultraLowFloat ? "cyan" : ""}">${fmtFloat(a.floatShares)}</td>
        <td>${tagHtml(row)}</td>
      </tr>`;
    })
    .join("");
}

function renderGainers() {
  const f = filters();
  const filtered = (state.snapshot?.stocks || []).filter((r) => passFilter(r, f));
  const leaders = filtered.filter((r) => (r.pillarScore || 0) >= 3);
  const rows = (leaders.length ? leaders : filtered)
    .sort((a, b) => (b.pillarScore - a.pillarScore) || (b.changePct - a.changePct));
  $("gainCount").textContent = String(rows.length);
  const body = $("gainBody");
  if (!rows.length) {
    body.innerHTML = `<tr><td class="empty" colspan="8">No leading gainers match the current filters.</td></tr>`;
    return;
  }
  body.innerHTML = rows
    .map(
      (r) => `<tr class="${rowClass(r)}" data-sym="${r.ticker}">
        <td class="sym">${r.ticker}</td>
        <td>${dots(r.pillars)} <span class="num">${r.pillarScore}/5</span></td>
        <td class="num px" data-px="${r.ticker}">${fmtNum(r.price)}</td>
        <td class="${clsPct(r.changePct)}">${fmtPct(r.changePct)}</td>
        <td class="num">${fmtVol(r.volume)}</td>
        <td class="num">${(r.relVolPace ?? r.relVolRaw) != null ? `${fmtNum(r.relVolPace ?? r.relVolRaw, 1)}×` : "—"}</td>
        <td class="num hide-sm ${r.ultraLowFloat ? "cyan" : ""}">${fmtFloat(r.floatShares)}</td>
        <td class="col-news hide-sm">${newsCell(r)}</td>
      </tr>`
    )
    .join("");
}

function renderRunning() {
  const f = filters();
  const rows = (state.snapshot?.stocks || [])
    .filter((r) => passFilter(r, f) && r.move5mPct != null && r.move5mPct >= 1.5)
    .sort((a, b) => (b.move5mPct || 0) - (a.move5mPct || 0))
    .slice(0, 40);
  $("runCount").textContent = String(rows.length);
  const body = $("runBody");
  if (!rows.length) {
    body.innerHTML = `<tr><td class="empty" colspan="9">No 5-minute runners in the current scan.</td></tr>`;
    return;
  }
  body.innerHTML = rows
    .map(
      (r) => `<tr class="${rowClass(r)}" data-sym="${r.ticker}">
        <td class="sym">${r.ticker}</td>
        <td class="num px" data-px="${r.ticker}">${fmtNum(r.price)}</td>
        <td class="${clsPct(r.move5mPct)}">${fmtPct(r.move5mPct)}</td>
        <td class="${clsPct(r.changePct)}">${fmtPct(r.changePct)}</td>
        <td class="num">${(r.relVolPace ?? r.relVolRaw) != null ? `${fmtNum(r.relVolPace ?? r.relVolRaw, 1)}×` : "—"}</td>
        <td class="num hide-sm">${fmtVol(r.volume)}</td>
        <td class="num hide-sm ${r.ultraLowFloat ? "cyan" : ""}">${fmtFloat(r.floatShares)}</td>
        <td class="${clsPct(r.fromHodPct)} hide-sm">${fmtPct(r.fromHodPct)}</td>
        <td>${tagHtml(r)}</td>
      </tr>`
    )
    .join("");
}

function renderWatch() {
  const f = filters();
  const map = stockMap();
  const extreme = (state.snapshot?.stocks || []).filter((r) => r.views?.extreme && passFilter(r, f));
  const watched = [...state.watch].map((sym) => map.get(sym) || { ticker: sym, strategy: "WATCH", views: {} });
  const seen = new Set();
  const rows = [];
  for (const r of [...watched, ...extreme]) {
    if (seen.has(r.ticker)) continue;
    seen.add(r.ticker);
    rows.push(r);
  }
  $("watchCount").textContent = String(rows.length);
  const body = $("watchBody");
  if (!rows.length) {
    body.innerHTML = `<tr><td class="empty" colspan="9">Star a ticker or wait for an extreme mover.</td></tr>`;
    return;
  }
  body.innerHTML = rows
    .map((r) => {
      const flag = state.watch.has(r.ticker)
        ? "WATCH"
        : r.views?.possibleHalt
          ? "HALT?"
          : (r.changePct || 0) >= 25
            ? "EXTREME"
            : "SPIKE";
      return `<tr class="${rowClass(r)}" data-sym="${r.ticker}">
        <td><button class="star ${state.watch.has(r.ticker) ? "on" : ""}" data-star="${r.ticker}" type="button">★</button></td>
        <td class="sym">${r.ticker}</td>
        <td class="num px" data-px="${r.ticker}">${fmtNum(r.price)}</td>
        <td class="${clsPct(r.changePct)}">${fmtPct(r.changePct)}</td>
        <td class="${clsPct(r.move5mPct)} hide-sm">${fmtPct(r.move5mPct)}</td>
        <td class="num">${(r.relVolPace ?? r.relVolRaw) != null ? `${fmtNum(r.relVolPace ?? r.relVolRaw, 1)}×` : "—"}</td>
        <td class="num hide-md ${r.ultraLowFloat ? "cyan" : ""}">${fmtFloat(r.floatShares)}</td>
        <td><span class="tag ${flag === "HALT?" ? "tag-halt" : "tag-hot"}">${flag}</span></td>
        <td class="col-news hide-sm">${newsCell(r)}</td>
      </tr>`;
    })
    .join("");
}

function renderAll() {
  renderHod();
  renderGainers();
  renderRunning();
  renderWatch();
  updateChrome();
}

function updateChrome() {
  const snap = state.snapshot;
  const session = snap?.session || state.status?.session;
  const conn = $("connBadge");
  if (state.connected) {
    conn.textContent = "Live";
    conn.className = "badge badge-live";
  } else {
    conn.textContent = "Reconnecting";
    conn.className = "badge badge-down";
  }
  if (session) {
    $("sessionBadge").textContent = session.label;
    $("clockEt").textContent = `ET ${session.et.clock}`;
    $("clockUk").textContent = `UK ${session.uk.clock}`;
  }
  if (snap) {
    $("updatedAt").textContent = `Updated ${snap.latestQuoteTimeUk || snap.scanTimeUk} · ${snap.counts.movers} movers · ${snap.phase}`;
  }
  $("muteBtn").textContent = state.muted ? "Unmute" : "Mute";
}

function persistWatch() {
  localStorage.setItem("dtd-watch", JSON.stringify([...state.watch]));
}

function toggleStar(sym) {
  if (state.watch.has(sym)) state.watch.delete(sym);
  else state.watch.add(sym);
  persistWatch();
  renderWatch();
  if (state.detail?.stock?.ticker === sym) {
    $("starBtn").textContent = state.watch.has(sym) ? "Starred" : "Star";
  }
}

function ensureAudio() {
  if (!state.audio) state.audio = new (window.AudioContext || window.webkitAudioContext)();
  if (state.audio.state === "suspended") state.audio.resume();
  return state.audio;
}

function beep({ freq = 880, dur = 0.12, type = "sine", gain = 0.05, when = 0 }) {
  const ctx = ensureAudio();
  const t0 = ctx.currentTime + when;
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(gain, t0 + 0.015);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g).connect(ctx.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.02);
}

function playHod() {
  if (state.muted) return;
  beep({ freq: 740, dur: 0.09, type: "triangle", gain: 0.05 });
  beep({ freq: 988, dur: 0.12, type: "triangle", gain: 0.05, when: 0.1 });
}

function playPillar() {
  if (state.muted) return;
  beep({ freq: 660, dur: 0.08, type: "square", gain: 0.03 });
  beep({ freq: 880, dur: 0.08, type: "square", gain: 0.03, when: 0.09 });
  beep({ freq: 1174, dur: 0.16, type: "square", gain: 0.035, when: 0.18 });
}

function handleAlerts(alerts) {
  let hod = false;
  let pillar = false;
  for (const a of alerts || []) {
    if (state.seenAlerts.has(a.id)) continue;
    state.seenAlerts.add(a.id);
    if (a.fivePillar) pillar = true;
    else hod = true;
  }
  if (pillar) playPillar();
  else if (hod) playHod();
}

function drawChart(bars) {
  const canvas = $("chartCanvas");
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || 680;
  const cssH = 280;
  canvas.width = cssW * dpr;
  canvas.height = cssH * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  ctx.fillStyle = "#0a1016";
  ctx.fillRect(0, 0, cssW, cssH);
  if (!bars?.length) {
    ctx.fillStyle = "#8ea0b5";
    ctx.fillText("No intraday bars", 16, 24);
    return;
  }
  const pad = { l: 48, r: 10, t: 12, b: 28 };
  const w = cssW - pad.l - pad.r;
  const h = cssH - pad.t - pad.b;
  const highs = bars.map((b) => b.h ?? b.c);
  const lows = bars.map((b) => b.l ?? b.c);
  const max = Math.max(...highs);
  const min = Math.min(...lows);
  const span = max - min || 1;
  const volMax = Math.max(...bars.map((b) => b.v || 0), 1);
  const x = (i) => pad.l + (i + 0.5) * (w / bars.length);
  const y = (p) => pad.t + ((max - p) / span) * (h * 0.78);
  ctx.strokeStyle = "#1c2836";
  ctx.beginPath();
  for (let i = 0; i < 4; i++) {
    const yy = pad.t + (h * 0.78 * i) / 3;
    ctx.moveTo(pad.l, yy);
    ctx.lineTo(cssW - pad.r, yy);
  }
  ctx.stroke();
  bars.forEach((b, i) => {
    const cx = x(i);
    const up = (b.c ?? 0) >= (b.o ?? b.c ?? 0);
    ctx.strokeStyle = up ? "#3dff8a" : "#ff5d73";
    ctx.fillStyle = up ? "#3dff8a" : "#ff5d73";
    ctx.beginPath();
    ctx.moveTo(cx, y(b.h ?? b.c));
    ctx.lineTo(cx, y(b.l ?? b.c));
    ctx.stroke();
    const top = y(Math.max(b.o ?? b.c, b.c));
    const bot = y(Math.min(b.o ?? b.c, b.c));
    ctx.fillRect(cx - 2, top, 4, Math.max(1, bot - top));
    const vh = ((b.v || 0) / volMax) * (h * 0.18);
    ctx.globalAlpha = 0.35;
    ctx.fillRect(cx - 2, cssH - pad.b - vh, 4, vh);
    ctx.globalAlpha = 1;
  });
  ctx.fillStyle = "#8ea0b5";
  ctx.font = "11px IBM Plex Mono, monospace";
  ctx.fillText(max.toFixed(2), 6, pad.t + 8);
  ctx.fillText(min.toFixed(2), 6, pad.t + h * 0.78);
}

async function openDrawer(sym) {
  $("drawer").hidden = false;
  $("drawerSym").textContent = sym;
  $("drawerName").textContent = "Loading live quote…";
  $("quoteGrid").innerHTML = "";
  $("newsList").innerHTML = "";
  $("pillarBox").innerHTML = "";
  try {
    const res = await fetch(`/api/stock/${encodeURIComponent(sym)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Quote failed");
    state.detail = data;
    const s = data.stock;
    $("drawerName").textContent = `${s.name || ""} · ${s.exchange || ""}`;
    $("starBtn").textContent = state.watch.has(sym) ? "Starred" : "Star";
    $("tvLink").href = s.tradingViewUrl;
    $("yhLink").href = s.yahooUrl;
    const cells = [
      ["Price", fmtNum(s.price)],
      ["Day %", fmtPct(s.changePct)],
      ["Open", fmtNum(s.open)],
      ["High", fmtNum(s.dayHigh)],
      ["Low", fmtNum(s.dayLow)],
      ["Prev Close", fmtNum(s.prevClose)],
      ["Gap %", fmtPct(s.gapPct)],
      ["From HOD", fmtPct(s.fromHodPct)],
      ["5-Min %", fmtPct(s.move5mPct)],
      ["Volume", fmtVol(s.volume)],
      ["Rel Vol", (s.relVolPace ?? s.relVolRaw) != null ? `${fmtNum(s.relVolPace ?? s.relVolRaw, 1)}×` : "—"],
      ["Float", fmtFloat(s.floatShares)],
      ["Mkt Cap", fmtCap(s.marketCap)],
      ["Score", `${s.pillarScore}/5`],
      ["Quote age", s.quoteAgeSec != null ? `${s.quoteAgeSec}s` : "—"],
    ];
    $("quoteGrid").innerHTML = cells.map(([k, v]) => `<div><span>${k}</span><strong>${v}</strong></div>`).join("");
    const labels = [
      ["price_2_20", "Price $2–$20"],
      ["up_threshold", data.session?.id === "PRE" ? "Up ≥ 4% premarket" : "Up ≥ 10%"],
      ["rel_vol_5x", "Rel Vol ≥ 5×"],
      ["float_under_20m", "Float < 20M"],
      ["fresh_news", "News ≤ 48h"],
    ];
    $("pillarBox").innerHTML = `<h3>Ross 5-Pillar breakdown · ${s.pillarScore}/5</h3>` +
      labels.map(([k, lab]) => `<div>${s.pillars?.[k] ? "✅" : "⬜"} ${lab}</div>`).join("");
    const headlines = s.headlines?.length ? s.headlines : s.news ? [s.news] : [];
    $("newsList").innerHTML = headlines.length
      ? headlines.map((n) => `<li><a href="${n.url || s.yahooUrl}" target="_blank" rel="noopener">${escapeHtml(n.headline)}</a> <span class="muted">${n.publisher || ""} · ${n.ageHours != null ? `${n.ageHours}h` : ""}</span></li>`).join("")
      : "<li class='muted'>No recent Yahoo headlines.</li>";
    drawChart(state.chartMode === "5m" ? s.chart5?.bars : s.chart?.bars);
  } catch (err) {
    $("drawerName").textContent = err.message;
  }
}

function closeDrawer() {
  $("drawer").hidden = true;
}

function renderSettings() {
  const src = state.snapshot?.sourceStatus || state.status?.sources || {};
  $("settingsBody").innerHTML = `
    <p><strong>Primary feed:</strong> Yahoo Finance real-time screener, quotes, float, news, and intraday bars. No API key required.</p>
    <p><strong>Scan cadence:</strong> ${((state.status?.requestedPollIntervalMs || 10000) / 1000)}s while the US cash session, premarket, or after-hours is active. Closed markets back off to at least 60s.</p>
    <p><strong>Optional upgrades</strong> (unused until a later adapter is added):</p>
    <ul>
      <li>Alpaca: ${src.alpacaConfigured ? "keys detected in the environment" : "ALPACA_API_KEY / ALPACA_SECRET_KEY not set"}</li>
      <li>Polygon: ${src.polygonConfigured ? "key detected in the environment" : "POLYGON_API_KEY not set"}</li>
    </ul>
    <p>${src.note || ""}</p>
    <p>Relative volume basis: ${state.snapshot?.relVolBasis || "—"}</p>
    <p>Last scan error: ${state.status?.lastError || "none"}</p>
  `;
}

function applyTicks(ticks, stream) {
  if (stream) state.stream = stream;
  if (!state.snapshot || !ticks.length) return;
  const map = stockMap();
  let changed = false;
  for (const t of ticks) {
    const row = map.get(t.ticker);
    if (!row) continue;
    const prev = row.price;
    if (t.price != null) row.price = t.price;
    if (t.changePct != null) row.changePct = t.changePct;
    if (t.dayHigh != null) row.dayHigh = t.dayHigh;
    if (t.fromHodPct != null) row.fromHodPct = t.fromHodPct;
    if (t.volume != null) row.volume = t.volume;
    const dir = t.dir || (prev != null && t.price != null ? (t.price > prev ? 1 : t.price < prev ? -1 : 0) : 0);
    document.querySelectorAll('td.px[data-px="' + CSS.escape(t.ticker) + '"]').forEach((td) => {
      td.textContent = fmtNum(row.price);
      if (dir) {
        td.classList.remove("flash-up", "flash-down");
        void td.offsetWidth;
        td.classList.add(dir > 0 ? "flash-up" : "flash-down");
      }
    });
    changed = true;
  }
  state.lastTickAt = Date.now();
  if (changed) scheduleTickRender();
}

let tickRenderTimer = null;
function scheduleTickRender() {
  if (tickRenderTimer) return;
  tickRenderTimer = setTimeout(() => {
    tickRenderTimer = null;
    renderGainers();
    renderRunning();
    renderWatch();
    updateTickBadge();
  }, 1000);
}

function updateTickBadge() {
  const el = $("updatedAt");
  const st = state.stream;
  if (!el || !st) return;
  const base = el.textContent.replace(/ · stream.*$/, "");
  el.textContent = st.connected
    ? base + " · stream live (" + st.ticksLast10s + " ticks/10s)"
    : base + " · stream reconnecting (10s polling)";
}

function connectStream() {
  const es = new EventSource("/api/stream");
  es.addEventListener("open", () => {
    state.connected = true;
    updateChrome();
  });
  es.addEventListener("snapshot", (ev) => {
    const first = !state.snapshot;
    state.snapshot = JSON.parse(ev.data);
    state.connected = true;
    if (first) {
      for (const a of state.snapshot.alerts || []) state.seenAlerts.add(a.id);
    } else {
      handleAlerts(state.snapshot.alerts || []);
    }
    renderAll();
  });
  es.addEventListener("tick", (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    applyTicks(msg.ticks || [], msg.stream);
  });
  es.addEventListener("alerts", (ev) => {
    const alerts = JSON.parse(ev.data);
    handleAlerts(alerts);
    renderHod();
  });
  es.addEventListener("status", (ev) => {
    state.status = JSON.parse(ev.data);
    if (state.status.session) {
      $("sessionBadge").textContent = state.status.session.label;
    }
    updateChrome();
  });
  es.onerror = () => {
    state.connected = false;
    updateChrome();
    es.close();
    setTimeout(connectStream, 2000);
  };
}

function bind() {
  $("muteBtn").addEventListener("click", () => {
    state.muted = !state.muted;
    localStorage.setItem("dtd-muted", state.muted ? "1" : "0");
    if (!state.muted) ensureAudio();
    updateChrome();
  });
  $("scanBtn").addEventListener("click", async () => {
    $("scanBtn").disabled = true;
    try {
      await fetch("/api/scan", { method: "POST" });
    } finally {
      $("scanBtn").disabled = false;
    }
  });
  $("pollSelect").addEventListener("change", async () => {
    await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pollIntervalMs: Number($("pollSelect").value) }),
    });
  });
  $("settingsBtn").addEventListener("click", () => {
    renderSettings();
    $("settings").hidden = false;
  });
  $("closeSettings").addEventListener("click", () => { $("settings").hidden = true; });
  $("settingsBackdrop").addEventListener("click", () => { $("settings").hidden = true; });
  $("closeDrawer").addEventListener("click", closeDrawer);
  $("drawerBackdrop").addEventListener("click", closeDrawer);
  $("starBtn").addEventListener("click", () => {
    const sym = state.detail?.stock?.ticker;
    if (sym) toggleStar(sym);
  });
  document.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const [a, b] = btn.dataset.preset.split("-");
      $("priceMin").value = a;
      $("priceMax").value = b;
      document.querySelectorAll("[data-preset]").forEach((x) => x.classList.toggle("active", x === btn));
      renderAll();
    });
  });
  ["priceMin", "priceMax", "minGain", "minRvol", "maxFloat", "newsOnly", "searchBox"].forEach((id) => {
    $(id).addEventListener("input", renderAll);
    $(id).addEventListener("change", renderAll);
  });
  $("tabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest(".tab");
    if (!btn) return;
    state.panel = btn.dataset.panel;
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === btn));
    document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.dataset.panel === state.panel));
  });
  document.querySelector(".desk").addEventListener("click", (ev) => {
    const star = ev.target.closest("[data-star]");
    if (star) {
      ev.stopPropagation();
      toggleStar(star.dataset.star);
      return;
    }
    if (ev.target.closest("a")) return;
    const tr = ev.target.closest("tr[data-sym]");
    if (tr) openDrawer(tr.dataset.sym);
  });
  document.querySelectorAll("[data-chart]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.chartMode = btn.dataset.chart;
      document.querySelectorAll("[data-chart]").forEach((x) => x.classList.toggle("active", x === btn));
      const s = state.detail?.stock;
      if (s) drawChart(state.chartMode === "5m" ? s.chart5?.bars : s.chart?.bars);
    });
  });
  document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.dataset.panel === "hod"));
  setInterval(() => {
    const now = new Date();
    const et = new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short" }).format(now);
    const uk = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short" }).format(now);
    $("clockEt").textContent = `ET ${et}`;
    $("clockUk").textContent = `UK ${uk}`;
  }, 1000);
}

bind();
updateChrome();
connectStream();
fetch("/api/snapshot")
  .then((r) => (r.ok ? r.json() : null))
  .then((snap) => {
    if (snap?.stocks) {
      state.snapshot = snap;
      renderAll();
    }
  })
  .catch(() => {});
