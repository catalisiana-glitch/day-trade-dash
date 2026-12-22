// Yahoo Finance live price streamer (wss://streamer.finance.yahoo.com), no API key.
// Messages are base64-encoded protobuf "PricingData".

const WS_URL = "wss://streamer.finance.yahoo.com";

function readVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  while (pos.i < buf.length) {
    const b = buf[pos.i++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7n;
    if (shift > 70n) break;
  }
  return result;
}

function zigzag(u) {
  return (u >> 1n) ^ -(u & 1n);
}

function toNum(v) {
  if (typeof v === "bigint") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Decode a PricingData protobuf message into a plain object. */
export function decodePricing(buf) {
  const raw = {};
  const pos = { i: 0 };
  while (pos.i < buf.length) {
    const key = Number(readVarint(buf, pos));
    const field = key >>> 3;
    const wire = key & 7;
    if (wire === 0) {
      raw[field] = readVarint(buf, pos);
    } else if (wire === 5) {
      if (pos.i + 4 > buf.length) break;
      raw[field] = buf.readFloatLE(pos.i);
      pos.i += 4;
    } else if (wire === 1) {
      if (pos.i + 8 > buf.length) break;
      raw[field] = buf.readDoubleLE(pos.i);
      pos.i += 8;
    } else if (wire === 2) {
      const len = Number(readVarint(buf, pos));
      const slice = buf.subarray(pos.i, pos.i + len);
      pos.i += len;
      raw[field] = field === 1 ? slice.toString("utf8") : slice;
    } else {
      break;
    }
  }
  if (typeof raw[1] !== "string") return null;
  const zz = (f) => (typeof raw[f] === "bigint" ? toNum(zigzag(raw[f])) : null);
  let time = zz(3);
  if (time != null && time < 1e11) time *= 1000; // seconds -> ms
  return {
    id: raw[1].toUpperCase(),
    price: typeof raw[2] === "number" ? raw[2] : null,
    time,
    marketHours: typeof raw[7] === "bigint" ? Number(raw[7]) : null, // 0 PRE, 1 REGULAR, 2 POST, 3 EXTENDED
    changePercent: typeof raw[8] === "number" ? raw[8] : null,
    dayVolume: zz(9),
    dayHigh: typeof raw[10] === "number" ? raw[10] : null,
    dayLow: typeof raw[11] === "number" ? raw[11] : null,
    change: typeof raw[12] === "number" ? raw[12] : null,
  };
}

export class YahooStreamer {
  constructor({ onTick, onState } = {}) {
    this.onTick = onTick || (() => {});
    this.onState = onState || (() => {});
    this.ws = null;
    this.wanted = new Set();
    this.subscribed = new Set();
    this.connected = false;
    this.backoffMs = 1000;
    this.reconnectTimer = null;
    this.closed = false;
    this.ticksTotal = 0;
    this.tickTimes = [];
    this.lastTickAt = null;
    this.connectedAt = null;
    this.lastError = null;
    this.connects = 0;
    this.watchdog = null;
  }

  start() {
    this.closed = false;
    this.connect();
    this.watchdog = setInterval(() => this.checkAlive(), 15000);
  }

  stop() {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.watchdog) clearInterval(this.watchdog);
    try {
      this.ws?.close();
    } catch {}
  }

  status() {
    const now = Date.now();
    this.tickTimes = this.tickTimes.filter((t) => now - t < 10000);
    return {
      connected: this.connected,
      subscribed: this.subscribed.size,
      ticksTotal: this.ticksTotal,
      ticksLast10s: this.tickTimes.length,
      lastTickAgeMs: this.lastTickAt ? now - this.lastTickAt : null,
      connects: this.connects,
      lastError: this.lastError,
    };
  }

  setSymbols(symbols) {
    const next = new Set([...symbols].map((s) => String(s).toUpperCase()).filter(Boolean));
    this.wanted = next;
    if (!this.connected || !this.ws) return;
    const add = [...next].filter((s) => !this.subscribed.has(s));
    const remove = [...this.subscribed].filter((s) => !next.has(s));
    try {
      if (remove.length) this.ws.send(JSON.stringify({ unsubscribe: remove }));
      if (add.length) this.ws.send(JSON.stringify({ subscribe: add }));
    } catch (err) {
      this.lastError = err.message;
    }
    for (const s of remove) this.subscribed.delete(s);
    for (const s of add) this.subscribed.add(s);
  }

  connect() {
    if (this.closed) return;
    let ws;
    try {
      ws = new WebSocket(WS_URL);
    } catch (err) {
      this.lastError = err.message;
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.binaryType = "arraybuffer";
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
        let text;
        const d = ev.data;
        if (typeof d === "string") text = d;
        else if (d instanceof ArrayBuffer) text = Buffer.from(d).toString("utf8");
        else if (ArrayBuffer.isView(d)) text = Buffer.from(d.buffer, d.byteOffset, d.byteLength).toString("utf8");
        else if (d && typeof d.arrayBuffer === "function") text = Buffer.from(await d.arrayBuffer()).toString("utf8");
        else return;
        text = text.trim();
        if (!text) return;
        if (text.startsWith("{") || text.startsWith("[")) return; // control message
        const tick = decodePricing(Buffer.from(text, "base64"));
        if (!tick || tick.price == null || !(tick.price > 0)) return;
        this.ticksTotal += 1;
        this.lastTickAt = Date.now();
        this.tickTimes.push(this.lastTickAt);
        if (this.tickTimes.length > 5000) this.tickTimes.splice(0, this.tickTimes.length - 5000);
        this.onTick(tick);
      } catch (err) {
        this.lastError = "decode: " + err.message;
      }
    };
    ws.onerror = (ev) => {
      this.lastError = ev?.message || "websocket error";
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.subscribed = new Set();
      if (ev?.code && ev.code !== 1000) this.lastError = "closed " + ev.code;
      this.onState(this.status());
      this.scheduleReconnect();
    };
  }

  checkAlive() {
    // If the socket says open but nothing arrives for a long time while subscribed during
    // an active session, force a reconnect. Callers can mark the session active.
    if (!this.connected || !this.ws) return;
    if (!this.expectTicks) return;
    const ref = this.lastTickAt || this.connectedAt || 0;
    if (Date.now() - ref > 90000 && this.subscribed.size > 0) {
      this.lastError = "no ticks for 90s, reconnecting";
      try {
        this.ws.close();
      } catch {}
    }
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
