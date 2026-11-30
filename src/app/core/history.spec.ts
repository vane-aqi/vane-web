import { describe, expect, it } from 'vitest';
import { compare, formatHour, headline } from './history-copy';
import { DAY_MS, HOUR_MS, SAMPLE_INTERVAL_MS, sampleValue } from './history-generator';
import { bucketize, localHour, openZones, rangeWindow, rollingAverage, summarize, toneOf } from './history-math';
import { HISTORY_METRICS, formatValue, historyMetric, historyMetricFor } from './history-metrics';
import { GAS_DEFINITIONS, METRIC_DEFINITIONS, thresholdsFor } from './metric-definitions';
import { HistorySummary } from './models';
import { SampleHistorySource } from './sample-history-source';

// Monday 30 Nov 2026, noon UTC.
const NOW = Date.UTC(2026, 10, 30, 12);

function source(now = NOW) {
  const s = new SampleHistorySource();
  s.now = () => now;
  return s;
}

/** Average of a room's metric at one local hour over the last `days` days. */
function atHour(room: string, metric: 'co2' | 'pm25', hour: number, days = 14, weekdaysOnly = false, tz = 0) {
  const values: number[] = [];
  for (let d = 1; d <= days; d++) {
    // `hour` o'clock local time is `hour - tz/60` in UTC.
    const t = Date.UTC(2026, 10, 30 - d, hour) - tz * 60_000;
    const weekday = new Date(Date.UTC(2026, 10, 30 - d)).getUTCDay();
    if (weekdaysOnly && (weekday === 0 || weekday === 6)) continue;
    values.push(sampleValue(room, metric, t, tz)!);
  }
  return values.reduce((a, b) => a + b, 0) / values.length;
}

describe('thresholds.json', () => {
  it('matches the scales the app shows', () => {
    for (const def of METRIC_DEFINITIONS.filter((d) => d.id !== 'gases')) {
      const t = thresholdsFor(def.id as 'co2');
      expect(def.scale.min).toBe(t.min);
      expect(def.scale.max).toBe(t.max);
      expect(def.scale.zones.map((z) => [z.from, z.to, z.tone])).toEqual(t.zones.map((z) => [z.from, z.to, z.tone]));
    }
    for (const def of GAS_DEFINITIONS) {
      expect(def.scale.zones.map((z) => [z.from, z.to])).toEqual(thresholdsFor(def.id).zones.map((z) => [z.from, z.to]));
    }
  });
});

describe('history generator', () => {
  it('is reproducible', () => {
    expect(sampleValue('bedroom', 'co2', NOW, 0)).toBe(sampleValue('bedroom', 'co2', NOW, 0));
    expect(sampleValue('attic', 'co2', NOW, 0)).toBeUndefined();
  });

  it('builds in the household patterns', () => {
    // Bedroom CO₂ builds overnight with the door shut.
    expect(atHour('bedroom', 'co2', 4)).toBeGreaterThan(atHour('bedroom', 'co2', 15) + 300);
    // Kitchen particles spike at dinner.
    expect(atHour('kitchen', 'pm25', 19)).toBeGreaterThan(atHour('kitchen', 'pm25', 15) * 3);
    // The office fills up on weekdays.
    expect(atHour('office', 'co2', 15, 14, true)).toBeGreaterThan(atHour('office', 'co2', 3) + 300);
  });

  it('follows local time', () => {
    // A household 5 hours behind UTC still sleeps at night by its own clock.
    expect(atHour('bedroom', 'co2', 4, 14, false, -300)).toBeGreaterThan(atHour('bedroom', 'co2', 15, 14, false, -300) + 300);
  });
});

describe('history math', () => {
  it('averages over a rolling window of 6', () => {
    expect(rollingAverage([6, 0, 0, 0, 0, 0, 0])).toEqual([6, 3, 2, 1.5, 1.2, 1, 0]);
  });

  it('puts out-of-scale values in the nearest zone', () => {
    const zones = openZones('co2');
    expect(toneOf(-5, zones)).toBe('good');
    expect(toneOf(999, zones)).toBe('good');
    expect(toneOf(1000, zones)).toBe('watch');
    expect(toneOf(9000, zones)).toBe('alert');
  });

  it('aligns buckets to the local clock', () => {
    const tz = 330; // UTC+5:30
    const window = rangeWindow('30d', NOW, tz);
    expect((window.until - window.since) / window.bucketMs).toBe(180);
    const points = [{ t: window.since + 1000, v: 1 }];
    const [bucket] = bucketize(points, window, tz);
    expect(localHour(bucket.t, tz) % 4).toBe(0);
    expect(new Date(bucket.t + tz * 60_000).getUTCMinutes()).toBe(0);
  });

  it('weighs unhealthy readings double when finding the worst hour', () => {
    const day = Date.UTC(2026, 10, 29);
    const points = [
      // 7am: out of range every time, but only "moderate".
      ...[0, 1, 2, 3].map((i) => ({ t: day + 7 * HOUR_MS + i * SAMPLE_INTERVAL_MS, v: 20 })),
      // 6pm: healthy a quarter of the time, but unhealthy the rest.
      ...[0, 1, 2].map((i) => ({ t: day + 18 * HOUR_MS + i * SAMPLE_INTERVAL_MS, v: 50 })),
      { t: day + 18 * HOUR_MS + 3 * SAMPLE_INTERVAL_MS, v: 4 },
    ];
    const s = summarize(points, { metric: 'pm25', room: 'kitchen', range: '24h', since: day, until: day + DAY_MS, tz: 0 });
    expect(s.zones.good + s.zones.watch + s.zones.alert).toBeCloseTo(1);
    expect(s.worstHour).toBe(18);
    expect(s.peakHour).toBe(18);
  });
});

