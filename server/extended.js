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
