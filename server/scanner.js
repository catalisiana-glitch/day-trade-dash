import { AsyncLocalStorage } from "node:async_hooks";
import { YahooClient, LISTED, num } from "./yahoo.js";
import { marketSession, formatTs } from "./session.js";
import { extendedGainers, tradingViewMovers, tradingViewSymbols, tvToYahooQuote } from "./extended.js";
import { YahooStreamer } from "./ystream.js";
import { FinnhubStreamer } from "./finnhub.js";
import { savedFiveOfFive } from "./saved-5of5.js";

const NEWS_HOURS = 48;
const GENERIC_WORDS = new Set([
  "inc", "inc.", "corp", "corp.", "corporation", "co", "co.", "company", "ltd", "ltd.", "limited", "plc", "holdings",
  "holding", "group", "the", "technologies", "technology", "international", "sa", "nv", "ag", "and", "&", "american",
  "depositary", "shares", "adr", "class", "common", "stock", "ordinary", "partners", "lp", "llc", "therapeutics",
  "pharmaceuticals", "pharma", "bio", "biosciences", "health", "energy", "resources", "financial", "capital", "global",
  "industries", "systems", "solutions", "labs", "acquisition", "bancorp", "trust", "fund", "mining", "metals",
]);

function rnd(x, n = 2) {
  const v = num(x);
  if (v == null) return null;
  const p = 10 ** n;
  return Math.round(v * p) / p;
}

function nameTokens(name) {
  if (!name) return [];
  const toks = [];
  for (const w of name.replace(/[,()]/g, " ").split(/\s+/)) {
    const wl = w.toLowerCase().replace(/\.$/, "");
    if (!wl || GENERIC_WORDS.has(wl) || wl.length < 3) continue;
    toks.push(wl);
    if (wl.includes("-")) {
      for (const part of wl.split("-")) {
        if (part.length >= 4 && !GENERIC_WORDS.has(part)) toks.push(part);
      }
    }
  }
  return toks.slice(0, 2);
}

function newsIsAbout(sym, name, title, related) {
  const t = (title || "").toLowerCase();
  for (const tok of nameTokens(name)) {
    const re = new RegExp(`(?<![a-z0-9])${tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`);
    if (re.test(t)) return true;
  }
  if (sym.length >= 2) {
    const tickerRe = new RegExp(`(?<![A-Za-z0-9])${sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`);
    if (tickerRe.test(title || "")) {
      const foreign = new RegExp(`(TSXV|TSX|CSE|ASX|LON|ETR|EPA)\\s*:\\s*${sym}`);
      if (!foreign.test(title || "")) return true;
    }
  }
  const rel = new Set((related || []).filter(Boolean));
  return rel.size === 1 && rel.has(sym);
}

function isEquityCandidate(q) {
  if (!q || q.quoteType !== "EQUITY") return false;
  if (!LISTED.includes(q.exchange)) return false;
  const name = `${q.longName || ""} ${q.shortName || ""} ${q.displayName || ""}`.toUpperCase();
  if (name.includes(" ETF") || name.endsWith("ETF") || name.includes(" ETN")) return false;
  return true;
}

function pickLiveQuote(q, sessionId, extMode = null) {
  // extMode: "pre" | "post" | null. In extended sessions prefer Yahoo's pre/post fields,
  // then the free extended-hours gainer sources (TradingView / StockAnalysis).
  // Only switch to extended-hours pricing when the market is actually in PRE or POST.
  const mode = sessionId === "PRE" ? "pre" : sessionId === "POST" ? "post" : null;
  const ext = q.__ext;
  if (mode === "pre") {
    const p = num(q.preMarketPrice);
    if (p != null) {
      const ch = num(q.preMarketChangePercent);
      return {
        price: p,
        changePct: ch,
        volume: num(q.preMarketVolume),
        quoteTime: num(q.preMarketTime),
        sessionPrice: "premarket",
        extSource: "Yahoo Finance premarket",
      };
    }
    if (ext && ext.price != null) {
      return { price: ext.price, changePct: ext.changePct, volume: ext.volume, quoteTime: null, sessionPrice: "premarket", extSource: ext.source };
    }
    if (sessionId === "PRE") {
      // No premarket trade yet: regular price is yesterday's close, so this is not a premarket mover.
      return { price: num(q.regularMarketPrice), changePct: null, volume: null, quoteTime: num(q.regularMarketTime), sessionPrice: "regular" };
    }
  }
  if (mode === "post") {
    const p = num(q.postMarketPrice);
    if (p != null) {
      return {
        price: p,
        changePct: num(q.postMarketChangePercent),
        volume: num(q.postMarketVolume) || num(q.regularMarketVolume),
        quoteTime: num(q.postMarketTime),
        sessionPrice: "after-hours",
        extSource: "Yahoo Finance after-hours",
      };
    }
    if (ext && ext.price != null) {
      return { price: ext.price, changePct: ext.changePct, volume: ext.volume, quoteTime: null, sessionPrice: "after-hours", extSource: ext.source };
    }
  }
  const regularPrice = num(q.regularMarketPrice);
  const regularChg = num(q.regularMarketChangePercent);
  const regularVol = num(q.regularMarketVolume);
  if (sessionId === "PRE") {
    const p = num(q.preMarketPrice);
    const ch = num(q.preMarketChangePercent);
    if (p != null) {
      return {
        price: p,
        changePct: ch != null ? ch : regularChg,
        volume: num(q.preMarketVolume) || regularVol,
        quoteTime: num(q.preMarketTime) || num(q.regularMarketTime),
        sessionPrice: "premarket",
      };
    }
  }
  if (sessionId === "POST") {
    const p = num(q.postMarketPrice);
    const ch = num(q.postMarketChangePercent);
    if (p != null) {
      return {
        price: p,
        changePct: ch != null ? ch : regularChg,
        volume: regularVol,
        quoteTime: num(q.postMarketTime) || num(q.regularMarketTime),
        sessionPrice: "after-hours",
      };
    }
  }
  return {
    price: regularPrice,
    changePct: regularChg,
    volume: regularVol,
    quoteTime: num(q.regularMarketTime),
    sessionPrice: "regular",
  };
}

function moveFromSpark(spark) {
  if (!spark?.closes?.length) return { move5: null, lastClose: null, sparkHigh: null };
  const closes = spark.closes.map(num).filter((x) => x != null);
  if (!closes.length) return { move5: null, lastClose: null, sparkHigh: null };
  const last = closes[closes.length - 1];
  const prev = closes.length >= 2 ? closes[closes.length - 2] : null;
  const move5 = prev && prev > 0 ? ((last - prev) / prev) * 100 : null;
  return { move5, lastClose: last, sparkHigh: Math.max(...closes) };
}

