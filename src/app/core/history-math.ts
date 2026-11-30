import { DAY_MS, HOUR_MS } from './history-generator';
import { thresholdsFor } from './metric-definitions';
import { HistoryBucket, HistoryMetric, HistoryRange, HistorySummary, PatternCell, Tone } from './models';

/**
 * Pure history math, matching the bridge's SQL (bridge/history.js) rule for rule,
 * so the sample source in the browser returns what a seeded bridge would.
 */

const MINUTE_MS = 60_000;

/** How far back each range looks, how wide its buckets are, and the unit periods are compared in. */
export const RANGE_SPECS: Record<HistoryRange, { span: number; bucket: number; unit: number }> = {
  '24h': { span: DAY_MS, bucket: 5 * MINUTE_MS, unit: HOUR_MS },
  '7d': { span: 7 * DAY_MS, bucket: HOUR_MS, unit: DAY_MS },
  '30d': { span: 30 * DAY_MS, bucket: 4 * HOUR_MS, unit: DAY_MS },
};

/** How many buckets each range has: 288, 168 and 180. */
export const bucketCount = (range: HistoryRange) => Math.round(RANGE_SPECS[range].span / RANGE_SPECS[range].bucket);

/** The browser's offset from UTC in minutes, east positive (what the API's `tz` expects). */
export const browserTz = () => -new Date().getTimezoneOffset();

export interface Point {
  t: number;
  v: number;
}

export interface Window {
  /** First bucket start (inclusive). */
  since: number;
  /** End of the current bucket (exclusive). */
  until: number;
  bucketMs: number;
}

/** The window for a range ending at `at`: whole buckets on the local grid, the last one in progress. */
export function rangeWindow(range: HistoryRange, at: number, tz: number): Window {
  const { bucket } = RANGE_SPECS[range];
  const tzMs = tz * MINUTE_MS;
  const until = Math.floor((at + tzMs) / bucket) * bucket - tzMs + bucket;
  return { since: until - bucketCount(range) * bucket, until, bucketMs: bucket };
}

/** Group points into buckets on the local grid, each with avg/min/max and a rolling average of 6. */
export function bucketize(points: Point[], window: Window, tz: number): HistoryBucket[] {
  const tzMs = tz * MINUTE_MS;
  const { bucketMs } = window;
  const groups = new Map<number, number[]>();
  for (const p of points) {
    if (p.t < window.since || p.t >= window.until) continue;
    const t = Math.floor((p.t + tzMs) / bucketMs) * bucketMs - tzMs;
    let values = groups.get(t);
    if (!values) groups.set(t, (values = []));
    values.push(p.v);
  }
  const buckets = [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, values]) => ({
      t,
      avg: mean(values),
      min: Math.min(...values),
      max: Math.max(...values),
      rolling: 0,
      n: values.length,
    }));
  const rolling = rollingAverage(buckets.map((b) => b.avg));
  buckets.forEach((b, i) => (b.rolling = rolling[i]));
  return buckets;
}

/** Each value averaged with up to `size - 1` values before it (SQL: ROWS BETWEEN 5 PRECEDING AND CURRENT ROW). */
export function rollingAverage(values: number[], size = 6): number[] {
  return values.map((_, i) => mean(values.slice(Math.max(0, i - size + 1), i + 1)));
}

export interface ZoneBound {
  lo: number;
  hi: number;
  tone: Tone;
}

/** A metric's zones from thresholds.json with the outer ends open, so out-of-scale values still land in one. */
export function openZones(metric: HistoryMetric): ZoneBound[] {
  const zones = thresholdsFor(metric).zones;
  return zones.map((z, i) => ({
    lo: i === 0 ? -Infinity : z.from,
    hi: i === zones.length - 1 ? Infinity : z.to,
    tone: z.tone as Tone,
  }));
}

export function toneOf(value: number, zones: ZoneBound[]): Tone {
  return (zones.find((z) => value >= z.lo && value < z.hi) ?? zones[zones.length - 1]).tone;
}

const BADNESS: Record<Tone, number> = { good: 0, watch: 1, alert: 2 };

