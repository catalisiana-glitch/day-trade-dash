const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

const TV_URL = "https://scanner.tradingview.com/america/scan";

async function postJson(url, body, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": UA,
        Origin: "https://www.tradingview.com",
        Referer: "https://www.tradingview.com/",
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error("TradingView HTTP " + res.status);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

async function getText(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "text/html" }, signal: ctrl.signal });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.text();
  } finally {
    clearTimeout(t);
  }
}

function n(x) {
  if (x == null || x === "") return null;
  const f = Number(String(x).replace(/[%,]/g, ""));
  return Number.isFinite(f) ? f : null;
}

const TV_COLUMNS = [
  "name", "description", "exchange",
  "premarket_change", "premarket_close", "premarket_volume", "premarket_high",
  "postmarket_change", "postmarket_close", "postmarket_volume", "postmarket_high",
  "float_shares_outstanding", "relative_volume_10d_calc",
  "close", "change", "volume", "subtype", "average_volume_10d_calc", "type",
];

/** TradingView public scanner (no API key). session: "pre" | "post". */
export async function tradingViewExtended(session = "pre") {
  const p = session === "post" ? "postmarket" : "premarket";
  const filters = [
    { left: p + "_change", operation: "egreater", right: 4 },
    { left: p + "_close", operation: "in_range", right: [1, 25] },
    { left: "type", operation: "equal", right: "stock" },
    { left: "exchange", operation: "in_range", right: ["NYSE", "NASDAQ", "AMEX"] },
  ];
  if (session !== "post") filters.push({ left: "premarket_volume", operation: "egreater", right: 20000 });
  const json = await postJson(TV_URL, {
    filter: filters,
    options: { lang: "en" },
    markets: ["america"],
    symbols: { query: { types: [] }, tickers: [] },
    columns: TV_COLUMNS,
    sort: { sortBy: p + "_change", sortOrder: "desc" },
    range: [0, 150],
  });
  const out = new Map();
  for (const row of json?.data || []) {
    const d = row.d || [];
    const o = {};
    TV_COLUMNS.forEach((c, i) => (o[c] = d[i]));
    const sym = String(o.name || "").toUpperCase();
    if (!sym || /[^A-Z0-9-]/.test(sym)) continue;
    if (o.subtype && !["common", "adr"].includes(String(o.subtype))) continue;
    const price = n(o[p + "_close"]);
    const changePct = n(o[p + "_change"]);
    if (price == null || changePct == null) continue;
    out.set(sym, {
      symbol: sym,
      name: o.description || sym,
      exchange: o.exchange,
      price,
      changePct,
      volume: n(o[p + "_volume"]),
      high: n(o[p + "_high"]),
      floatShares: n(o.float_shares_outstanding),
      relVol: n(o.relative_volume_10d_calc),
      avgVolume10: n(o.average_volume_10d_calc),
      regularClose: n(o.close),
      source: "TradingView",
    });
  }
  return { rows: out, total: json?.totalCount ?? out.size };
}

/** StockAnalysis public gainers pages (no key), backup discovery. */
export async function stockAnalysisExtended(session = "pre") {
  const url =
    session === "post"
      ? "https://stockanalysis.com/markets/afterhours/gainers/"
      : "https://stockanalysis.com/markets/premarket/gainers/";
  const html = await getText(url);
  const out = new Map();
  const a = html.indexOf("<tbody");
  const b = html.indexOf("</tbody>");
  if (a < 0 || b < 0) return { rows: out, total: 0 };
  const tbody = html.slice(a, b);
  for (const tr of tbody.split(/<tr[\s>]/).slice(1)) {
    const cells = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) =>
      m[1].replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, "").trim()
    );
    if (cells.length < 6) continue;
    const sym = cells[1].toUpperCase();
    if (!/^[A-Z]{1,6}$/.test(sym)) continue;
    const changePct = n(cells[3]);
    const price = n(cells[4]);
    if (price == null || changePct == null) continue;
    out.set(sym, {
      symbol: sym,
      name: cells[2] || sym,
      price,
      changePct,
      volume: session === "post" ? null : n(cells[5]),
      high: null,
      source: "StockAnalysis",
    });
  }
  return { rows: out, total: out.size };
}

/** TradingView first; StockAnalysis fills in if TradingView fails or returns nothing. */
export async function extendedGainers(session = "pre") {
  const notes = [];
  const merged = new Map();
  let tvOk = false;
  const label = session === "post" ? "after-hours" : "premarket";
  try {
    const tv = await tradingViewExtended(session);
    tvOk = true;
    for (const [k, v] of tv.rows) merged.set(k, v);
    notes.push("TradingView " + label + " gappers (" + tv.rows.size + ")");
  } catch (err) {
    notes.push("TradingView extended scanner unavailable (" + err.message + ")");
  }
  if (!tvOk || merged.size === 0) {
    try {
      const sa = await stockAnalysisExtended(session);
      let added = 0;
      for (const [k, v] of sa.rows) {
        if (v.price < 1 || v.price > 25 || v.changePct < 4) continue;
        if (!merged.has(k)) {
          merged.set(k, v);
          added += 1;
        }
      }
      notes.push("StockAnalysis " + label + " gainers (+" + added + ")");
    } catch (err) {
      notes.push("StockAnalysis extended gainers unavailable (" + err.message + ")");
    }
  }
  return { rows: merged, notes, tvOk };
}

