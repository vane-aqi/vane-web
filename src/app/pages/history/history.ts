import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterRenderEffect,
  computed,
  inject,
  input,
  linkedSignal,
  resource,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Headline, formatHour, headline, timeAgo } from '../../core/history-copy';
import { browserTz } from '../../core/history-math';
import { HISTORY_METRICS, historyMetric } from '../../core/history-metrics';
import { HistorySource } from '../../core/history-source';
import { HistoryRange, HistoryRoom, HistorySummary } from '../../core/models';
import { Preferences } from '../../core/preferences';
import { AutoHeight } from '../../motion/auto-height';
import { Reveal } from '../../motion/reveal';
import { Swap } from '../../motion/swap';
import { ChartSeries, HistoryChart, SERIES_DASH } from '../../shared/history-chart';
import { PatternHeatmap } from '../../shared/pattern-heatmap';
import { ComparisonRow, RoomComparison } from '../../shared/room-comparison';

const RANGES: { id: HistoryRange; label: string; long: string }[] = [
  { id: '24h', label: '24h', long: 'Last 24 hours' },
  { id: '7d', label: '7d', long: 'Last 7 days' },
  { id: '30d', label: '30d', long: 'Last 30 days' },
];
const PERIOD: Record<HistoryRange, string> = { '24h': 'the past day', '7d': 'the week', '30d': 'the month' };
const PREVIOUS: Record<HistoryRange, string> = { '24h': 'the day before', '7d': 'the week before', '30d': 'the month before' };
const BUCKET_WORD: Record<HistoryRange, string> = { '24h': '5 minutes', '7d': 'one hour', '30d': '4 hours' };
const MAX_ROOMS = 4;
const PATTERN_DAYS = 30;
const DAY_NAMES = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];

/**
 * History: how each room's air has been over time, for people who aren't data
 * experts. A plain-words headline first, then three views that each answer a
 * question: when was it out of range, what does an average day look like, and
 * which room is doing best. Every control lives in the URL:
 *   /history?room=bedroom,kitchen&metric=co2&range=7d&focus=bedroom
 */
