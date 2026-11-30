import { Signal } from '@angular/core';
import {
  DailyPattern,
  HistoryOrigin,
  HistoryRoom,
  HistorySeries,
  HistorySummary,
  PatternQuery,
  SeriesQuery,
  SummaryQuery,
} from './models';

/**
 * Where reading history comes from, mirroring SensorSource.
 *
 * `BridgeHistorySource` asks the bridge, which keeps history in SQLite
 * (bridge/history.js); `SampleHistorySource` generates the same shapes in the
 * browser, so the live site (which has no bridge) still has history to show.
 * `app.config.ts` picks which one the app uses.
 *
 * History belongs to rooms, not monitors, so renaming a room or replacing its
 * monitor keeps its history.
 */
export abstract class HistorySource {
  /** Where the history is coming from right now. */
  abstract readonly origin: Signal<HistoryOrigin>;
  /** True when the history is made up (generated, or seeded into the bridge), not recorded from real monitors. */
  abstract readonly simulated: Signal<boolean>;

  /** Every room with history, in the order they were added. */
  abstract rooms(): Promise<HistoryRoom[]>;
  /** Time buckets for up to four rooms. */
  abstract series(query: SeriesQuery): Promise<HistorySeries>;
  /** Average by weekday × hour of day, for one room. */
  abstract dailyPattern(query: PatternQuery): Promise<DailyPattern>;
  /** How one room did over a range: zone shares, worst hour, and the period before. */
  abstract summary(query: SummaryQuery): Promise<HistorySummary>;
}