// ---------------------------------------------------------------------------
// Full TradingView snapshot: lets the scanner run entirely from TradingView when
// Yahoo Finance quote / screener endpoints reject the host (e.g. HTTP 401 on
// cloud IPs such as Render).
// ---------------------------------------------------------------------------

export const TV_FULL_COLUMNS = [
  "name", "description", "exchange", "type", "subtype",
  "close", "change", "volume", "open", "high", "low",
  "premarket_close", "premarket_change", "premarket_volume", "premarket_high", "premarket_low",
  "postmarket_close", "postmarket_change", "postmarket_volume", "postmarket_high", "postmarket_low",
  "float_shares_outstanding", "market_cap_basic",
  "average_volume_30d_calc", "average_volume_10d_calc", "relative_volume_10d_calc",
];

const TV_EXCH_TO_YAHOO = { NASDAQ: "NMS", NYSE: "NYQ", AMEX: "ASE", "NYSE ARCA": "PCX", CBOE: "BTS" };
const TV_EXCH_LABEL = { NASDAQ: "Nasdaq", NYSE: "NYSE", AMEX: "NYSE American" };

function tvRowToObject(row) {
  const d = row.d || [];
  const o = {};
  TV_FULL_COLUMNS.forEach((c, i) => (o[c] = d[i]));
  const sym = String(o.name || "").toUpperCase();
  if (!sym || /[^A-Z0-9.\-]/.test(sym)) return null;
  if (o.type && String(o.type) !== "stock") return null;
  if (o.subtype && !["common", "adr"].includes(String(o.subtype))) return null;
  const name = String(o.description || sym);
  const up = name.toUpperCase();
  if (/\bETF\b|\bETN\b/.test(up)) return null;
  const exch = String(o.exchange || "").toUpperCase();
  return {
    symbol: sym.replace(/\./g, "-"),
    tvSymbol: row.s,
    name,
    exchange: exch,
    yahooExchange: TV_EXCH_TO_YAHOO[exch] || "NMS",
    exchangeLabel: TV_EXCH_LABEL[exch] || exch || null,
    close: n(o.close),
    change: n(o.change),
    volume: n(o.volume),
    open: n(o.open),
    high: n(o.high),
    low: n(o.low),
    preClose: n(o.premarket_close),
    preChange: n(o.premarket_change),
    preVolume: n(o.premarket_volume),
    preHigh: n(o.premarket_high),
    preLow: n(o.premarket_low),
    postClose: n(o.postmarket_close),
    postChange: n(o.postmarket_change),
    postVolume: n(o.postmarket_volume),
    postHigh: n(o.postmarket_high),
    postLow: n(o.postmarket_low),
    floatShares: n(o.float_shares_outstanding),
    marketCap: n(o.market_cap_basic),
    avgVolume30: n(o.average_volume_30d_calc),
    avgVolume10: n(o.average_volume_10d_calc),
    relVol10: n(o.relative_volume_10d_calc),
    source: "TradingView",
  };
}

async function tvQuery(body) {
  const json = await postJson(TV_URL, {
    options: { lang: "en" },
    markets: ["america"],
    symbols: { query: { types: [] }, tickers: [] },
    columns: TV_FULL_COLUMNS,
    ...body,
  });
  const out = new Map();
  for (const row of json?.data || []) {
    const o = tvRowToObject(row);
    if (o && !out.has(o.symbol)) out.set(o.symbol, o);
  }
  return out;
}

const LISTED_TV = ["NYSE", "NASDAQ", "AMEX"];

/**
 * Discover movers from TradingView for a session.
 * sessionId: "PRE" | "REGULAR" | "POST" | other (treated as regular).
 * Returns Map(symbol -> full TV row).
 */
