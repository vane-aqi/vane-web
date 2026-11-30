import { Injectable, signal } from '@angular/core';
import {
  DAY_MS,
  SAMPLE_HISTORY_ROOMS,
  SAMPLE_INTERVAL_MS,
  sampleRoomReports,
  sampleTimes,
  sampleValue,
} from './history-generator';
import { Point, RANGE_SPECS, bucketize, dailyPatternOf, rangeWindow, summarize } from './history-math';
import { HistorySource } from './history-source';
import {
  DailyPattern,
  HistoryMetric,
  HistoryOrigin,
  HistoryRoom,
  HistorySeries,
  HistorySummary,
  PatternQuery,
  SeriesQuery,
  SummaryQuery,
} from './models';

/**
 * History generated in the browser for the sample rooms, with the same patterns
 * and numbers the bridge's seed script stores (both use history-generator.ts).
 * Used on the live site, which runs without the bridge.
 */
@Injectable()
export class SampleHistorySource extends HistorySource {
  readonly origin = signal<HistoryOrigin>('browser').asReadonly();
  readonly simulated = signal(true).asReadonly();

  /** The current time; replaceable in tests. */
  now: () => number = () => Date.now();

  rooms(): Promise<HistoryRoom[]> {
    const now = this.now();
    return Promise.resolve(
      SAMPLE_HISTORY_ROOMS.map((room) => ({
        id: room.id,
        name: room.name,
        formerNames: room.formerNames.map((f) => ({ name: f.name, renamedAt: now - f.renamedAgoMs })),
        lastReadingAt: Math.floor((now - room.quietForMs) / SAMPLE_INTERVAL_MS) * SAMPLE_INTERVAL_MS,
      })),
    );
  }

  series({ metric, rooms, range, tz }: SeriesQuery): Promise<HistorySeries> {
    const now = this.now();
    const window = rangeWindow(range, now, tz);
    return Promise.resolve({
      metric,
      range,
      bucketMs: window.bucketMs,
      from: window.since,
      to: window.until,
      rooms: rooms.map((room) => ({
        room,
        buckets: bucketize(this.points(room, metric, window.since, Math.min(window.until, now + 1), tz, now), window, tz),
      })),
      simulated: true,
    });
  }

  dailyPattern({ metric, room, days, tz }: PatternQuery): Promise<DailyPattern> {
    const now = this.now();
    const points = this.points(room, metric, now - days * DAY_MS, now + 1, tz, now);
    return Promise.resolve({ metric, room, days, cells: dailyPatternOf(points, tz), simulated: true });
  }

  summary({ metric, room, range, tz }: SummaryQuery): Promise<HistorySummary> {
    const now = this.now();
    const { span } = RANGE_SPECS[range];
    const since = now - span;
    // History only goes back 30 days, like the seeded database.
    const from = Math.max(since - span, now - 30 * DAY_MS);
    const points = this.points(room, metric, from, now + 1, tz, now);
    return Promise.resolve({ ...summarize(points, { metric, room, range, since, until: now + 1, tz }), simulated: true });
  }

  /** Readings for a room from `from` (inclusive) to `until` (exclusive). */
  private points(room: string, metric: HistoryMetric, from: number, until: number, tz: number, now: number): Point[] {
    const points: Point[] = [];
    for (const t of sampleTimes(Math.max(from, now - 30 * DAY_MS), until - 1)) {
      if (!sampleRoomReports(room, t, now)) continue;
      const v = sampleValue(room, metric, t, tz);
      if (v !== undefined) points.push({ t, v });
    }
    return points;
  }
}
