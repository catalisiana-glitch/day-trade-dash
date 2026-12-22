// Automatic logger for tickers that meet ALL 5 Warrior Trading (Ross) pillars
// at or after 07:00:00 America/New_York on a weekday trading day.
// Files: <dir>/YYYY-MM-DD.json and <dir>/YYYY-MM-DD.csv (one pair per ET date).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { marketSession } from "./session.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DIR = path.join(__dirname, "..", "saved-5of5");

export const CSV_HEADER = [
  "date_et", "symbol", "name", "first_seen_et", "first_seen_uk", "first_price", "first_change_pct",
  "first_volume", "first_rel_vol", "float_shares", "news_headline", "peak_price", "peak_change_pct",
  "last_seen_et", "times_seen",
];

const START_MINUTES = 7 * 60; // 07:00:00 ET

function pad(n) { return String(n).padStart(2, "0"); }
function dateStr(z) { return `${z.year}-${pad(z.month)}-${pad(z.day)}`; }
function clock(z) { return `${pad(z.hour)}:${pad(z.minute)}:${pad(z.second)} ${z.tz}`; }
function numOrNull(v) { return typeof v === "number" && Number.isFinite(v) ? v : null; }

export function etDateOf(date = new Date()) {
  return dateStr(marketSession(date).et);
}

export function isFiveOfFive(row) {
  if (!row) return false;
  if (row.pillarScore === 5) return true;
  const p = row.pillars;
  if (p && typeof p === "object") {
    const vals = Object.values(p);
    return vals.length === 5 && vals.every(Boolean);
  }
  return false;
}

function headlineOf(row) {
  const h = row.news?.headline || row.latestNews?.headline || null;
  return h ? String(h) : null;
}

function csvCell(v) {
  if (v == null) return "";
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(dateEt, tickers) {
  const lines = [CSV_HEADER.join(",")];
  for (const t of tickers) {
    lines.push(CSV_HEADER.map((k) => csvCell(k === "date_et" ? dateEt : t[k])).join(","));
  }
  return lines.join("\n") + "\n";
}

function atomicWrite(file, contents) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, contents);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

export class SavedFiveOfFive {
  constructor({ dir = DEFAULT_DIR, log = console } = {}) {
    this.dir = dir;
    this.log = log;
    this.days = new Map(); // dateEt -> Map(symbol -> record)
    this.corrupt = new Set(); // dates whose JSON could not be parsed: never overwrite them
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch (err) { this.log.error("saved-5of5 mkdir:", err.message); }
  }

  jsonPath(d) { return path.join(this.dir, `${d}.json`); }
  csvPath(d) { return path.join(this.dir, `${d}.csv`); }

  loadDay(d) {
    if (this.days.has(d)) return this.days.get(d);
    const map = new Map();
    const file = this.jsonPath(d);
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.tickers) ? parsed.tickers : null;
        if (!list) throw new Error("unexpected JSON shape");
        for (const t of list) if (t && t.symbol) map.set(String(t.symbol).toUpperCase(), { ...t });
        this.corrupt.delete(d);
      } catch (err) {
        this.corrupt.add(d);
        this.log.error(`saved-5of5: could not read ${file} (${err.message}); not overwriting it`);
      }
    }
    this.days.set(d, map);
    return map;
  }

  writeDay(d) {
    if (this.corrupt.has(d)) return false;
    const tickers = this.listFor(d);
    atomicWrite(this.jsonPath(d), JSON.stringify({ dateEt: d, count: tickers.length, updatedAt: new Date().toISOString(), tickers }, null, 2) + "\n");
    atomicWrite(this.csvPath(d), toCsv(d, tickers));
    return true;
  }

  listFor(d) {
    const map = this.loadDay(d);
    return [...map.values()].sort((a, b) => String(a.first_seen_et).localeCompare(String(b.first_seen_et)) || String(a.symbol).localeCompare(String(b.symbol)));
  }

  availableDates() {
    let files = [];
    try { files = fs.readdirSync(this.dir); } catch { return []; }
    return files.filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map((f) => f.slice(0, 10)).sort();
  }

  // Called after every completed (enriched) scan. Never throws.
  recordScan(rows, session, now = new Date()) {
    try {
      const sess = session && session.et ? session : marketSession(now);
      const et = sess.et;
      const dow = ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(et.weekday);
      if (!dow || et.minutes < START_MINUTES) return { recorded: false, reason: "before 07:00 ET or not a weekday" };
      if (!Array.isArray(rows)) return { recorded: false, reason: "no rows" };
      const d = dateStr(et);
      const map = this.loadDay(d);
      if (this.corrupt.has(d)) return { recorded: false, reason: "corrupt file" };
      const etClock = clock(et);
      const ukClock = clock(sess.uk);
      let changed = false;
      const added = [];
      for (const row of rows) {
        if (!isFiveOfFive(row) || !row.ticker) continue;
        const sym = String(row.ticker).toUpperCase();
        const price = numOrNull(row.price);
        const chg = numOrNull(row.changePct);
        const relVol = numOrNull(row.relVolPace ?? row.relVolRaw);
        const flt = numOrNull(row.floatShares);
        const news = headlineOf(row);
        const existing = map.get(sym);
        if (!existing) {
          map.set(sym, {
            symbol: sym,
            name: row.name || sym,
            first_seen_et: etClock,
            first_seen_uk: ukClock,
            first_price: price,
            first_change_pct: chg,
            first_volume: numOrNull(row.volume),
            first_rel_vol: relVol,
            float_shares: flt,
            news_headline: news,
            peak_price: price,
            peak_change_pct: chg,
            last_seen_et: etClock,
            times_seen: 1,
          });
          added.push(sym);
          changed = true;
          continue;
        }
        existing.times_seen = (Number(existing.times_seen) || 0) + 1;
        existing.last_seen_et = etClock;
        if (price != null && (existing.peak_price == null || price > existing.peak_price)) existing.peak_price = price;
        if (chg != null && (existing.peak_change_pct == null || chg > existing.peak_change_pct)) existing.peak_change_pct = chg;
        if ((existing.news_headline == null || existing.news_headline === "") && news) existing.news_headline = news;
        if (existing.float_shares == null && flt != null) existing.float_shares = flt;
        if ((!existing.name || existing.name === sym) && row.name) existing.name = row.name;
        changed = true;
      }
      if (changed) {
        this.writeDay(d);
        if (added.length) this.log.log(`saved-5of5 ${d}: new 5/5 ticker(s) ${added.join(", ")} at ${etClock}`);
      }
      return { recorded: true, dateEt: d, added, count: map.size };
    } catch (err) {
      this.log.error("saved-5of5 recordScan error:", err?.message || err);
      return { recorded: false, reason: err?.message || String(err) };
    }
  }

  read(dateEt) {
    const today = etDateOf();
    const d = dateEt && /^\d{4}-\d{2}-\d{2}$/.test(dateEt) ? dateEt : today;
    // Re-read from disk if not cached; cached map is authoritative while running.
    const tickers = this.listFor(d);
    return { dateEt: d, count: tickers.length, availableDates: this.availableDates(), tickers, csv: () => toCsv(d, tickers) };
  }
}

export const savedFiveOfFive = new SavedFiveOfFive();