export async function tradingViewMovers(sessionId = "REGULAR") {
  const base = [
    { left: "type", operation: "equal", right: "stock" },
    { left: "exchange", operation: "in_range", right: LISTED_TV },
  ];
  const queries = [];
  if (sessionId === "PRE") {
    queries.push({
      filter: [...base, { left: "premarket_change", operation: "egreater", right: 3 }, { left: "premarket_close", operation: "in_range", right: [0.5, 30] }],
      sort: { sortBy: "premarket_change", sortOrder: "desc" },
      range: [0, 300],
    });
    queries.push({
      filter: [...base, { left: "premarket_volume", operation: "egreater", right: 100_000 }, { left: "premarket_close", operation: "in_range", right: [0.5, 30] }],
      sort: { sortBy: "premarket_volume", sortOrder: "desc" },
      range: [0, 150],
    });
  } else if (sessionId === "POST") {
    queries.push({
      filter: [...base, { left: "postmarket_change", operation: "egreater", right: 3 }, { left: "postmarket_close", operation: "in_range", right: [0.5, 30] }],
      sort: { sortBy: "postmarket_change", sortOrder: "desc" },
      range: [0, 300],
    });
  } else {
    queries.push({
      filter: [...base, { left: "change", operation: "egreater", right: 3 }, { left: "close", operation: "in_range", right: [0.5, 30] }],
      sort: { sortBy: "change", sortOrder: "desc" },
      range: [0, 300],
    });
    queries.push({
      filter: [...base, { left: "volume", operation: "egreater", right: 500_000 }, { left: "close", operation: "in_range", right: [0.5, 30] }, { left: "change", operation: "egreater", right: 0 }],
      sort: { sortBy: "volume", sortOrder: "desc" },
      range: [0, 150],
    });
  }
  const results = await Promise.allSettled(queries.map(tvQuery));
  const merged = new Map();
  let ok = 0;
  let lastErr = null;
  for (const r of results) {
    if (r.status === "fulfilled") {
      ok += 1;
      for (const [k, v] of r.value) if (!merged.has(k)) merged.set(k, v);
    } else lastErr = r.reason;
  }
  if (!ok) throw lastErr || new Error("TradingView scan failed");
  return merged;
}

/** Full TradingView rows for specific symbols (US listed only). */
export async function tradingViewSymbols(symbols) {
  const list = [...new Set((symbols || []).map((s) => String(s || "").toUpperCase()).filter(Boolean))];
  const out = new Map();
  for (let i = 0; i < list.length; i += 150) {
    const chunk = list.slice(i, i + 150);
    const variants = [...new Set(chunk.flatMap((s) => [s, s.replace(/-/g, ".")]))];
    const rows = await tvQuery({
      filter: [
        { left: "name", operation: "in_range", right: variants },
        { left: "exchange", operation: "in_range", right: LISTED_TV },
      ],
      range: [0, variants.length * 3 + 10],
    });
    for (const [k, v] of rows) out.set(k, v);
  }
  return out;
}

/**
 * Convert a full TradingView row into a Yahoo-v7-quote-shaped object so the
 * existing scanner logic (pickLiveQuote, filters, scoring) works unchanged.
 * sessionId decides what TradingView's "close" means:
 *  - PRE: close = previous regular close (premarket_change is measured from it)
 *  - REGULAR / POST / CLOSED: close = latest regular-session price.
 */
export function tvToYahooQuote(tv, sessionId) {
  if (!tv) return null;
  const pre = sessionId === "PRE";
  let prevClose = null;
  if (pre) prevClose = tv.close;
  else if (tv.close != null && tv.change != null && tv.change > -100) prevClose = tv.close / (1 + tv.change / 100);
  const q = {
    symbol: tv.symbol,
    quoteType: "EQUITY",
    exchange: tv.yahooExchange,
    fullExchangeName: tv.exchangeLabel,
    longName: tv.name,
    shortName: tv.name,
    regularMarketPrice: tv.close,
    regularMarketChangePercent: tv.change,
    regularMarketPreviousClose: prevClose,
    regularMarketVolume: tv.volume,
    regularMarketDayHigh: tv.high,
    regularMarketDayLow: tv.low,
    regularMarketOpen: tv.open,
    preMarketPrice: tv.preClose,
    preMarketChangePercent: tv.preChange,
    preMarketVolume: tv.preVolume,
    postMarketPrice: tv.postClose,
    postMarketChangePercent: tv.postChange,
    postMarketVolume: tv.postVolume,
    averageDailyVolume10Day: tv.avgVolume10,
    averageDailyVolume3Month: tv.avgVolume30,
    marketCap: tv.marketCap,
    marketState: sessionId,
    __tv: tv,
    __fromTradingView: true,
  };
  // Extended-hours high of day from TradingView, used by pickLiveQuote via __ext.
  if (pre && tv.preClose != null) {
    q.__ext = {
      symbol: tv.symbol,
      name: tv.name,
      price: tv.preClose,
      changePct: tv.preChange,
      volume: tv.preVolume,
      high: tv.preHigh,
      floatShares: tv.floatShares,
      source: "TradingView premarket",
    };
  } else if (sessionId === "POST" && tv.postClose != null) {
    q.__ext = {
      symbol: tv.symbol,
      name: tv.name,
      price: tv.postClose,
      changePct: tv.postChange,
      volume: tv.postVolume || tv.volume,
      high: tv.postHigh != null ? Math.max(tv.postHigh, tv.high || 0) : tv.high,
      floatShares: tv.floatShares,
      source: "TradingView after-hours",
    };
  }
  return q;
}