describe('SampleHistorySource', () => {
  it('returns one bucket per 5 minutes, hour and 4 hours', async () => {
    const s = source();
    for (const [range, count] of [
      ['24h', 288],
      ['7d', 168],
      ['30d', 180],
    ] as const) {
      const series = await s.series({ metric: 'co2', rooms: ['bedroom'], range, tz: 0 });
      expect(series.simulated).toBe(true);
      expect(series.rooms[0].buckets.length, range).toBe(count);
      for (const b of series.rooms[0].buckets) expect(b.min <= b.avg && b.avg <= b.max).toBe(true);
    }
  });

  it('has no recent history for a room whose monitor went quiet', async () => {
    const s = source();
    const series = await s.series({ metric: 'co2', rooms: ['office'], range: '24h', tz: 0 });
    expect(series.rooms[0].buckets).toEqual([]);
    const rooms = await s.rooms();
    const office = rooms.find((r) => r.id === 'office')!;
    expect(office.formerNames).toEqual([{ name: 'Study', renamedAt: NOW - 12 * DAY_MS }]);
    expect(NOW - office.lastReadingAt!).toBeGreaterThanOrEqual(2 * DAY_MS);
  });

  it('gives a 7 × 24 daily pattern', async () => {
    const p = await source().dailyPattern({ metric: 'co2', room: 'bedroom', days: 30, tz: 0 });
    expect(p.cells.length).toBe(168);
  });

  it('summarises a week against the week before', async () => {
    const s = await source().summary({ metric: 'co2', room: 'bedroom', range: '7d', tz: 0 });
    // Both ends of the week fall on the 5-minute grid.
    expect(s.readings).toBe(7 * 288 + 1);
    expect(s.previous).not.toBeNull();
    expect(s.worstHour).not.toBeNull();
    // 30 days back there's nothing earlier to compare with.
    expect((await source().summary({ metric: 'co2', room: 'bedroom', range: '30d', tz: 0 })).previous).toBeNull();
  });
});

describe('history copy', () => {
  const co2 = historyMetric('co2');
  const base: HistorySummary = {
    metric: 'co2',
    room: 'bedroom',
    range: '7d',
    readings: 2016,
    avg: 715,
    zones: { good: 0.81, watch: 0.17, alert: 0.02 },
    peakHour: 6,
    worstHour: 3,
    worstHourAvg: 1180,
    previous: { avg: 696, good: 0.84 },
    simulated: true,
  };

  it('writes the headline in plain words', () => {
    const h = headline(base, co2, { name: 'Bedroom', lastReadingAt: NOW }, NOW);
    expect(h.text).toBe("Your bedroom's CO₂ was healthy 81% of the week. It gets stuffiest around 3am.");
    expect(h.advice).toContain('Open a window');
  });

  it('handles plurals, low values, and names it should not lowercase', () => {
    const pm = headline({ ...base, metric: 'pm25', zones: { good: 0.82, watch: 0.15, alert: 0.03 }, worstHour: 18, worstHourAvg: 30 }, historyMetric('pm25'), { name: 'Kitchen', lastReadingAt: NOW }, NOW);
    expect(pm.text).toBe("Your kitchen's fine particles were healthy 82% of the week. They spike around 6pm.");
    const cool = headline({ ...base, metric: 'temperature', worstHourAvg: 18.5, worstHour: 5 }, historyMetric('temperature'), { name: "Jessie's room", lastReadingAt: NOW }, NOW);
    expect(cool.text).toBe("In Jessie's room, temperature was comfortable 81% of the week. It is coolest around 5am.");
  });

  it('says when there is nothing to act on, or no history', () => {
    const fine = headline({ ...base, zones: { good: 1, watch: 0, alert: 0 }, worstHour: null, worstHourAvg: null }, co2, { name: 'Bedroom', lastReadingAt: NOW }, NOW);
    expect(fine.text).toBe("Your bedroom's CO₂ was healthy the whole time.");
    expect(fine.advice).toBe('Nothing to change. Keep doing what you are doing.');
    const none = headline({ ...base, range: '24h', readings: 0, avg: null }, co2, { name: 'Office', lastReadingAt: NOW - 2 * DAY_MS }, NOW);
    expect(none.text).toBe('No CO₂ readings from Office in the past day. Its monitor last reported 2 days ago.');
  });

  it('judges change by time spent healthy, not by direction', () => {
    expect(compare(base)).toEqual({ arrow: '↑', pct: '2.7%', word: 'worse', against: 'than last week' });
    expect(compare({ ...base, previous: null })).toBeNull();
    expect(compare({ ...base, previous: { avg: 715, good: 0.81 } })!.word).toBe('about the same');
  });

  it('formats hours and values for people', () => {
    expect([0, 3, 12, 18].map(formatHour)).toEqual(['midnight', '3am', 'noon', '6pm']);
    expect(formatValue(historyMetric('temperature'), 20, 'F')).toBe('68°F');
    expect(formatValue(historyMetric('temperature'), 20, 'C')).toBe('20.0°C');
    expect(historyMetricFor('gases')).toBe('co');
    expect(HISTORY_METRICS.map((m) => m.id)).toEqual(['co2', 'pm25', 'pm10', 'temperature', 'humidity', 'pressure', 'co']);
  });
});