@Component({
  selector: 'app-history',
  imports: [RouterLink, Reveal, Swap, AutoHeight, HistoryChart, PatternHeatmap, RoomComparison],
  templateUrl: './history.html',
  styleUrl: './history.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class History {
  private readonly source = inject(HistorySource);
  private readonly router = inject(Router);
  protected readonly prefs = inject(Preferences);

  /** From the URL. `room` is a comma-separated list of room ids. */
  readonly room = input<string>();
  readonly metric = input<string>();
  readonly range = input<string>();
  /** Which selected room the headline and the average day describe. */
  readonly focus = input<string>();

  protected readonly metrics = HISTORY_METRICS;
  protected readonly ranges = RANGES;
  protected readonly maxRooms = MAX_ROOMS;
  protected readonly dash = SERIES_DASH;
  protected readonly tz = browserTz();

  protected readonly info = computed(() => historyMetric(this.metric()));
  protected readonly rangeId = computed<HistoryRange>(() => RANGES.find((r) => r.id === this.range())?.id ?? '7d');
  protected readonly period = computed(() => PERIOD[this.rangeId()]);
  protected readonly previousPeriod = computed(() => PREVIOUS[this.rangeId()]);
  /** What one table row covers, in words. */
  protected readonly bucketWord = computed(() => BUCKET_WORD[this.chartRange()]);

  /** Chart or table, per card. */
  protected readonly chartTable = signal(false);
  protected readonly patternTable = signal(false);
  protected readonly origin = this.source.origin;
  protected readonly simulated = this.source.simulated;

  private readonly roomsResource = resource({ loader: () => this.source.rooms() });
  private readonly roomsData = keep(() => this.roomsResource.value());
  protected readonly allRooms = computed<HistoryRoom[]>(() => this.roomsData() ?? []);

  /**
   * The rooms on the chart, in the order they were added (so a room keeps its line
   * style). Without a choice in the URL: the rooms that reported in the last day, up to 3.
   */
  protected readonly selected = computed<HistoryRoom[]>(() => {
    const all = this.allRooms();
    const asked = (this.room() ?? '').split(',').filter(Boolean);
    const picked = all.filter((r) => asked.includes(r.id)).slice(0, MAX_ROOMS);
    if (picked.length) return picked;
    const now = Date.now();
    const recent = all.filter((r) => r.lastReadingAt !== null && now - r.lastReadingAt < 24 * 3_600_000);
    return (recent.length ? recent : all).slice(0, 3);
  });
  private readonly selectedIds = computed(() => this.selected().map((r) => r.id));

  private readonly seriesResource = resource({
    params: () => {
      const rooms = this.selectedIds();
      return rooms.length ? { metric: this.info().id, rooms, range: this.rangeId(), tz: this.tz } : undefined;
    },
    loader: ({ params }) => this.source.series(params),
  });

  private readonly summariesResource = resource({
    params: () => {
      const rooms = this.selectedIds();
      return rooms.length ? { metric: this.info().id, rooms, range: this.rangeId(), tz: this.tz } : undefined;
    },
    loader: ({ params }) =>
      Promise.all(params.rooms.map((room) => this.source.summary({ metric: params.metric, room, range: params.range, tz: params.tz }))),
  });

  /**
   * The latest results, kept on screen while the next ones load, so changing a
   * control animates from old to new instead of flashing placeholders.
   */
  private readonly seriesData = keep(() => this.seriesResource.value());
  private readonly summariesData = keep(() => this.summariesResource.value());

  private readonly summaries = computed(() => {
    const list = this.summariesData() ?? [];
    return new Map(list.map((s) => [s.room, s]));
  });

  /** The focus room: the one asked for, else the one that spent least time healthy (it needs attention most). */
  protected readonly focusRoom = computed<HistoryRoom | null>(() => {
    const selected = this.selected();
    const asked = selected.find((r) => r.id === this.focus());
    if (asked) return asked;
    const summaries = this.summaries();
    const withData = selected.filter((r) => summaries.get(r.id)?.readings);
    if (!withData.length) return selected[0] ?? null;
    return withData.reduce((worst, r) => (summaries.get(r.id)!.zones.good < summaries.get(worst.id)!.zones.good ? r : worst));
  });

  private readonly patternResource = resource({
    params: () => {
      const room = this.focusRoom();
      return room ? { metric: this.info().id, room: room.id, days: PATTERN_DAYS, tz: this.tz } : undefined;
    },
    loader: ({ params }) => this.source.dailyPattern(params),
  });

  private readonly patternData = keep(() => this.patternResource.value());
  protected readonly patternCells = computed(() => this.patternData()?.cells ?? []);

  // Placeholders only on the first load; after that the old view stays until the new one is ready.
  protected readonly loadingSeries = computed(() => !this.seriesData());
  protected readonly loadingSummaries = computed(() => !this.summariesData());
  protected readonly loadingPattern = computed(() => !this.patternData());

  // Each view is labeled by the data it's showing, so a chart never draws old values on a new scale.
  protected readonly chartInfo = computed(() => historyMetric(this.seriesData()?.metric ?? this.info().id));
  protected readonly chartRange = computed<HistoryRange>(() => this.seriesData()?.range ?? this.rangeId());
  protected readonly patternInfo = computed(() => historyMetric(this.patternData()?.metric ?? this.info().id));
  protected readonly summaryInfo = computed(() => historyMetric(this.summariesData()?.[0]?.metric ?? this.info().id));

  /** Line style per room: its position among the selected rooms. */
  private readonly indexOf = computed(() => new Map(this.selected().map((r, i) => [r.id, i])));

  protected readonly window = computed(() => {
    const s = this.seriesData();
    return s ? { from: s.from, to: s.to, bucketMs: s.bucketMs } : null;
  });

  protected readonly chartSeries = computed<ChartSeries[]>(() => {
    const s = this.seriesData();
    if (!s) return [];
    const names = new Map(this.allRooms().map((r) => [r.id, r.name]));
    return s.rooms
      .filter((r) => this.indexOf().has(r.room))
      .map((r) => ({ id: r.room, name: names.get(r.room) ?? r.room, index: this.indexOf().get(r.room)!, buckets: r.buckets }));
  });

  // -------------------------------------------------------------------------
  // Words
  // -------------------------------------------------------------------------

  protected readonly headline = computed<Headline | null>(() => {
    const room = this.focusRoom();
    const summary = room ? this.summaries().get(room.id) : undefined;
    if (!room || !summary) return null;
    return headline(summary, this.summaryInfo(), room, Date.now());
  });

  /** "When was it out of range?" answered for the rooms on the chart. */
  protected readonly chartAnswer = computed(() => {
    const rows = this.selected()
      .map((r) => ({ room: r, s: this.summaries().get(r.id) }))
      .filter((x): x is { room: HistoryRoom; s: HistorySummary } => !!x.s && x.s.readings > 0);
    if (!rows.length) return '';
    const off = (s: HistorySummary) => Math.round((1 - s.zones.good) * 100);
    if (rows.length === 1) {
      const { room, s } = rows[0];
      if (off(s) === 0) return `${room.name} stayed in range the whole time.`;
      const when = s.worstHour !== null ? `, mostly around ${formatHour(s.worstHour)}` : '';
      return `${room.name} was out of range ${off(s)}% of the time${when}.`;
    }
    const sorted = [...rows].sort((a, b) => off(b.s) - off(a.s));
    const worst = sorted[0];
    const least = off(sorted[sorted.length - 1].s);
    if (off(worst.s) === 0) return 'Every room stayed in range the whole time.';
    if (off(worst.s) === least) return `Each room was out of range about ${least}% of the time.`;
    // Every room tied for best is named, not just one of them.
    const best = sorted.filter((r) => off(r.s) === least).map((r) => r.room.name);
    const bestText =
      least === 0
        ? `${joinNames(best)} ${best.length > 1 ? 'never were' : 'never was'}`
        : `${joinNames(best)} least (${least}%)`;
    return `${worst.room.name} was out of range ${off(worst.s)}% of the time; ${bestText}.`;
  });

  /** Rooms on the chart with nothing in this range, e.g. a monitor that went quiet. */
  protected readonly quietRooms = computed(() => {
    const s = this.seriesData();
    if (!s) return [];
    return this.selected()
      .filter((r) => !s.rooms.find((x) => x.room === r.id)?.buckets.length)
      .map((r) => {
        const last = r.lastReadingAt ? ` Its monitor last reported ${timeAgo(r.lastReadingAt, Date.now())}.` : '';
        return `${r.name} has no readings in ${this.period()}.${last}`;
      });
  });

  /** "What does an average day look like?" answered from the heatmap: the hours most days are out of range. */
  protected readonly patternAnswer = computed(() => {
    const room = this.focusRoom();
    const pattern = this.patternData();
    if (!room || !pattern) return '';
    if (!pattern.cells.length) return `No readings from ${room.name} in the last ${PATTERN_DAYS} days.`;
    const zones = this.patternInfo().scale.zones;
    const zoneOf = (v: number) => (v < zones[0].from ? zones[0] : (zones.find((z) => v >= z.from && v < z.to) ?? zones[zones.length - 1]));

    // For each hour: on how many weekdays is it usually out of range, and which way?
    const badDays = new Array(24).fill(0);
    const statuses = new Map<string, number>();
    const weekdaysBad = new Array(7).fill(0);
    for (const c of pattern.cells) {
      const z = zoneOf(c.avg);
      if (z.tone === 'good') continue;
      badDays[c.hour]++;
      weekdaysBad[c.weekday]++;
      statuses.set(z.status, (statuses.get(z.status) ?? 0) + 1);
    }
    const hours = badDays.map((n, h) => (n >= 4 ? h : -1)).filter((h) => h >= 0);
    if (!hours.length) {
      const anyBad = weekdaysBad.some((n) => n > 0);
      if (!anyBad) return `${room.name} is usually in range at every hour of the day.`;
      const day = weekdaysBad.indexOf(Math.max(...weekdaysBad));
      return `${room.name} is usually in range; ${DAY_NAMES[day]} are the exception.`;
    }
    const status = [...statuses.entries()].sort((a, b) => b[1] - a[1])[0][0].toLowerCase();
    return `${room.name} is usually ${status} ${hourRanges(hours)}, most days.`;
  });

  protected readonly comparisonRows = computed<ComparisonRow[]>(() =>
    this.selected().map((r, i) => ({
      id: r.id,
      name: r.name,
      formerName: r.formerNames.length ? r.formerNames[r.formerNames.length - 1].name : null,
      index: i,
      summary: this.summaries().get(r.id) ?? null,
    })),
  );

  /** "Which room is doing best?" */
  protected readonly comparisonAnswer = computed(() => {
    const rows = this.comparisonRows().filter((r) => r.summary?.readings);
    if (!rows.length) return '';
    const pct = (r: ComparisonRow) => Math.round(r.summary!.zones.good * 100);
    if (rows.length === 1) return `${rows[0].name} was healthy ${pct(rows[0])}% of ${this.period()}.`;
    const top = Math.max(...rows.map(pct));
    const best = rows.filter((r) => pct(r) === top).map((r) => r.name);
    if (best.length === rows.length) return `All ${rows.length} rooms were healthy ${top}% of ${this.period()}.`;
    if (best.length > 1) {
      return top === 100
        ? `${joinNames(best)} were healthy the whole time.`
        : `${joinNames(best)} tied for the most time healthy (${top}%).`;
    }
    return `${best[0]} spent the most time healthy (${top}%).`;
  });

  protected readonly chartLabel = computed(() => {
    const list = joinNames(this.selected().map((r) => r.name));
    return `Line chart of ${this.info().label.toLowerCase()} in ${list} over ${this.period()}. ${this.chartAnswer()}`;
  });

  protected readonly patternLabel = computed(
    () => `Heatmap of ${this.info().label.toLowerCase()} in ${this.focusRoom()?.name ?? ''} by weekday and hour, averaged over ${PATTERN_DAYS} days. ${this.patternAnswer()}`,
  );

  protected readonly dataLabel = computed(() => {
    if (!this.simulated()) return null;
    return this.origin() === 'bridge'
      ? { short: 'Simulated history', detail: 'seeded test data in the bridge' }
      : { short: 'Sample history', detail: 'no monitors connected yet' };
  });

  // -------------------------------------------------------------------------
  // Controls (all write to the URL)
  // -------------------------------------------------------------------------

  protected isSelected(id: string): boolean {
    return this.selectedIds().includes(id);
  }

  protected toggleRoom(id: string): void {
    const ids = this.selectedIds();
    let next: string[];
    if (ids.includes(id)) {
      if (ids.length === 1) return;
      next = ids.filter((r) => r !== id);
    } else {
      if (ids.length >= MAX_ROOMS) return;
      // Keep the rooms in their usual order, so each keeps its line style.
      next = this.allRooms()
        .map((r) => r.id)
        .filter((r) => ids.includes(r) || r === id);
    }
    const focus = this.focus();
    this.router.navigate([], {
      queryParams: { room: next.join(','), focus: focus && next.includes(focus) ? focus : null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  protected formerName(room: HistoryRoom): string | null {
    return room.formerNames.length ? room.formerNames[room.formerNames.length - 1].name : null;
  }

  // Sliding thumbs under the active metric and range, like the dashboard's room switcher.
  private readonly metricLinks = viewChildren<ElementRef<HTMLElement>>('metricLink');
  private readonly metricThumb = viewChild<ElementRef<HTMLElement>>('metricThumb');
  private readonly rangeLinks = viewChildren<ElementRef<HTMLElement>>('rangeLink');
  private readonly rangeThumb = viewChild<ElementRef<HTMLElement>>('rangeThumb');

  constructor() {
    afterRenderEffect(() => {
      this.info();
      this.rangeId();
      const pairs: [readonly ElementRef<HTMLElement>[], ElementRef<HTMLElement> | undefined][] = [
        [this.metricLinks(), this.metricThumb()],
        [this.rangeLinks(), this.rangeThumb()],
      ];
      untracked(() => {
        for (const [links, thumb] of pairs) {
          const active = links.find((l) => l.nativeElement.classList.contains('active'))?.nativeElement;
          if (!active || !thumb) continue;
          const t = thumb.nativeElement;
          t.style.width = `${active.offsetWidth}px`;
          t.style.transform = `translateX(${active.offsetLeft}px)`;
          t.style.visibility = 'visible';
        }
        // Keep the chosen metric in view when the tray scrolls on phones.
        const tray = this.metricThumb()?.nativeElement.parentElement;
        const active = this.metricLinks().find((l) => l.nativeElement.classList.contains('active'))?.nativeElement;
        if (tray && active && tray.scrollWidth > tray.clientWidth) {
          tray.scrollTo({ left: active.offsetLeft - 24, behavior: 'smooth' });
        }
      });
    });
  }
}

/** A signal holding the latest defined value of `source`: it keeps the old one while a new one loads. */
function keep<T>(source: () => T | undefined) {
  return linkedSignal<T | undefined, T | undefined>({
    source,
    computation: (value, previous) => value ?? previous?.value,
  });
}

/** "Kitchen", "Kitchen and Office", "Bedroom, Kitchen and Office" */
function joinNames(names: string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : (names[0] ?? '');
}

/** [1,2,3,4,5,6] → "from 1am to 7am"; several runs are joined with "and". */
function hourRanges(hours: number[]): string {
  const runs: [number, number][] = [];
  for (const h of hours) {
    const run = runs[runs.length - 1];
    if (run && h === run[1] + 1) run[1] = h;
    else runs.push([h, h]);
  }
  // Join a run that wraps past midnight (23 → 0).
  if (runs.length > 1 && runs[0][0] === 0 && runs[runs.length - 1][1] === 23) {
    const last = runs.pop()!;
    runs[0] = [last[0], runs[0][1]];
  }
  const text = runs.slice(0, 2).map(([a, b]) => (a === b ? `around ${formatHour(a)}` : `from ${formatHour(a)} to ${formatHour((b + 1) % 24)}`));
  return text.join(' and ');
}
