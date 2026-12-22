# Day Trade Dash

Real-time, dark-mode US momentum scanner modeled on Ross Cameron’s Warrior Trading / Day Trade Dash workflow.

The backend polls Yahoo Finance continuously, scores Ross Cameron’s 5 Pillars, and streams updates to the browser over Server-Sent Events. No API keys are required.

## Run

```bash
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000).

## What it scans

- US-listed equities on Nasdaq, NYSE, and NYSE American
- Price $1–$25 and up at least 4% (UI defaults to $2–$20)
- Float, relative volume (pace-adjusted during the regular session), 5-minute bars, and news catalysts from Yahoo Finance

### Ross 5 Pillars

1. Price $2–$20
2. Up ≥ 10% on the day, or ≥ 4% in premarket
3. Relative volume ≥ 5×
4. Float under 20 million shares (ultra-low under 10 million)
5. Fresh news catalyst within 48 hours

### Panels

1. **HOD Momentum** — live tape when a $1–$20 stock up ≥ 5% is at or within 1.5% of the high of day with a volume or 5-minute surge
2. **Top Gappers / 5-Pillar** — leading gainers with pillar score, gap, relative volume, float, and news
3. **Running Up** — strongest 5-minute movers
4. **Halts / Extreme / Watchlist** — +25% movers, volume spikes, possible halt flags, and a localStorage watchlist

## Optional future data sources

The scanner works out of the box on Yahoo Finance. If you later add `ALPACA_API_KEY` + `ALPACA_SECRET_KEY` or `POLYGON_API_KEY`, Settings will show that the keys are present. They are unused until a later adapter is wired.

## Controls

- **Scan Now** forces an immediate refresh
- Poll interval: 5s / 10s / 15s / 30s
- Mute / Unmute uses Web Audio chimes for HOD and 5-Pillar alerts
- Click any ticker for quote stats, an intraday chart, and news
