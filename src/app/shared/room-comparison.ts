import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { compare } from '../core/history-copy';
import { HistoryMetricInfo, formatValue } from '../core/history-metrics';
import { HistoryRange, HistorySummary, TemperatureUnit } from '../core/models';
import { Flip } from '../motion/flip';
import { SERIES_DASH } from './history-chart';

export interface ComparisonRow {
  id: string;
  name: string;
  /** Its most recent earlier name, if it was renamed. */
  formerName: string | null;
  /** Line style index, matching the chart. */
  index: number;
  summary: HistorySummary | null;
}

const PERIOD_NOUN: Record<HistoryRange, string> = { '24h': 'the day', '7d': 'the week', '30d': 'the month' };

/**
 * Rooms side by side: average, share of time healthy, and the change against the
 * previous period, judged ("better", "worse") by time spent healthy rather than
 * by which way the number moved. A real table, which stacks into cards on phones.
 */
@Component({
  selector: 'app-room-comparison',
  imports: [Flip],
  template: `
    <table [class.loading]="loading()">
      <caption class="visually-hidden">
        Rooms compared over {{ period() }}: average, share of time healthy, and change
      </caption>
      <thead>
        <tr>
          <th scope="col">Room</th>
          <th scope="col">Average</th>
          <th scope="col">Time healthy</th>
          <th scope="col">Change</th>
        </tr>
      </thead>
      <tbody>
        @for (r of view(); track r.id) {
          <tr>
            <th scope="row">
              <span class="room">
                <svg width="20" height="6" aria-hidden="true">
                  <line x1="1" x2="19" y1="3" y2="3" [style.stroke]="'var(--series-' + (r.index + 1) + ')'" [attr.stroke-dasharray]="r.dash" />
                </svg>
                <span>
                  {{ r.name }}
                  @if (r.formerName) {
                    <span class="former">formerly {{ r.formerName }}</span>
                  }
                </span>
              </span>
            </th>
            @if (r.empty) {
              <td class="none" colspan="3" data-label="History">No readings in {{ period() }}</td>
            } @else {
              <td data-label="Average" class="num"><span class="keep-case" [appFlip]="r.avg"></span></td>
              <td data-label="Time healthy">
                <span class="healthy">
                  <span class="bar soft-inset" aria-hidden="true">
                    <i data-tone="good" [style.flex-grow]="r.good"></i>
                    <i data-tone="watch" [style.flex-grow]="r.watch"></i>
                    <i data-tone="alert" [style.flex-grow]="r.alert"></i>
                  </span>
                  <span class="pct" [appFlip]="r.goodPct"></span>
                </span>
              </td>
              <td data-label="Change">
                @if (r.change; as c) {
                  <span class="change" [attr.data-word]="c.word">
                    @if (c.arrow) {
                      <span aria-hidden="true">{{ c.arrow }}</span> {{ c.pct }}
                    }
                    <span class="word">{{ c.word }}</span>
                    <span class="visually-hidden">{{ c.arrow === '↑' ? ', average up' : c.arrow === '↓' ? ', average down' : '' }} {{ c.against }}</span>
                  </span>
                } @else {
                  <span class="muted">Nothing earlier to compare</span>
                }
              </td>
            }
          </tr>
        }
      </tbody>
    </table>
  `,
  styles: `
    :host {
      display: block;
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    table.loading {
      opacity: 0.5;
    }
    th,
    td {
      padding: 14px 12px;
      border-bottom: 1px solid var(--line);
      text-align: left;
      vertical-align: middle;
    }
    tbody tr:last-child > * {
      border-bottom: 0;
    }
    thead th {
      padding-top: 0;
      font-family: var(--font-mono);
      font-size: 11px;
      font-weight: 400;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--muted);
    }
    .room {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      font-weight: 600;
    }
    .room line {
      stroke-width: 2.5;
      stroke-linecap: round;
    }
    .former {
      display: block;
      font-size: 12.5px;
      font-weight: 400;
      color: var(--muted);
    }
    .num {
      font-variant-numeric: tabular-nums;
    }
    .healthy {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .bar {
      display: flex;
      gap: 2px;
      width: min(160px, 100%);
      padding: 4px;
      box-shadow: var(--press-soft);
    }
    .bar i {
      height: 6px;
      flex-basis: 0;
      border-radius: 99px;
      background: var(--tone-fill);
      transition: flex-grow 0.7s cubic-bezier(0.65, 0, 0.35, 1);
    }
    @media (prefers-reduced-motion: reduce) {
      .bar i {
        transition: none;
      }
    }
    .pct {
      min-width: 3.5ch;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .change {
      display: inline-flex;
      align-items: baseline;
      gap: 6px;
      font-variant-numeric: tabular-nums;
    }
    .word {
      font-weight: 600;
    }
    .change[data-word='better'] .word {
      color: var(--good-fg);
    }
    .change[data-word='worse'] .word {
      color: var(--alert-fg);
    }
    .change[data-word='about the same'] .word {
      color: var(--ink-2);
    }
    .muted,
    .none {
      color: var(--muted);
    }

    /* Phones: each room becomes a small card, labeled field by field. */
    @media (max-width: 640px) {
      thead {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip: rect(0 0 0 0);
      }
      tr {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
        gap: 6px 12px;
        padding: 14px 0;
        border-bottom: 1px solid var(--line);
      }
      tbody tr:last-child {
        border-bottom: 0;
      }
      th,
      td {
        display: block;
        padding: 0;
        border: 0;
      }
      th[scope='row'] {
        grid-column: 1 / -1;
      }
      td.none {
        grid-column: 1 / -1;
      }
      td[data-label]::before {
        content: attr(data-label);
        display: block;
        margin-bottom: 2px;
        font-family: var(--font-mono);
        font-size: 10.5px;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: var(--muted);
      }
      td[data-label='Change'] {
        grid-column: 1 / -1;
      }
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RoomComparison {
  readonly rows = input.required<ComparisonRow[]>();
  readonly info = input.required<HistoryMetricInfo>();
  readonly unit = input<TemperatureUnit>('F');
  readonly range = input.required<HistoryRange>();
  readonly loading = input(false);

  protected readonly period = computed(() => PERIOD_NOUN[this.range()]);

  protected readonly view = computed(() =>
    this.rows().map((r) => {
      const s = r.summary;
      const empty = !s || !s.readings || s.avg === null;
      return {
        id: r.id,
        name: r.name,
        formerName: r.formerName,
        index: r.index,
        dash: SERIES_DASH[r.index],
        empty,
        avg: empty ? '' : formatValue(this.info(), s.avg!, this.unit()),
        good: s?.zones.good ?? 0,
        watch: s?.zones.watch ?? 0,
        alert: s?.zones.alert ?? 0,
        goodPct: `${Math.round((s?.zones.good ?? 0) * 100)}%`,
        change: s ? compare(s) : null,
      };
    }),
  );
}
