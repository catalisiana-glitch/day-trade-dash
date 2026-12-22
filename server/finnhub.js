// Finnhub live trade stream (wss://ws.finnhub.io), free tier: up to 50 symbols.
// The API key is read from process.env.FINNHUB_API_KEY only and is never logged or exposed.

export const FINNHUB_MAX_SYMBOLS = 50;
const WS_BASE = "wss://ws.finnhub.io";

export class FinnhubStreamer {
  constructor({ apiKey, onTick, onState } = {}) {
    this.apiKey = apiKey || "";
    this.onTick = onTick || (() => {});
    this.onState = onState || (() => {});
    this.ws = null;
    this.wanted = [];
    this.subscribed = new Set();
    this.connected = false;
    this.backoffMs = 1000;
    this.reconnectTimer = null;
    this.closed = false;
    this.tickCount = 0;
    this.tickTimes = [];
    this.lastTickAt = null;
    this.connectedAt = null;
    this.lastError = null;
    this.connects = 0;
  }

  get configured() {
    return Boolean(this.apiKey);
  }

  scrub(msg) {
    let s = String(msg ?? "");
    if (this.apiKey) s = s.split(this.apiKey).join("***");
    return s.replace(/token=[^&\s"']+/gi, "token=***").slice(0, 200);
  }

  start() {
    if (!this.configured) return;
    this.closed = false;
    this.connect();
  }

  stop() {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    try {
      this.ws?.close();
    } catch {}
  }

  status() {
    const now = Date.now();
    this.tickTimes = this.tickTimes.filter((t) => now - t < 10000);
    return {
      configured: this.configured,
      connected: this.connected,
      subscribedCount: this.subscribed.size,
      maxSymbols: FINNHUB_MAX_SYMBOLS,
      tickCount: this.tickCount,
      ticksLast10s: this.tickTimes.length,
      lastTickAt: this.lastTickAt ? new Date(this.lastTickAt).toISOString() : null,
      lastTickAgeMs: this.lastTickAt ? now - this.lastTickAt : null,
      connects: this.connects,
      lastError: this.lastError,
    };
  }

  send(obj) {
    if (!this.connected || !this.ws) return;
    try {
      this.ws.send(JSON.stringify(obj));
    } catch (err) {
      this.lastError = this.scrub(err?.message || err);
    }
  }

  /** Replace the subscription list (deduped, capped at 50, in priority order). */
  setSymbols(symbols) {
    const next = [];
    const seen = new Set();
    for (const raw of symbols || []) {
      const s = String(raw || "").toUpperCase().trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      next.push(s);
      if (next.length >= FINNHUB_MAX_SYMBOLS) break;
    }
    this.wanted = next;
    if (!this.connected || !this.ws) return;
    const want = new Set(next);
    const remove = [...this.subscribed].filter((s) => !want.has(s));
    for (const s of remove) {
      this.send({ type: "unsubscribe", symbol: s });
      this.subscribed.delete(s);
    }
    for (const s of next) {
      if (this.subscribed.has(s)) continue;
      if (this.subscribed.size >= FINNHUB_MAX_SYMBOLS) break;
      this.send({ type: "subscribe", symbol: s });
      this.subscribed.add(s);
    }
  }

  connect() {
    if (this.closed || !this.configured) return;
    let ws;
    try {
      ws = new WebSocket(WS_BASE + "?token=" + encodeURIComponent(this.apiKey));
    } catch (err) {
      this.lastError = this.scrub(err?.message || err);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.connected = true;
      this.connects += 1;
      this.connectedAt = Date.now();
      this.backoffMs = 1000;
      this.lastError = null;
      this.subscribed = new Set();
      this.setSymbols(this.wanted);
      this.onState(this.status());
    };
    ws.onmessage = async (ev) => {
      try {
        let text = ev.data;
        if (typeof text !== "string") {
          if (text instanceof ArrayBuffer) text = Buffer.from(text).toString("utf8");
          else if (ArrayBuffer.isView(text)) text = Buffer.from(text.buffer, text.byteOffset, text.byteLength).toString("utf8");
          else if (text && typeof text.arrayBuffer === "function") text = Buffer.from(await text.arrayBuffer()).toString("utf8");
          else return;
        }
        const msg = JSON.parse(text);
        if (!msg || msg.type === "ping") return;
        if (msg.type === "error") {
          this.lastError = this.scrub(msg.msg || "finnhub error");
          return;
        }
        if (msg.type !== "trade" || !Array.isArray(msg.data)) return;
        // Finnhub can repeat the same prints within one message; skip exact duplicates.
        const seenPrints = new Set();
        for (const tr of msg.data) {
          const printKey = tr ? tr.s + "|" + tr.t + "|" + tr.p + "|" + tr.v : "";
          if (seenPrints.has(printKey)) continue;
          seenPrints.add(printKey);
          const sym = typeof tr?.s === "string" ? tr.s.toUpperCase() : null;
          const price = Number(tr?.p);
          if (!sym || !(price > 0)) continue;
          const now = Date.now();
          this.tickCount += 1;
          this.lastTickAt = now;
          this.tickTimes.push(now);
          if (this.tickTimes.length > 5000) this.tickTimes.splice(0, this.tickTimes.length - 5000);
          const vol = Number(tr.v);
          this.onTick({
            id: sym,
            price,
            time: Number(tr.t) > 0 ? Number(tr.t) : now,
            marketHours: null,
            changePercent: null,
            dayVolume: null,
            tradeVolume: vol > 0 ? vol : null,
            dayHigh: null,
            dayLow: null,
            change: null,
            source: "finnhub",
          });
        }
      } catch (err) {
        this.lastError = "parse: " + this.scrub(err?.message || err);
      }
    };
    ws.onerror = (ev) => {
      this.lastError = this.scrub(ev?.message || ev?.error?.message || "websocket error");
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.subscribed = new Set();
      if (ev?.code && ev.code !== 1000) this.lastError = "closed " + ev.code + (ev.reason ? " " + this.scrub(ev.reason) : "");
      this.onState(this.status());
      this.scheduleReconnect();
    };
  }

  scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    const wait = this.backoffMs + Math.floor(Math.random() * 500);
    this.backoffMs = Math.min(this.backoffMs * 2, 30000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
  }
}
