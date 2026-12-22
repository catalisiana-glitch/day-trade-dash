import express from "express";
import compression from "compression";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Scanner } from "./scanner.js";
import { marketSession } from "./session.js";
import { savedFiveOfFive } from "./saved-5of5.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Minimal .env loader (no extra packages). Existing environment variables win.
function loadEnvFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith("#")) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] == null || process.env[m[1]] === "") process.env[m[1]] = v;
  }
}
loadEnvFile(path.join(__dirname, "..", ".env"));
const publicDir = path.join(__dirname, "..", "public");
const PORT = Number(process.env.PORT) || 3000;

const app = express();
const scanner = new Scanner();
const clients = new Set();

app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));
// gzip/brotli-free gzip compression for JSON + static assets (snapshot shrinks ~6-10x).
// SSE (/api/stream) is never compressed so live ticks are not buffered.
app.use(
  compression({
    threshold: 1024,
    filter: (req, res) => {
      if (req.path === "/api/stream") return false;
      const type = String(res.getHeader("Content-Type") || "");
      if (type.includes("text/event-stream")) return false;
      return compression.filter(req, res);
    },
  })
);
app.use(express.static(publicDir, { extensions: ["html"] }));

function sseSend(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

scanner.onUpdate((event, data) => {
  for (const res of clients) {
    try {
      sseSend(res, event, data);
    } catch {
      clients.delete(res);
    }
  }
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "day-trade-dash",
    session: marketSession(),
    scanCount: scanner.scanCount,
    lastScanMs: scanner.lastScanMs,
    lastError: scanner.lastError,
    finnhub: scanner.finnhubStatus(),
  });
});

app.get("/api/status", (_req, res) => {
  res.json(scanner.status());
});

app.get("/api/snapshot", (_req, res) => {
  if (!scanner.snapshot) {
    res.status(503).json({ error: "Scan warming up", status: scanner.status() });
    return;
  }
  res.json({ ...scanner.snapshot, finnhub: scanner.finnhubStatus(), sourceStatus: scanner.sourceStatus() });
});

app.get("/api/stream", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  clients.add(res);
  sseSend(res, "status", scanner.status());
  if (scanner.snapshot) sseSend(res, "snapshot", scanner.snapshot);
  const heartbeat = setInterval(() => {
    try {
      res.write(`: ping ${Date.now()}\n\n`);
    } catch {
      clearInterval(heartbeat);
    }
  }, 15000);
  req.on("close", () => {
    clearInterval(heartbeat);
    clients.delete(res);
  });
});

app.post("/api/scan", async (_req, res) => {
  try {
    const snap = await scanner.scan("manual");
    res.json({ ok: true, snapshot: snap, status: scanner.status() });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message, status: scanner.status() });
  }
});

app.post("/api/settings", (req, res) => {
  try {
    if (req.body?.pollIntervalMs != null) scanner.setPollInterval(Number(req.body.pollIntervalMs));
    res.json({ ok: true, status: scanner.status() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get("/api/stock/:symbol", async (req, res) => {
  try {
    const detail = await scanner.stockDetail(req.params.symbol);
    res.json(detail);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get("/api/saved-5of5", (req, res) => {
  try {
    const q = req.query?.date != null ? String(req.query.date) : "";
    if (q && !/^\d{4}-\d{2}-\d{2}$/.test(q)) {
      res.status(400).json({ error: "date must be YYYY-MM-DD" });
      return;
    }
    const out = savedFiveOfFive.read(q || undefined);
    res.setHeader("Cache-Control", "no-store");
    if (String(req.query?.format || "").toLowerCase() === "csv") {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="saved-5of5-${out.dateEt}.csv"`);
      res.send(out.csv());
      return;
    }
    res.json({ dateEt: out.dateEt, count: out.count, availableDates: out.availableDates, tickers: out.tickers });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(publicDir, "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Day Trade Dash listening on http://0.0.0.0:${PORT}`);
  scanner.start();
});

scanner.onUpdate((event, data) => {
  if (event === "status" && data?.lastError) {
    console.error("scan error:", data.lastError);
  }
  if (event === "snapshot" && data?.phase === "enriched") {
    console.log(
      `scan #${scanner.scanCount} ${data.marketLabel} movers=${data.counts?.movers} hod=${data.counts?.hod} 5/5=${data.counts?.fiveOfFive} ${data.elapsedMs}ms`
    );
  }
});