function packNews(item, nowMs) {
  if (!item) return null;
  const published = (item.providerPublishTime || 0) * 1000;
  if (!published) return null;
  const ageHours = (nowMs - published) / 3_600_000;
  return {
    headline: item.title,
    publisher: item.publisher || null,
    publishedUtc: new Date(published).toISOString(),
    ageHours: rnd(ageHours, 1),
    url: item.link || null,
    related: item.relatedTickers || [],
  };
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  const n = Math.max(1, Math.min(limit, items.length || 1));
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

// When Yahoo starts refusing this host (HTTP 401/403/429 on cloud IPs), stop calling it
// for a while so every scan is not slowed down by doomed requests + crumb retries.
const YAHOO_COOLDOWN_MS = 5 * 60_000;

export class Scanner {
  constructor() {
    this.yahoo = new YahooClient();
    this.floatCache = new Map();
    this.newsCache = new Map();
    this.sparkCache = new Map();
    this.prevHigh = new Map();
    this.prevPrice = new Map();
    this.alerted = new Map();
    this.alerts = [];
    this.snapshot = null;
    this.scanning = false;
    this.scanStartedAt = 0;
    this.scanRunId = 0;
    this.scanAls = new AsyncLocalStorage();
    this.activeScanRunId = 0;
    this.stuckScansReleased = 0;
    this.lastError = null;
    this.lastScanMs = null;
    this.scanCount = 0;
    this.pollIntervalMs = 10_000;
    this.listeners = new Set();
    this.timer = null;
    this.started = false;
    this.rows = [];
    this.rowIndex = new Map();
    this.extCache = new Map();
    this.liveTicks = new Map();
    this.pendingTicks = new Map();
    this.tickFlushTimer = null;
    this.lastTickSnapshotEmit = 0;
    this.streamer = null;
    this.finnhub = null;
    this.finnhubVolBase = new Map();
    this.tickAlerts = 0;
    this.yahooDownUntil = 0;
    this.yahooDownReason = null;
    this.yahooFundDownUntil = 0;
    this.tvCache = new Map();
    this.barsCache = new Map();
    this.chartDownUntil = 0;
  }

  /** 5-minute move + session high from Yahoo 1m chart (no crumb needed). Never throws. */
  async getBars5m(symbol) {
    const hit = this.barsCache.get(symbol);
    if (hit && Date.now() - hit.at < 45_000) return hit.value;
    try {
      const chart = await this.yahoo.chart(symbol, "1m", "1d");
      const bars = (chart?.bars || []).filter((b) => b.c != null);
      let value = null;
      if (bars.length) {
        const last = bars[bars.length - 1];
        // close ~5 minutes earlier
        let ref = null;
        for (let i = bars.length - 1; i >= 0; i--) {
          if (bars[i].t <= last.t - 5 * 60) { ref = bars[i]; break; }
        }
        const move5 = ref && ref.c > 0 ? ((last.c - ref.c) / ref.c) * 100 : null;
        const highs = bars.map((b) => b.h).filter((x) => x != null);
        value = { move5, high: highs.length ? Math.max(...highs) : null };
      }
      this.barsCache.set(symbol, { at: Date.now(), value });
      if (this.barsCache.size > 1000) this.barsCache.clear();
      return value;
    } catch {
      // Back off chart lookups for a few minutes if Yahoo refuses them too.
      this.chartFailStreak = (this.chartFailStreak || 0) + 1;
      if (this.chartFailStreak >= 5) {
        this.chartDownUntil = Date.now() + YAHOO_COOLDOWN_MS;
        this.chartFailStreak = 0;
      }
      return false;
    }
  }

  yahooAvailable() {
    return Date.now() >= this.yahooDownUntil;
  }

  noteYahooFailure(err, scope = "quotes") {
    const msg = String(err?.message || err || "");
    const hard = /HTTP (401|403|429)|crumb unavailable|non-JSON \((401|403)\)/.test(msg);
    if (scope === "fundamentals") {
      if (hard) this.yahooFundDownUntil = Date.now() + YAHOO_COOLDOWN_MS;
      return;
    }
    // Only auth-gated endpoints (v7 quote, custom screener) pause Yahoo quote lookups.
    if (hard && scope === "quotes") {
      this.yahooDownUntil = Date.now() + YAHOO_COOLDOWN_MS;
      this.yahooDownReason = msg.slice(0, 160);
    }
  }

  /** TradingView full rows for symbols, cached briefly. Never throws. */
  async tvRowsFor(symbols, maxAgeMs = 8_000) {
    const out = new Map();
    const need = [];
    for (const sym of symbols) {
      const hit = this.tvCache.get(sym);
      if (hit && Date.now() - hit.at < maxAgeMs) out.set(sym, hit.value);
      else need.push(sym);
    }
    if (need.length) {
      try {
        const got = await tradingViewSymbols(need);
        for (const [sym, v] of got) {
          this.tvCache.set(sym, { at: Date.now(), value: v });
          out.set(sym, v);
        }
      } catch (err) {
        console.error("TradingView symbol lookup failed:", err?.message || err);
      }
    }
    if (this.tvCache.size > 3000) {
      const cutoff = Date.now() - 10 * 60_000;
      for (const [k, v] of this.tvCache) if (v.at < cutoff) this.tvCache.delete(k);
    }
    return out;
  }

  onUpdate(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event, data) {
    for (const fn of this.listeners) {
      try {
        fn(event, data);
      } catch {
        /* ignore broken listeners */
      }
    }
  }

  status() {
    const session = marketSession();
    return {
      scanning: this.scanning,
      lastError: this.lastError,
      lastScanMs: this.lastScanMs,
      scanCount: this.scanCount,
      pollIntervalMs: this.effectiveInterval(session),
      requestedPollIntervalMs: this.pollIntervalMs,
      session,
      sources: this.sourceStatus(),
      clients: this.listeners.size,
    };
  }

  sourceStatus() {
    return {
      primary: this.yahooAvailable() ? "Yahoo Finance" : "TradingView",
      yahoo: this.yahooAvailable(),
      yahooNote: this.yahooAvailable() ? null : `Yahoo Finance unavailable from this host (${this.yahooDownReason}); using TradingView live scanner`,
      alpacaConfigured: Boolean(process.env.ALPACA_API_KEY && process.env.ALPACA_SECRET_KEY),
      polygonConfigured: Boolean(process.env.POLYGON_API_KEY),
      stream: this.streamer ? this.streamer.status() : null,
      finnhub: this.finnhubStatus(),
      note: "Discovery: Yahoo Finance screeners every scan, plus TradingView / StockAnalysis premarket and after-hours gappers in extended sessions. Live prices: Yahoo Finance WebSocket stream.",
    };
  }

  effectiveInterval(session = marketSession()) {
    if (!session.active) return Math.max(this.pollIntervalMs, 60_000);
    return this.pollIntervalMs;
  }

  setPollInterval(ms) {
    const allowed = [5000, 10000, 15000, 30000];
    if (!allowed.includes(ms)) throw new Error("Poll interval must be 5s, 10s, 15s, or 30s");
    this.pollIntervalMs = ms;
    this.restartTimer();
    this.emit("status", this.status());
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.scan("startup").catch((err) => {
      this.lastError = err.message;
      console.error("startup scan failed:", err);
      this.emit("status", this.status());
    });
    this.restartTimer();
    this.startStreamer();
  }

  startStreamer() {
    if (this.streamer) return;
    this.streamer = new YahooStreamer({
      onTick: (tick) => {
        try {
          this.applyTick(tick);
        } catch (err) {
          console.error("tick error:", err);
        }
      },
      onState: () => this.emit("status", this.status()),
    });
    this.streamer.start();
    this.startFinnhub();
    this.tickFlushTimer = setInterval(() => this.flushTicks(), 300);
  }

  finnhubStatus() {
    if (!this.finnhub) return { configured: Boolean(process.env.FINNHUB_API_KEY), connected: false, subscribedCount: 0, tickCount: 0, lastTickAt: null, lastError: null };
    return this.finnhub.status();
  }

  startFinnhub() {
    if (this.finnhub || !process.env.FINNHUB_API_KEY) return;
    this.finnhub = new FinnhubStreamer({
      apiKey: process.env.FINNHUB_API_KEY,
      onTick: (tick) => {
        try {
          this.applyFinnhubTick(tick);
        } catch (err) {
          console.error("finnhub tick error:", err?.message || err);
        }
      },
      onState: () => this.emit("status", this.status()),
    });
    this.finnhub.start();
    console.log("Finnhub live trade stream enabled (max 50 symbols)");
  }

  // Priority for the 50 Finnhub slots: Top Gappers (rows are sorted by change %), then Running Up, then High of Day.
  finnhubSymbols() {
    const rows = this.rows || [];
    const picked = [];
    const seen = new Set();
    const add = (sym) => {
      if (!sym || picked.length >= 50) return;
      const s = String(sym).toUpperCase();
      if (seen.has(s) || !/^[A-Z][A-Z0-9.\-]{0,11}$/.test(s)) return;
      seen.add(s);
      picked.push(s);
    };
    for (const r of rows.slice(0, 30)) add(r.ticker);
    for (const r of rows) if (r.views?.runningUp) add(r.ticker);
    for (const r of rows) if (r.views?.hodMomentum) add(r.ticker);
    for (const r of rows) add(r.ticker);
    return picked;
  }

  applyFinnhubTick(tick) {
    const row = this.rowIndex.get(tick.id);
    // Finnhub trade size is per-trade volume: add it on top of the last scanned day volume.
    if (row && tick.tradeVolume) {
      let base = this.finnhubVolBase.get(tick.id);
      if (!base || base.scanVolume !== row.volume || base.scanCount !== this.scanCount) {
        base = { scanVolume: row.volume, scanCount: this.scanCount, added: 0 };
      }
      base.added += tick.tradeVolume;
      this.finnhubVolBase.set(tick.id, base);
      if (row.volume != null) tick.dayVolume = row.volume + tick.tradeVolume;
    }
    this.applyTick(tick);
  }

  streamSymbols() {
    const rows = this.rows || [];
    const picked = [];
    const seen = new Set();
    const add = (sym) => {
      if (!sym || seen.has(sym)) return;
      seen.add(sym);
      picked.push(sym);
    };
    for (const r of rows.slice(0, 60)) add(r.ticker);
    for (const r of rows) if (r.views?.hodMomentum || r.views?.runningUp || (r.pillarScore || 0) >= 3) add(r.ticker);
    for (const a of this.alerts.slice(0, 40)) add(a.ticker);
    for (const r of rows) {
      if (picked.length >= 100) break;
      add(r.ticker);
    }
    return picked.slice(0, 100);
  }

  restartTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.releaseIfStuck();
      this.scan("poll").catch((err) => {
        this.lastError = err.message;
        this.emit("status", this.status());
      });
    }, this.effectiveInterval());
  }

  cached(map, key, ttlMs) {
    const hit = map.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    return undefined;
  }

  async getFloat(symbol) {
    const hit = this.cached(this.floatCache, symbol, 6 * 60 * 60_000);
    if (hit !== undefined) return hit;
    if (Date.now() < this.yahooFundDownUntil) return this.floatCache.get(symbol)?.value || null;
    try {
      const info = await this.yahoo.fundamentals(symbol);
      this.floatCache.set(symbol, { at: Date.now(), value: info });
      return info;
    } catch (err) {
      this.noteYahooFailure(err, "fundamentals");
      const stale = this.floatCache.get(symbol)?.value || null;
      return stale;
    }
  }

  async getNews(symbol, name, nowMs) {
    const hit = this.cached(this.newsCache, symbol, 8 * 60_000);
    if (hit !== undefined) return hit;
    try {
      const items = await this.yahoo.news(symbol);
      let best = null;
      let bestAny = null;
      for (const it of items) {
        if (!it?.title || !it.providerPublishTime) continue;
        const t = it.providerPublishTime * 1000;
        if (t > nowMs + 10 * 60_000) continue;
        const about = newsIsAbout(symbol, name, it.title, it.relatedTickers || []);
        if (!bestAny || t > bestAny.t) bestAny = { t, it, about };
        if (about && (!best || t > best.t)) best = { t, it, about };
      }
      const fresh = best && nowMs - best.t <= NEWS_HOURS * 3_600_000 ? packNews(best.it, nowMs) : null;
      if (fresh) fresh.aboutCompany = true;
      const latest = bestAny ? packNews(bestAny.it, nowMs) : null;
      if (latest) latest.aboutCompany = bestAny.about;
      const headlines = items.slice(0, 8).map((it) => packNews(it, nowMs)).filter(Boolean);
      const value = { fresh, latest, headlines };
      this.newsCache.set(symbol, { at: Date.now(), value });
      return value;
    } catch {
      return this.newsCache.get(symbol)?.value || { fresh: null, latest: null, headlines: [] };
    }
  }

  extendedMode(session) {
    if (session.id === "PRE") return "pre";
    if (session.id === "POST") return "post";
    // Supplement with this morning's premarket gappers through the first hour after the open.
    if (session.id === "REGULAR" && session.elapsedMin <= 60) return "pre";
    return null;
  }

  async collectUniverse(session = marketSession()) {
    const pool = new Map();
    const sources = [];
    const extSymbols = new Set();
    const mode = this.extendedMode(session);
    let yahooFound = 0;
    if (!this.yahooAvailable()) {
      sources.push(`Yahoo Finance paused (${this.yahooDownReason}); TradingView live scanner is primary`);
    } else {
    try {
      const custom = await this.yahoo.customGainers({ priceMin: 1, priceMax: 25, minChange: 4, minVolume: 50_000 });
      for (const q of custom) pool.set(q.symbol, q);
      yahooFound += custom.length;
      sources.push("Yahoo Finance custom screener (US listed, $1–$25, +4% or more)");
    } catch (err) {
      this.noteYahooFailure(err);
      sources.push(`Yahoo custom screener unavailable (${err.message})`);
    }
    for (const name of ["day_gainers", "small_cap_gainers", "most_actives"]) {
      if (!this.yahooAvailable()) break;
      try {
        const quotes = await this.yahoo.predefined(name, 250);
        for (const q of quotes) {
          if (!pool.has(q.symbol)) pool.set(q.symbol, q);
        }
        yahooFound += quotes.length;
        sources.push(`Yahoo Finance ${name}`);
      } catch (err) {
        sources.push(`Yahoo ${name} unavailable (${err.message})`);
      }
    }
    }
    // TradingView discovery for every session (premarket, regular, after-hours).
    // Always merged in, and the only discovery source when Yahoo refuses this host.
    const tvSymbols = new Set();
    try {
      const tv = await tradingViewMovers(session.id);
      for (const [sym, info] of tv) {
        tvSymbols.add(sym);
        this.tvCache.set(sym, { at: Date.now(), value: info });
        if (!pool.has(sym)) {
          const q = tvToYahooQuote(info, session.id);
          q.__tvOnly = true;
          pool.set(sym, q);
        } else {
          pool.get(sym).__tv = info;
        }
      }
      const label = session.id === "PRE" ? "premarket" : session.id === "POST" ? "after-hours" : "regular-session";
      sources.push(`TradingView ${label} scanner (${tv.size})`);
    } catch (err) {
      sources.push("TradingView scanner unavailable (" + (err?.message || err) + ")");
    }
    if (mode) {
      try {
        const ext = await extendedGainers(mode);
        sources.push(...ext.notes);
        for (const [sym, info] of ext.rows) {
          extSymbols.add(sym);
          this.extCache.set(sym, { ...info, mode, at: Date.now() });
          if (!pool.has(sym)) pool.set(sym, { symbol: sym, quoteType: "EQUITY", exchange: "NMS", __extOnly: true });
        }
      } catch (err) {
        sources.push("Extended-hours discovery unavailable (" + err.message + ")");
      }
    }
    for (const [sym, q] of pool) {
      const hit = this.extCache.get(sym);
      if (mode && hit && hit.mode === mode && Date.now() - hit.at < 180_000) q.__ext = hit;
    }
    return { pool, sources, extSymbols, mode, tvSymbols };
  }

  scoreRow(row, session) {
    const price = row.price;
    const chg = row.changePct;
    const rvol = row.relVolPace ?? row.relVolRaw;
    const flt = row.floatShares;
    const premarket = session.id === "PRE";
    const p1 = price != null && price >= 2 && price <= 20;
    const p2 = chg != null && (premarket ? chg >= 4 : chg >= 10);
    const p3 = rvol != null && rvol >= 5;
    const p4 = flt != null && flt < 20_000_000;
    const p5 = Boolean(row.news);
    const score = [p1, p2, p3, p4, p5].filter(Boolean).length;
    const hod =
      price != null &&
      price >= 1 &&
      price <= 20 &&
      chg != null &&
      chg >= 5 &&
      row.fromHodPct != null &&
      row.fromHodPct >= -1.5 &&
      ((rvol != null && rvol >= 2) || (row.move5mPct != null && row.move5mPct >= 1.5));
    const running =
      row.move5mPct != null &&
      row.move5mPct >= 1.2 &&
      price != null &&
      price >= 1 &&
      price <= 25 &&
      (chg == null || chg >= 2);
    const extreme = (chg != null && chg >= 25) || (rvol != null && rvol >= 15) || (row.move5mPct != null && row.move5mPct >= 8);
    const quoteAgeSec = row.quoteTime ? Math.max(0, Date.now() / 1000 - row.quoteTime) : null;
    const possibleHalt =
      session.id === "REGULAR" &&
      quoteAgeSec != null &&
      quoteAgeSec >= 180 &&
      ((chg != null && chg >= 10) || extreme);
    return {
      pillars: {
        price_2_20: p1,
        up_threshold: p2,
        rel_vol_5x: p3,
        float_under_20m: p4,
        fresh_news: p5,
      },
      pillarScore: score,
      views: {
        hodMomentum: hod,
        rossLeaders: score >= 3 || (p1 && p2),
        runningUp: running,
        extreme: extreme || possibleHalt,
        possibleHalt,
      },
    };
  }

  strategyTag(row) {
    if (row.views.possibleHalt) return "HALT?";
    if (row.pillarScore >= 5) return "5-PILLAR";
    if (row.views.hodMomentum && row.ultraLowFloat) return "HOD · ULF";
    if (row.views.hodMomentum) return "HOD MOM";
    if (row.pillarScore >= 4) return "4/5 ROSS";
    if (row.views.runningUp) return "5M RUN";
    if (row.ultraLowFloat) return "ULTRA-LOW";
    if (row.news) return "NEWS";
    return "MOVER";
  }

  maybeAlert(row, session) {
    if (!row.views.hodMomentum) return null;
    const prevHigh = this.prevHigh.get(row.ticker);
    const newHigh = row.dayHigh != null && (prevHigh == null || row.dayHigh > prevHigh + 1e-6);
    const last = this.alerted.get(row.ticker) || 0;
    if (last && !newHigh) return null;
    if (last && newHigh && Date.now() - last < 20_000) return null;
    const alert = {
      id: `${row.ticker}-${Date.now()}`,
      ts: Date.now(),
      timeEt: session.et.clock,
      timeUk: session.uk.clock,
      ticker: row.ticker,
      name: row.name,
      price: row.price,
      changePct: row.changePct,
      move5mPct: row.move5mPct,
      volume: row.volume,
      relVol: row.relVolPace ?? row.relVolRaw,
      floatShares: row.floatShares,
      ultraLowFloat: row.ultraLowFloat,
      fromHodPct: row.fromHodPct,
      newHigh,
      pillarScore: row.pillarScore,
      strategy: this.strategyTag(row),
      news: row.news,
      fivePillar: row.pillarScore >= 5,
    };
    this.alerted.set(row.ticker, Date.now());
    this.alerts.unshift(alert);
    if (this.alerts.length > 180) this.alerts.length = 180;
    return alert;
  }

  // Hard ceiling for one scan. Normal scans take 2-12s; anything past this means an
  // upstream call hung despite per-request timeouts, so the lock is force-released.
  static SCAN_HARD_LIMIT_MS = 120_000;

  releaseIfStuck() {
    if (!this.scanning) return false;
    const age = Date.now() - (this.scanStartedAt || 0);
    if (age <= Scanner.SCAN_HARD_LIMIT_MS) return false;
    this.stuckScansReleased += 1;
    this.activeScanRunId = 0; // the hung run may no longer publish or unlock a newer run
    this.scanning = false;
    this.lastError = `scan watchdog: released scan stuck for ${Math.round(age / 1000)}s`;
    console.error(this.lastError);
    return true;
  }

  async scan(reason = "poll") {
    this.releaseIfStuck();
    if (this.scanning) return this.snapshot;
    this.scanning = true;
    this.scanStartedAt = Date.now();
    const runId = ++this.scanRunId;
    this.activeScanRunId = runId;
    this.emit("status", this.status());
    return this.scanAls.run(runId, () => this.runScan(reason, runId));
  }

  async runScan(reason, runId) {
    const t0 = Date.now();
    const session = marketSession();
    const nowMs = Date.now();
    try {
      const { pool, sources, extSymbols, mode, tvSymbols } = await this.collectUniverse(session);
      const discoveredByTv = tvSymbols || new Set();
      const prelim = [];
      for (const q of pool.values()) {
        if (extSymbols.has(q.symbol) || q.__tvOnly) {
          if (!prelim.includes(q.symbol)) prelim.push(q.symbol);
          continue;
        }
        if (!isEquityCandidate(q)) continue;
        const live = pickLiveQuote(q, session.id, mode);
        const price = live.price;
        const chg = live.changePct;
        const vol = live.volume || 0;
        if (price == null || chg == null) continue;
        if (price < 1 || price > 25) continue;
        if (chg < 4) continue;
        if (vol < 80_000 && session.id === "REGULAR") continue;
        prelim.push(q.symbol);
      }

      // Yahoo v7 quotes (needs crumb auth). A 401/any failure must never abort the scan:
      // anything Yahoo does not return is filled from TradingView below.
      let quoteRows = [];
      let yahooQuotesOk = false;
      if (prelim.length && this.yahooAvailable()) {
        try {
          quoteRows = await this.yahoo.quotes(prelim);
          yahooQuotesOk = true;
        } catch (err) {
          this.noteYahooFailure(err);
          sources.push("Yahoo quotes unavailable (" + err.message + "); using TradingView live data");
        }
      }
      const quoteMap = new Map(quoteRows.map((q) => [q.symbol, q]));
      const symbols = quoteRows.filter(isEquityCandidate).map((q) => q.symbol);

      // TradingView fallback / supplement for every prelim symbol Yahoo did not return.
      const missing = prelim.filter((sym) => !quoteMap.has(sym));
      let tvFilled = 0;
      if (missing.length) {
        const tvRows = await this.tvRowsFor(missing);
        for (const sym of missing) {
          const tv = tvRows.get(sym);
          if (tv) {
            const q = tvToYahooQuote(tv, session.id);
            const poolExt = pool.get(sym)?.__ext;
            if (poolExt && !q.__ext) q.__ext = poolExt;
            quoteMap.set(sym, q);
            symbols.push(sym);
            tvFilled += 1;
            continue;
          }
          // Last resort: extended-hours discovery row (TradingView gappers / StockAnalysis).
          if (this.extCache.has(sym) && mode) {
            const hit = this.extCache.get(sym);
            quoteMap.set(sym, { symbol: sym, quoteType: "EQUITY", exchange: "NMS", longName: hit.name, __ext: hit });
            symbols.push(sym);
          } else if (pool.get(sym)?.__tvOnly) {
            quoteMap.set(sym, pool.get(sym));
            symbols.push(sym);
          }
        }
      }
      // Even when Yahoo answered, attach TradingView data where useful (float backup).
      for (const sym of symbols) {
        const q = quoteMap.get(sym);
        const tvHit = this.tvCache.get(sym);
        if (q && tvHit && !q.__tv && Date.now() - tvHit.at < 60_000) q.__tv = tvHit.value;
      }
      if (tvFilled) sources.push("TradingView live quotes for " + tvFilled + " symbols");
      const usingTradingView = !yahooQuotesOk || tvFilled > 0;

      let sparks = [];
      if (symbols.length && this.yahooAvailable()) {
        try {
          sparks = await this.yahoo.spark(symbols, "5m");
        } catch (err) {
          sources.push(`Yahoo 5m spark unavailable (${err.message})`);
        }
      }
      const sparkMap = new Map(sparks.map((s) => [s.symbol, s]));

      const baseRows = [];
      for (const sym of symbols) {
        const q = quoteMap.get(sym) || pool.get(sym);
        if (!q) continue;
        const poolExt = pool.get(sym)?.__ext;
        if (poolExt && !q.__ext) q.__ext = poolExt;
        const live = pickLiveQuote(q, session.id, mode);
        const price = live.price;
        let prev = num(q.regularMarketPreviousClose);
        const inExt = live.sessionPrice === "premarket" || live.sessionPrice === "after-hours";
        if (prev == null && live.changePct != null && price != null && live.changePct > -100) {
          prev = price / (1 + live.changePct / 100);
        }
        const open = num(q.regularMarketOpen);
        let high = inExt && session.id === "PRE" ? null : num(q.regularMarketDayHigh);
        let low = inExt && session.id === "PRE" ? null : num(q.regularMarketDayLow);
        if (inExt && q.__ext?.high != null) high = q.__ext.high;
        let vol = live.volume;
        if (vol == null && inExt && q.__ext?.volume != null) vol = q.__ext.volume;
        if (vol == null && !inExt) vol = num(q.regularMarketVolume);
        const spark = sparkMap.get(sym);
        const sparkMove = moveFromSpark(spark);
        if (sparkMove.sparkHigh != null && !(inExt && session.id === "PRE" && high != null)) {
          high = high == null ? sparkMove.sparkHigh : Math.max(high, sparkMove.sparkHigh);
        }
        if (high != null && price != null) high = Math.max(high, price);
        if (high == null && price != null) high = price;
        if (sparkMove.lastClose != null && (price == null || session.id !== "REGULAR")) {
          /* keep session price */
        }
        const chg =
          live.changePct != null
            ? live.changePct
            : price != null && prev
              ? ((price - prev) / prev) * 100
              : null;
        if (price == null || chg == null || price < 1 || price > 25 || chg < 4) continue;
        const gap = inExt && chg != null ? chg : open != null && prev ? ((open - prev) / prev) * 100 : null;
        const fromHod = price != null && high ? ((price - high) / high) * 100 : null;
        const avg10 = num(q.averageDailyVolume10Day);
        const avg3m = num(q.averageDailyVolume3Month);
        const avg = avg10 || avg3m;
        const rvolRaw = vol && avg ? vol / avg : null;
        const rvolPace = rvolRaw != null && session.midSession ? rvolRaw / session.fraction : rvolRaw;
        const cachedFund = this.floatCache.get(sym)?.value;
        const cachedNews = this.newsCache.get(sym)?.value;
        const row = {
          ticker: sym,
          name: q.longName || q.shortName || q.displayName || cachedFund?.longName || sym,
          exchange: q.fullExchangeName || q.exchange,
          exchangeCode: q.exchange,
          price: rnd(price),
          prevClose: rnd(prev),
          open: rnd(open),
          dayHigh: rnd(high),
          dayLow: rnd(low),
          changePct: rnd(chg),
          gapPct: rnd(gap),
          fromHodPct: rnd(fromHod),
          volume: vol != null ? Math.round(vol) : null,
          avgVolume: avg != null ? Math.round(avg) : cachedFund?.avgVolume || null,
          relVolRaw: rnd(rvolRaw),
          relVolPace: rnd(rvolPace),
          floatShares: cachedFund?.floatShares ?? null,
          marketCap: num(q.marketCap) || cachedFund?.marketCap || null,
          ultraLowFloat: cachedFund?.floatShares != null && cachedFund.floatShares < 10_000_000,
          move5mPct: rnd(sparkMove.move5),
          news: cachedNews?.fresh || null,
          latestNews: cachedNews?.latest || null,
          headlines: cachedNews?.headlines || [],
          quoteTime: live.quoteTime,
          quoteTimeUk: formatTs(live.quoteTime),
          quoteAgeSec: live.quoteTime ? Math.max(0, Math.round(Date.now() / 1000 - live.quoteTime)) : null,
          marketState: q.marketState || session.id,
          sessionPrice: live.sessionPrice,
          priceSource: live.extSource || "Yahoo Finance",
          extDiscovered: extSymbols.has(sym),
          yahooUrl: `https://finance.yahoo.com/quote/${sym}`,
          tradingViewUrl: tradingViewUrl(sym, q.exchange),
        };
        if (row.floatShares == null && q.__ext?.floatShares) row.floatShares = Math.round(q.__ext.floatShares);
        if (row.floatShares == null && q.__tv?.floatShares) row.floatShares = Math.round(q.__tv.floatShares);
        if (row.floatShares != null) row.ultraLowFloat = row.floatShares < 10_000_000;
        if (q.__fromTradingView) {
          row.priceSource = live.sessionPrice === "premarket" ? "TradingView premarket" : live.sessionPrice === "after-hours" ? "TradingView after-hours" : "TradingView";
          if (row.avgVolume == null && q.__tv?.avgVolume30) row.avgVolume = Math.round(q.__tv.avgVolume30);
          if (row.marketCap == null && q.__tv?.marketCap) row.marketCap = q.__tv.marketCap;
        }
        row.tvDiscovered = discoveredByTv.has(sym);
        Object.assign(row, this.scoreRow(row, session));
        row.strategy = this.strategyTag(row);
        baseRows.push(row);
      }

      baseRows.sort((a, b) => (b.changePct || 0) - (a.changePct || 0));
      this.setRows(baseRows, session);
      this.publishSnapshot({
        session,
        sources,
        rows: baseRows,
        reason,
        elapsedMs: Date.now() - t0,
        phase: "quotes",
      });

      const enrichList = [];
      const seen = new Set();
      for (const row of baseRows.slice(0, 70)) {
        enrichList.push(row);
        seen.add(row.ticker);
      }
      for (const row of baseRows) {
        if (enrichList.length >= 95) break;
        if (seen.has(row.ticker)) continue;
        if (!this.floatCache.has(row.ticker) || !this.newsCache.has(row.ticker)) {
          enrichList.push(row);
          seen.add(row.ticker);
        }
      }
      // 5-minute move / intraday high from Yahoo spark. If spark is missing (blocked or
      // skipped), fall back to Yahoo 1-minute chart bars (includes pre/post market).
      const needBars = sparks.length === 0 && Date.now() >= this.chartDownUntil;
      let chartFailures = 0;
      await mapPool(enrichList, 4, async (row) => {
        const barsJob = needBars && row.move5mPct == null ? this.getBars5m(row.ticker) : Promise.resolve(null);
        const [fund, news, bars] = await Promise.all([
          this.getFloat(row.ticker),
          this.getNews(row.ticker, row.name, nowMs),
          barsJob,
        ]);
        if (bars === false) chartFailures += 1;
        if (bars && bars.move5 != null) {
          row.move5mPct = rnd(bars.move5);
          if (bars.high != null && row.price != null) {
            const h = Math.max(row.dayHigh ?? 0, bars.high, row.price);
            row.dayHigh = rnd(h);
            row.fromHodPct = h ? rnd(((row.price - h) / h) * 100) : row.fromHodPct;
          }
        }
        if (fund) {
          if (fund.floatShares != null && fund.floatShares > 0) row.floatShares = Math.round(fund.floatShares);
          if (fund.marketCap != null) row.marketCap = fund.marketCap;
          if (!row.avgVolume && fund.avgVolume10Day) row.avgVolume = Math.round(fund.avgVolume10Day);
          if (fund.longName) row.name = fund.longName;
          if (row.volume && row.avgVolume) {
            row.relVolRaw = rnd(row.volume / row.avgVolume);
            row.relVolPace = rnd(session.midSession ? row.relVolRaw / session.fraction : row.relVolRaw);
          }
        }
        row.ultraLowFloat = row.floatShares != null && row.floatShares < 10_000_000;
        row.news = news.fresh;
        row.latestNews = news.latest;
        row.headlines = news.headlines;
        Object.assign(row, this.scoreRow(row, session));
        row.strategy = this.strategyTag(row);
      });

      const newAlerts = [];
      for (const row of baseRows) {
        const alert = this.maybeAlert(row, session);
        if (alert) newAlerts.push(alert);
        if (row.dayHigh != null) this.prevHigh.set(row.ticker, row.dayHigh);
        if (row.price != null) this.prevPrice.set(row.ticker, row.price);
      }

      this.setRows(baseRows, session);
      this.lastError = null;
      this.lastScanMs = Date.now();
      this.scanCount += 1;
      const snap = this.publishSnapshot({
        session,
        sources: sources.concat([
          usingTradingView
            ? "TradingView live scanner (price, change, volume, float, avg volume) + Yahoo news/5-minute bars when available"
            : "Yahoo Finance quotes, float, news headlines, 5-minute bars",
        ]),
        rows: baseRows,
        reason,
        elapsedMs: Date.now() - t0,
        phase: "enriched",
      });
      // Log 5/5 Warrior Trading tickers seen at/after 07:00 ET (never breaks the scan).
      try {
        if (runId === this.scanRunId) savedFiveOfFive.recordScan(baseRows, marketSession());
      } catch (err) {
        console.error("saved-5of5 hook error:", err?.message || err);
      }
      if (this.streamer) {
        this.streamer.expectTicks = session.active;
        this.streamer.setSymbols(this.streamSymbols());
      }
      if (this.finnhub) this.finnhub.setSymbols(this.finnhubSymbols());
      if (newAlerts.length) this.emit("alerts", newAlerts);
      return snap;
    } catch (err) {
      this.lastError = err.message || String(err);
      this.emit("status", this.status());
      throw err;
    } finally {
      if (this.activeScanRunId === runId) {
        this.scanning = false;
        this.activeScanRunId = 0;
        this.emit("status", this.status());
      }
    }
  }


  setRows(rows, session) {
    // Carry forward any newer WebSocket tick that arrived while this scan was running.
    this.rows = rows;
    this.rowIndex = new Map(rows.map((r) => [r.ticker, r]));
    this.rowsSession = session;
    for (const row of rows) {
      const t = this.liveTicks.get(row.ticker);
      if (
        t &&
        Date.now() - t.at < 15000 &&
        this.tickMatchesSession(t, session) &&
        (!row.quoteTime || t.time == null || t.time >= row.quoteTime * 1000 - 2000)
      ) {
        this.applyTickToRow(row, t, session, false);
      }
    }
  }

  tickMatchesSession(tick, session) {
    const mh = tick.marketHours;
    if (mh == null) return true;
    if (session.id === "PRE") return mh === 0 || mh === 3;
    if (session.id === "REGULAR") return mh === 1;
    if (session.id === "POST") return mh === 2 || mh === 3;
    return true;
  }

  applyTick(tick) {
    const session = marketSession();
    this.liveTicks.set(tick.id, { ...tick, at: Date.now() });
    if (this.liveTicks.size > 2000) {
      const cutoff = Date.now() - 10 * 60_000;
      for (const [k, v] of this.liveTicks) if (v.at < cutoff) this.liveTicks.delete(k);
    }
    const row = this.rowIndex.get(tick.id);
    if (!row) return;
    if (!this.tickMatchesSession(tick, session)) return;
    const alerts = this.applyTickToRow(row, tick, session, true);
    const prevPending = this.pendingTicks.get(tick.id);
    this.pendingTicks.set(tick.id, {
      ticker: tick.id,
      price: row.price,
      changePct: row.changePct,
      dayHigh: row.dayHigh,
      fromHodPct: row.fromHodPct,
      volume: row.volume,
      relVol: row.relVolPace ?? row.relVolRaw,
      pillarScore: row.pillarScore,
      dir: prevPending?.dir && prevPending.price === row.price ? prevPending.dir : tick.__dir || 0,
      time: tick.time,
    });
    if (alerts && alerts.length) {
      this.tickAlerts += alerts.length;
      this.emit("alerts", alerts);
    }
  }

  applyTickToRow(row, tick, session, allowAlert) {
    const price = tick.price;
    if (price == null || !(price > 0)) return null;
    const oldPrice = row.price;
    tick.__dir = oldPrice == null || price === oldPrice ? 0 : price > oldPrice ? 1 : -1;
    row.price = rnd(price, 4);
    if (tick.changePercent != null) row.changePct = rnd(tick.changePercent);
    else if (row.prevClose) row.changePct = rnd(((price - row.prevClose) / row.prevClose) * 100);
    if (tick.dayVolume != null && tick.dayVolume > 0 && session.id !== "POST") row.volume = Math.round(tick.dayVolume);
    let high = row.dayHigh;
    if (tick.dayHigh != null && tick.dayHigh > 0 && session.id === "REGULAR") high = Math.max(high ?? 0, tick.dayHigh);
    const prevHigh = this.prevHigh.get(row.ticker);
    const madeNewHigh = price > (high ?? 0) + 1e-9 && (prevHigh == null || price > prevHigh + 1e-9);
    if (high == null || price > high) high = price;
    row.dayHigh = rnd(high, 4);
    row.fromHodPct = high ? rnd(((price - high) / high) * 100) : null;
    if (row.volume && row.avgVolume) {
      row.relVolRaw = rnd(row.volume / row.avgVolume);
      row.relVolPace = rnd(session.midSession ? row.relVolRaw / session.fraction : row.relVolRaw);
    }
    if (tick.time) {
      row.quoteTime = Math.round(tick.time / 1000);
      row.quoteTimeUk = formatTs(row.quoteTime);
    }
    row.liveTick = true;
    Object.assign(row, this.scoreRow(row, session));
    row.strategy = this.strategyTag(row);
    let alerts = null;
    if (allowAlert && madeNewHigh && row.views?.hodMomentum) {
      const a = this.maybeAlert(row, session);
      if (a) {
        a.live = true;
        alerts = [a];
      }
    }
    if (row.dayHigh != null && (prevHigh == null || row.dayHigh > prevHigh)) this.prevHigh.set(row.ticker, row.dayHigh);
    return alerts;
  }

  liveStreamStatus() {
    const y = this.streamer ? this.streamer.status() : null;
    const f = this.finnhub ? this.finnhub.status() : null;
    if (!f || !f.configured) return y;
    const base = y || {};
    return {
      ...base,
      connected: Boolean(base.connected || f.connected),
      ticksLast10s: (base.connected ? base.ticksLast10s || 0 : 0) + (f.ticksLast10s || 0),
      finnhub: { connected: f.connected, subscribedCount: f.subscribedCount, tickCount: f.tickCount },
    };
  }

  flushTicks() {
    if (!this.pendingTicks.size) return;
    const ticks = [...this.pendingTicks.values()];
    this.pendingTicks.clear();
    this.emit("tick", { ts: Date.now(), ticks, stream: this.liveStreamStatus() });
    // Keep newly connected-later snapshots fresh without resending the whole snapshot often.
    if (this.snapshot && Array.isArray(this.snapshot.stocks)) {
      const bySym = new Map(ticks.map((t) => [t.ticker, t]));
      // snapshot stocks are copies; refresh them from live rows periodically
      if (Date.now() - this.lastTickSnapshotEmit > 2000) {
        this.lastTickSnapshotEmit = Date.now();
        const live = this.rowIndex;
        this.snapshot.stocks = this.snapshot.stocks.map((s) => {
          const r = live.get(s.ticker);
          return r ? { ...s, ...r, chart: s.chart, chart5: s.chart5 } : s;
        });
        this.snapshot.alerts = this.alerts.map((a) => ({ ...a }));
        if (this.snapshot.counts) {
          const rows = this.rows;
          this.snapshot.counts.hod = rows.filter((r) => r.views?.hodMomentum).length;
          this.snapshot.counts.fiveOfFive = rows.filter((r) => r.pillarScore === 5).length;
        }
      }
    }
  }

  publishSnapshot({ session, sources, rows, reason, elapsedMs, phase }) {
    // A run that the watchdog abandoned must not overwrite newer results.
    const rid = this.scanAls.getStore();
    if (rid != null && rid !== this.scanRunId) return this.snapshot;
    const latestQuote = rows.reduce((m, r) => (r.quoteTime && r.quoteTime > m ? r.quoteTime : m), 0);
    const snap = {
      scanTime: new Date().toISOString(),
      scanTimeEt: session.et.label,
      scanTimeUk: session.uk.label,
      latestQuoteTimeUk: latestQuote ? formatTs(latestQuote) : null,
      marketState: session.id,
      marketLabel: session.label,
      session,
      relVolBasis: session.relVolBasis,
      reason,
      phase,
      elapsedMs,
      sources,
      sourceStatus: this.sourceStatus(),
      pollIntervalMs: this.effectiveInterval(session),
      counts: {
        movers: rows.length,
        hod: rows.filter((r) => r.views.hodMomentum).length,
        ross: rows.filter((r) => r.views.rossLeaders).length,
        fiveOfFive: rows.filter((r) => r.pillarScore === 5).length,
        running: rows.filter((r) => r.views.runningUp).length,
        extreme: rows.filter((r) => r.views.extreme).length,
        withFloat: rows.filter((r) => r.floatShares != null).length,
        withNews: rows.filter((r) => r.news).length,
      },
      criteria: {
        universe: "US-listed stocks (Nasdaq, NYSE, NYSE American; no OTC), price $1–$25, up ≥ 4%",
        pillars: [
          "Price $2–$20",
          session.id === "PRE" ? "Up ≥ 4% in premarket" : "Up ≥ 10% on the day",
          "Relative volume ≥ 5× (pace-adjusted in session)",
          "Float < 20M shares (ultra-low < 10M)",
          "Fresh news catalyst within 48h",
        ],
        hod: "$1–$20, up ≥ 5%, at or within 1.5% of high of day, with Rel Vol ≥ 2× or a 5-minute surge",
      },
      alerts: this.alerts.map((a) => ({ ...a })),
      stocks: rows.map((r) => ({
        ...r,
        pillars: { ...(r.pillars || {}) },
        views: { ...(r.views || {}) },
        news: r.news ? { ...r.news } : null,
        latestNews: r.latestNews ? { ...r.latestNews } : null,
        headlines: (r.headlines || []).map((h) => ({ ...h })),
      })),
    };
    this.snapshot = snap;
    this.emit("snapshot", snap);
    return snap;
  }

  async stockDetail(symbol) {
    const sym = String(symbol || "").toUpperCase().replace(/[^A-Z0-9.\-]/g, "");
    if (!sym) throw new Error("Invalid symbol");
    const session = marketSession();
    const safe = (pr) => Promise.resolve(pr).then((v) => v, () => null);
    const [quotes, chart1, chart5, fund, news] = await Promise.all([
      this.yahooAvailable() ? safe(this.yahoo.quotes([sym])) : Promise.resolve(null),
      safe(this.yahoo.chart(sym, "1m", "1d")),
      safe(this.yahoo.chart(sym, "5m", "1d")),
      safe(this.getFloat(sym)),
      safe(this.getNews(sym, null, Date.now())),
    ]);
    let q = quotes?.[0] || null;
    let detailSource = "Yahoo Finance";
    if (!q) {
      // Yahoo quote unavailable (e.g. HTTP 401 from cloud hosts): build it from TradingView.
      const tv = (await this.tvRowsFor([sym], 5_000)).get(sym);
      if (tv) {
        q = tvToYahooQuote(tv, session.id);
        detailSource = "TradingView";
      }
    }
    if (!q) {
      const row = this.rowIndex.get(sym);
      if (row) return { session, stock: { ...row }, source: row.priceSource || "TradingView" };
      throw new Error("No quote for " + sym);
    }
    const newsSafe = news || { fresh: null, latest: null, headlines: [] };


    const live = pickLiveQuote(q, session.id);
    const price = live.price;
    const prev = num(q.regularMarketPreviousClose);
    const open = num(q.regularMarketOpen);
    let high = num(q.regularMarketDayHigh);
    let low = num(q.regularMarketDayLow);
    if (chart1?.bars?.length) {
      const highs = chart1.bars.map((b) => b.h).filter((x) => x != null);
      const lows = chart1.bars.map((b) => b.l).filter((x) => x != null);
      if (highs.length) high = Math.max(high || 0, ...highs);
      if (lows.length) low = low == null ? Math.min(...lows) : Math.min(low, ...lows);
    }
    const vol = live.volume;
    const avg = num(q.averageDailyVolume10Day) || num(q.averageDailyVolume3Month) || fund?.avgVolume10Day || fund?.avgVolume;
    const rvolRaw = vol && avg ? vol / avg : null;
    const rvolPace = rvolRaw != null && session.midSession ? rvolRaw / session.fraction : rvolRaw;
    const chg = live.changePct != null ? live.changePct : price && prev ? ((price - prev) / prev) * 100 : null;
    const fromHod = price && high ? ((price - high) / high) * 100 : null;
    const gap = open && prev ? ((open - prev) / prev) * 100 : null;
    let move5 = null;
    if (chart5?.bars?.length >= 2) {
      const a = chart5.bars[chart5.bars.length - 2].c;
      const b = chart5.bars[chart5.bars.length - 1].c;
      if (a) move5 = ((b - a) / a) * 100;
    }
    const row = {
      ticker: sym,
      name: q.longName || q.shortName || fund?.longName || sym,
      exchange: q.fullExchangeName || q.exchange,
      exchangeCode: q.exchange,
      price: rnd(price),
      prevClose: rnd(prev),
      open: rnd(open),
      dayHigh: rnd(high),
      dayLow: rnd(low),
      changePct: rnd(chg),
      gapPct: rnd(gap),
      fromHodPct: rnd(fromHod),
      volume: vol != null ? Math.round(vol) : null,
      avgVolume: avg != null ? Math.round(avg) : null,
      relVolRaw: rnd(rvolRaw),
      relVolPace: rnd(rvolPace),
      floatShares: (fund?.floatShares ?? q.__tv?.floatShares) != null ? Math.round(fund?.floatShares ?? q.__tv.floatShares) : null,
      marketCap: num(q.marketCap) || fund?.marketCap || null,
      ultraLowFloat: (fund?.floatShares ?? q.__tv?.floatShares) != null && (fund?.floatShares ?? q.__tv.floatShares) < 10_000_000,
      move5mPct: rnd(move5),
      news: newsSafe.fresh,
      latestNews: newsSafe.latest,
      headlines: newsSafe.headlines,
      quoteTime: live.quoteTime,
      quoteTimeUk: formatTs(live.quoteTime),
      quoteAgeSec: live.quoteTime ? Math.max(0, Math.round(Date.now() / 1000 - live.quoteTime)) : null,
      marketState: q.marketState || session.id,
      yahooUrl: `https://finance.yahoo.com/quote/${sym}`,
      tradingViewUrl: tradingViewUrl(sym, q.exchange),
      chart: {
        interval: "1m",
        bars: (chart1?.bars || []).slice(-240),
      },
      chart5: {
        interval: "5m",
        bars: (chart5?.bars || []).slice(-120),
      },
    };
    Object.assign(row, this.scoreRow(row, session));
    row.strategy = this.strategyTag(row);
    return { session, stock: row, source: detailSource };
  }
}

function tradingViewUrl(symbol, exchange) {
  const map = { NMS: "NASDAQ", NGM: "NASDAQ", NCM: "NASDAQ", NYQ: "NYSE", ASE: "AMEX", PCX: "AMEX", BTS: "BATS" };
  const ex = map[exchange] || "NASDAQ";
  return `https://www.tradingview.com/chart/?symbol=${ex}:${symbol}`;
}
