import { Injectable, signal } from '@angular/core';
import { HistorySource } from './history-source';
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
import type { SampleHistorySource } from './sample-history-source';

const API = '/api';

/**
 * History from the bridge's SQLite database (bridge/history.js).
 *
 * Like BridgeSensorSource, it falls back to sample data: when the bridge isn't
 * running (as on the live site) or has no rooms with history yet, it uses
 * SampleHistorySource, which generates the same history in the browser.
 * The check is repeated after a minute, so starting the bridge later just works.
 * The sample generator loads only when it's first needed, keeping it out of the
 * app's initial download.
 */
@Injectable()
export class BridgeHistorySource extends HistorySource {
  private sampleSource?: Promise<SampleHistorySource>;
  private sample(): Promise<SampleHistorySource> {
    this.sampleSource ??= import('./sample-history-source').then((m) => new m.SampleHistorySource());
    return this.sampleSource;
  }
  private readonly _origin = signal<HistoryOrigin>('browser');
  private readonly _simulated = signal(true);

  readonly origin = this._origin.asReadonly();
  readonly simulated = this._simulated.asReadonly();

  /** The bridge's rooms, or null when it has none (or isn't running). Checked at most once a minute. */
  private check: { at: number; rooms: Promise<HistoryRoom[] | null> } | null = null;

  private bridgeRooms(): Promise<HistoryRoom[] | null> {
    const now = Date.now();
    if (this.check && now - this.check.at < 60_000) return this.check.rooms;
    const rooms = request<{ simulated: boolean; rooms: HistoryRoom[] }>(`${API}/rooms`)
      .then((body) => {
        const ok = Array.isArray(body.rooms) && body.rooms.length > 0;
        this._origin.set(ok ? 'bridge' : 'browser');
        this._simulated.set(ok ? body.simulated : true);
        return ok ? body.rooms : null;
      })
      .catch(() => {
        this._origin.set('browser');
        this._simulated.set(true);
        return null;
      });
    this.check = { at: now, rooms };
    return rooms;
  }

  private async useBridge(): Promise<boolean> {
    return (await this.bridgeRooms()) !== null;
  }

  async rooms(): Promise<HistoryRoom[]> {
    return (await this.bridgeRooms()) ?? (await this.sample()).rooms();
  }

  /** Forget the cached room list, e.g. after a rename. */
  refresh(): void {
    this.check = null;
  }

  async series(q: SeriesQuery): Promise<HistorySeries> {
    if (!(await this.useBridge())) return (await this.sample()).series(q);
    return request(`${API}/history?${params({ metric: q.metric, rooms: q.rooms.join(','), range: q.range, tz: q.tz })}`);
  }

  async dailyPattern(q: PatternQuery): Promise<DailyPattern> {
    if (!(await this.useBridge())) return (await this.sample()).dailyPattern(q);
    return request(`${API}/history/daily-pattern?${params({ metric: q.metric, room: q.room, days: q.days, tz: q.tz })}`);
  }

  async summary(q: SummaryQuery): Promise<HistorySummary> {
    if (!(await this.useBridge())) return (await this.sample()).summary(q);
    return request(`${API}/history/summary?${params({ metric: q.metric, room: q.room, range: q.range, tz: q.tz })}`);
  }
}

function params(values: Record<string, string | number>): string {
  return new URLSearchParams(Object.entries(values).map(([k, v]) => [k, String(v)])).toString();
}

/** fetch JSON; the static live site answers /api/* with HTML or a 404, which counts as "no bridge". */
async function request<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('application/json')) throw new Error('No bridge');
  const body = await res.json();
  if (!res.ok) throw new Error(body?.error ?? 'History request failed');
  return body as T;
}
