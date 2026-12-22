const ET = "America/New_York";
const UK = "Europe/London";

const WEEKDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function partsIn(date, timeZone) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  });
  const bag = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== "literal") bag[p.type] = p.value;
  }
  return bag;
}

export function zonedNow(timeZone, date = new Date()) {
  const p = partsIn(date, timeZone);
  return {
    weekday: p.weekday,
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour),
    minute: Number(p.minute),
    second: Number(p.second),
    tz: p.timeZoneName,
    minutes: Number(p.hour) * 60 + Number(p.minute),
    label: `${p.weekday} ${p.day} ${monthName(p.month)} ${p.year}, ${p.hour}:${p.minute}:${p.second} ${p.timeZoneName}`,
    clock: `${p.hour}:${p.minute}:${p.second} ${p.timeZoneName}`,
  };
}

function monthName(mm) {
  return ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(mm) - 1];
}

export function marketSession(date = new Date()) {
  const et = zonedNow(ET, date);
  const uk = zonedNow(UK, date);
  const dow = WEEKDAY[et.weekday] ?? 0;
  const mins = et.minutes;
  let id = "CLOSED";
  let label = "Closed";
  if (dow >= 1 && dow <= 5) {
    if (mins >= 4 * 60 && mins < 9 * 60 + 30) {
      id = "PRE";
      label = "Premarket";
    } else if (mins >= 9 * 60 + 30 && mins < 16 * 60) {
      id = "REGULAR";
      label = "Market Open";
    } else if (mins >= 16 * 60 && mins < 20 * 60) {
      id = "POST";
      label = "After-Hours";
    }
  }
  const openMin = 9 * 60 + 30;
  const closeMin = 16 * 60;
  let elapsed = 0;
  if (id === "REGULAR") elapsed = Math.min(Math.max(mins - openMin, 0), 390);
  else if (id === "POST" || (id === "CLOSED" && mins >= closeMin && dow >= 1 && dow <= 5)) elapsed = 390;
  const midSession = id === "REGULAR" && elapsed > 0 && elapsed < 390;
  const fraction = elapsed > 0 ? elapsed / 390 : 1;
  return {
    id,
    label,
    et,
    uk,
    elapsedMin: elapsed,
    fraction,
    midSession,
    active: id === "PRE" || id === "REGULAR" || id === "POST",
    relVolBasis: midSession
      ? "pace-adjusted (volume / (avg volume × share of session elapsed))"
      : "raw (volume / avg volume)",
  };
}

export function formatTs(unixSec, timeZone = UK) {
  if (!unixSec) return null;
  const d = new Date(unixSec * 1000);
  const p = partsIn(d, timeZone);
  return `${p.hour}:${p.minute}:${p.second} ${p.timeZoneName}`;
}

export { ET, UK };