export function localHour(t: number, tz: number): number {
  return new Date(t + tz * MINUTE_MS).getUTCHours();
}

export function localWeekday(t: number, tz: number): number {
  return new Date(t + tz * MINUTE_MS).getUTCDay();
}

/** Average by weekday × hour of day, in local time. */
export function dailyPatternOf(points: Point[], tz: number): PatternCell[] {
  const cells = new Map<number, number[]>();
  for (const p of points) {
    const key = localWeekday(p.t, tz) * 24 + localHour(p.t, tz);
    let values = cells.get(key);
    if (!values) cells.set(key, (values = []));
    values.push(p.v);
  }
  return [...cells.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([key, values]) => ({ weekday: Math.floor(key / 24), hour: key % 24, avg: mean(values), n: values.length }));
}

/**
 * Summary of a period: zone shares, average, peak and worst hour, and the period
 * before for comparison (from daily averages, hourly for 24h).
 * `points` should cover the previous period too: from `since - span` to `until`.
 */
export function summarize(
  points: Point[],
  opts: { metric: HistoryMetric; room: string; range: HistoryRange; since: number; until: number; tz: number },
): Omit<HistorySummary, 'simulated'> {
  const { metric, room, range, since, until, tz } = opts;
  const { unit } = RANGE_SPECS[range];
  const zones = openZones(metric);
  const zoned = points.filter((p) => p.t < until).map((p) => ({ ...p, tone: toneOf(p.v, zones) }));
  const current = zoned.filter((p) => p.t >= since);

  const share: Record<Tone, number> = { good: 0, watch: 0, alert: 0 };
  for (const p of current) share[p.tone]++;
  for (const tone of Object.keys(share) as Tone[]) share[tone] = current.length ? share[tone] / current.length : 0;

  // Per local hour, in hour order, like SQL's GROUP BY hour.
  const byHour = new Map<number, { sum: number; bad: number; n: number }>();
  for (const p of current) {
    const h = localHour(p.t, tz);
    const acc = byHour.get(h) ?? { sum: 0, bad: 0, n: 0 };
    acc.sum += p.v;
    acc.bad += BADNESS[p.tone];
    acc.n++;
    byHour.set(h, acc);
  }
  let peak: { hour: number; avg: number } | null = null;
  let worst: { hour: number; avg: number; badness: number } | null = null;
  for (const [hour, acc] of [...byHour.entries()].sort((a, b) => a[0] - b[0])) {
    const avg = acc.sum / acc.n;
    const badness = acc.bad / acc.n;
    if (!peak || avg > peak.avg) peak = { hour, avg };
    if (badness > 0 && (!worst || badness > worst.badness)) worst = { hour, avg, badness };
  }

  // Daily (or hourly) averages, grouped into this period and the one before.
  const units = new Map<number, { starts: number; sum: number; good: number; n: number }>();
  for (const p of zoned) {
    const key = Math.floor((p.t + tz * MINUTE_MS) / unit);
    const acc = units.get(key) ?? { starts: p.t, sum: 0, good: 0, n: 0 };
    acc.starts = Math.min(acc.starts, p.t);
    acc.sum += p.v;
    acc.good += p.tone === 'good' ? 1 : 0;
    acc.n++;
    units.set(key, acc);
  }
  const periods: Record<'now' | 'before', { avg: number[]; good: number[] }> = {
    now: { avg: [], good: [] },
    before: { avg: [], good: [] },
  };
  for (const u of units.values()) {
    const p = periods[u.starts >= since ? 'now' : 'before'];
    p.avg.push(u.sum / u.n);
    p.good.push(u.good / u.n);
  }

  return {
    metric,
    room,
    range,
    readings: current.length,
    avg: current.length ? mean(current.map((p) => p.v)) : null,
    zones: share,
    peakHour: peak?.hour ?? null,
    worstHour: worst?.hour ?? null,
    worstHourAvg: worst?.avg ?? null,
    previous:
      periods.now.avg.length && periods.before.avg.length
        ? { avg: mean(periods.before.avg), good: mean(periods.before.good) }
        : null,
  };
}

function mean(values: number[]): number {
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}
