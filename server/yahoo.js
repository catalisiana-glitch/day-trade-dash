const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

// Every Yahoo HTTP request (including reading the response body) must finish within this.
export const REQUEST_TIMEOUT_MS = 12_000;

const LISTED = ["NMS", "NGM", "NCM", "NYQ", "ASE", "PCX", "BTS"];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function num(x) {
  if (x == null || x === "") return null;
  if (typeof x === "object" && x.raw != null) x = x.raw;
  const f = Number(x);
  return Number.isFinite(f) ? f : null;
}

export class YahooClient {
  constructor() {
    this.cookies = new Map();
    this.crumb = null;
    this.sessionAt = 0;
    this.chain = Promise.resolve();
    this.lastAt = 0;
    this.minGapMs = 70;
    this.backoffUntil = 0;
    this.failCount = 0;
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  absorb(res) {
    const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const raw of list) {
      const pair = raw.split(";")[0];
      const eq = pair.indexOf("=");
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }

  async rawFetch(url, opts = {}, hops = 0) {
    const headers = {
      "User-Agent": UA,
      Accept: "application/json,text/plain,*/*",
      "Accept-Language": "en-US,en;q=0.9",
      ...(opts.headers || {}),
    };
    const cookie = this.cookieHeader();
    if (cookie) headers.Cookie = cookie;
    let res;
    // Hard per-request deadline covering connect, headers AND body read, so a hung
    // Yahoo connection (dead egress socket, silent 429) can never stall the scan queue.
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : REQUEST_TIMEOUT_MS;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
    const { timeoutMs: _ignore, signal: callerSignal, ...rest } = opts;
    const signal = callerSignal ? AbortSignal.any([callerSignal, ctrl.signal]) : ctrl.signal;
    try {
      res = await fetch(url, { ...rest, headers, redirect: "manual", signal });
      // Buffer the body now, while the deadline is still armed.
      const buf = await res.arrayBuffer();
      this.absorb(res);
      res = new Response(buf.byteLength ? buf : null, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    } catch (err) {
      const cause = ctrl.signal.aborted
        ? `timed out after ${timeoutMs}ms`
        : err?.cause?.code || err?.cause?.message || err.message;
      this.noteFailure(0);
      throw new Error(`Yahoo fetch failed for ${url}: ${cause}`);
    } finally {
      clearTimeout(timer);
    }
    if ([301, 302, 303, 307, 308].includes(res.status) && hops < 6) {
      const loc = res.headers.get("location");
      if (!loc) return res;
      const next = new URL(loc, url).toString();
      return this.rawFetch(next, { method: "GET" }, hops + 1);
    }
    return res;
  }

  enqueue(fn) {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async polite() {
    const now = Date.now();
    if (now < this.backoffUntil) await sleep(this.backoffUntil - now);
    const wait = this.minGapMs - (Date.now() - this.lastAt);
    if (wait > 0) await sleep(wait);
    this.lastAt = Date.now();
  }

  noteFailure(status, retryAfter = null) {
    this.failCount += 1;
    let wait = Math.min(30_000, 1000 * 2 ** Math.min(this.failCount, 4));
    if (status === 429) {
      // Rate limited: back off at least 5s, grow exponentially (cap 2 min), honour Retry-After.
      wait = Math.min(120_000, 5000 * 2 ** Math.min(this.failCount - 1, 5));
      const ra = Number(retryAfter);
      if (Number.isFinite(ra) && ra > 0) wait = Math.max(wait, Math.min(120_000, ra * 1000));
    }
    if (status === 429 || status >= 500) this.backoffUntil = Math.max(this.backoffUntil, Date.now() + wait);
    else this.backoffUntil = Date.now() + Math.min(wait, 4000);
  }

  noteSuccess() {
    this.failCount = 0;
  }

  async ensureSession(force = false) {
    if (!force && this.crumb && Date.now() - this.sessionAt < 25 * 60_000) return;
    // finance.yahoo.com returns oversized CSP headers that overflow Node fetch.
    // fc.yahoo.com still issues the A3 cookie Yahoo needs for crumb auth.
    await this.rawFetch("https://fc.yahoo.com");
    const crumbRes = await this.rawFetch("https://query1.finance.yahoo.com/v1/test/getcrumb");
    const crumb = (await crumbRes.text()).trim();
    if (!crumb || crumb.includes("<") || crumb.length > 80) {
      throw new Error("Yahoo Finance crumb unavailable");
    }
    this.crumb = crumb;
    this.sessionAt = Date.now();
  }

  async getJson(url, { auth = false, method = "GET", body = null, retry = true } = {}) {
    return this.enqueue(async () => {
      await this.polite();
      if (auth) await this.ensureSession();
      const full = auth ? `${url}${url.includes("?") ? "&" : "?"}crumb=${encodeURIComponent(this.crumb)}` : url;
      const opts = { method, headers: {} };
      if (body != null) {
        opts.headers["Content-Type"] = "application/json";
        opts.body = typeof body === "string" ? body : JSON.stringify(body);
      }
      let res = await this.rawFetch(full, opts);
      if (auth && (res.status === 401 || res.status === 403) && retry) {
        this.crumb = null;
        await this.ensureSession(true);
        const retryUrl = `${url}${url.includes("?") ? "&" : "?"}crumb=${encodeURIComponent(this.crumb)}`;
        res = await this.rawFetch(retryUrl, opts);
      }
      if (res.status === 429 || res.status >= 500) {
        this.noteFailure(res.status, res.headers.get("retry-after"));
        const text = await res.text();
        throw new Error(`Yahoo HTTP ${res.status}: ${text.slice(0, 180)}`)
      }
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        this.noteFailure(res.status);
        throw new Error(`Yahoo non-JSON (${res.status}): ${text.slice(0, 180)}`);
      }
      if (!res.ok) {
        this.noteFailure(res.status);
        const err = json?.finance?.error || json?.quoteResponse?.error || json?.chart?.error || json?.quoteSummary?.error;
        throw new Error(`Yahoo HTTP ${res.status}: ${err?.description || text.slice(0, 180)}`);
      }
      this.noteSuccess();
      return json;
    });
  }

  async predefined(scrId, count = 100) {
    const url = `https://query1.finance.yahoo.com/v1/finance/screener/predefined/saved?scrIds=${encodeURIComponent(scrId)}&count=${count}&start=0`;
    const json = await this.getJson(url);
    return json?.finance?.result?.[0]?.quotes || [];
  }

  async customGainers({ priceMin = 1, priceMax = 25, minChange = 4, minVolume = 50_000 } = {}) {
    const query = {
      operator: "and",
      operands: [
        { operator: "btwn", operands: ["intradayprice", priceMin, priceMax] },
        { operator: "gte", operands: ["percentchange", minChange] },
        { operator: "eq", operands: ["region", "us"] },
        { operator: "match_any", operands: ["exchange", ...LISTED] },
        { operator: "gt", operands: ["dayvolume", Math.max(0, minVolume - 1)] },
      ],
    };
    const out = [];
    let offset = 0;
    let total = Infinity;
    while (offset < total && offset < 500) {
      const json = await this.getJson("https://query1.finance.yahoo.com/v1/finance/screener", {
        auth: true,
        method: "POST",
        body: {
          size: 250,
          offset,
          sortField: "percentchange",
          sortType: "DESC",
          quoteType: "EQUITY",
          query,
          userId: "",
          userIdType: "guid",
        },
      });
      const result = json?.finance?.result?.[0] || {};
      const quotes = result.quotes || [];
      total = result.total || quotes.length;
      out.push(...quotes);
      offset += 250;
      if (quotes.length < 250) break;
    }
    return out;
  }

  async quotes(symbols) {
    const out = [];
    for (let i = 0; i < symbols.length; i += 40) {
      const chunk = symbols.slice(i, i + 40);
      const url = `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(chunk.join(","))}`;
      const json = await this.getJson(url, { auth: true });
      out.push(...(json?.quoteResponse?.result || []));
    }
    return out;
  }

  async spark(symbols, interval = "5m") {
    const out = [];
    for (let i = 0; i < symbols.length; i += 20) {
      const chunk = symbols.slice(i, i + 20);
      const url = `https://query1.finance.yahoo.com/v7/finance/spark?symbols=${encodeURIComponent(chunk.join(","))}&range=1d&interval=${interval}&includePrePost=true`;
      const json = await this.getJson(url);
      for (const row of json?.spark?.result || []) {
        const resp = row?.response?.[0];
        if (!resp) continue;
        const ts = resp.timestamp || [];
        const closes = resp.indicators?.quote?.[0]?.close || [];
        out.push({
          symbol: row.symbol,
          timestamps: ts,
          closes,
          meta: resp.meta || {},
        });
      }
    }
    return out;
  }

  async chart(symbol, interval = "1m", range = "1d") {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}&includePrePost=true`;
    const json = await this.getJson(url);
    const result = json?.chart?.result?.[0];
    if (!result) return null;
    const q = result.indicators?.quote?.[0] || {};
    const ts = result.timestamp || [];
    const bars = [];
    for (let i = 0; i < ts.length; i++) {
      const o = num(q.open?.[i]);
      const h = num(q.high?.[i]);
      const l = num(q.low?.[i]);
      const c = num(q.close?.[i]);
      const v = num(q.volume?.[i]);
      if (c == null) continue;
      bars.push({ t: ts[i], o, h, l, c, v });
    }
    return { meta: result.meta || {}, bars };
  }

  async fundamentals(symbol) {
    const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=defaultKeyStatistics,price,summaryDetail`;
    const json = await this.getJson(url, { auth: true });
    const result = json?.quoteSummary?.result?.[0] || {};
    const ks = result.defaultKeyStatistics || {};
    const price = result.price || {};
    const sd = result.summaryDetail || {};
    return {
      floatShares: num(ks.floatShares),
      sharesOutstanding: num(ks.sharesOutstanding) || num(price.sharesOutstanding),
      marketCap: num(price.marketCap) || num(sd.marketCap),
      avgVolume: num(sd.averageVolume) || num(price.averageDailyVolume3Month),
      avgVolume10Day: num(price.averageDailyVolume10Day) || num(sd.averageDailyVolume10Day),
      shortName: price.shortName || price.longName || null,
      longName: price.longName || price.shortName || null,
    };
  }

  async news(symbol) {
    const url = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(symbol)}&newsCount=10&quotesCount=1&listsCount=0`;
    const json = await this.getJson(url);
    return json?.news || [];
  }
}

export { LISTED, num };
