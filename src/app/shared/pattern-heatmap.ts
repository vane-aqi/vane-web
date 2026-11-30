import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { formatHour } from '../core/history-copy';
import { HistoryMetricInfo, formatValue } from '../core/history-metrics';
import { PatternCell, TemperatureUnit, Zone } from '../core/models';
import { gsap, prefersReducedMotion } from '../motion/gsap';
import { mediaQuery } from './media-query';

let nextId = 0;

/** Monday first, the way most people read a week. */
const ROWS = [1, 2, 3, 4, 5, 6, 0];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

interface Cell {
  key: string;
  weekday: number;
  /** First hour the cell covers. */
  hour: number;
  avg: number | null;
  zone: Zone | null;
  label: string;
}

/**
 * "An average day": weekday × hour of day, each square colored by the zone its
 * average falls in. Zones also differ by pattern (plain, hatched, cross-hatched)
 * and are named in the legend, so color is never the only cue. On phones the
 * hours are grouped into 3-hour blocks so the grid fits.
 */
@Component({
  selector: 'app-pattern-heatmap',
  template: `
    @let g = grid();
    @if (loading()) {
      <div class="skeleton" [style.height.px]="g.height + 44" aria-hidden="true"></div>
    } @else if (!asTable()) {
      <svg
        class="map"
        [attr.width]="g.width"
        [attr.height]="g.height"
        [attr.viewBox]="'0 0 ' + g.width + ' ' + g.height"
        role="img"
        [attr.aria-label]="label()"
      >
        <defs>
          <pattern [attr.id]="uid + '-watch'" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="5" class="hatch" />
          </pattern>
          <pattern [attr.id]="uid + '-alert'" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="5" class="hatch" />
            <line x1="0" y1="0" x2="5" y2="0" class="hatch" />
          </pattern>
        </defs>

        @for (col of g.columns; track col.hour) {
          @if (col.labeled) {
            <text class="axis" [attr.x]="col.x" [attr.y]="11">{{ col.label }}</text>
          }
        }
        @for (row of g.rows; track row.weekday) {
          <text class="axis" x="0" [attr.y]="row.y + g.cellH / 2 + 4">{{ row.label }}</text>
          @for (c of row.cells; track c.key) {
            <g class="cell-group">
              <title>{{ c.label }}</title>
              <rect
                class="cell"
                [class.none]="!c.zone"
                [attr.data-tone]="c.zone?.tone"
                [attr.data-swatch]="c.zone?.swatch"
                [attr.x]="c.x"
                [attr.y]="row.y"
                [attr.width]="g.cellW - 2"
                [attr.height]="g.cellH - 2"
                rx="3"
              />
              @if (c.zone && c.zone.tone !== 'good') {
                <rect
                  class="cell-pattern"
                  [attr.x]="c.x"
                  [attr.y]="row.y"
                  [attr.width]="g.cellW - 2"
                  [attr.height]="g.cellH - 2"
                  rx="3"
                  [attr.fill]="'url(#' + uid + '-' + c.zone.tone + ')'"
                />
              }
            </g>
          }
        }
      </svg>

      <ul class="legend" aria-label="Key">
        @for (z of legend(); track z.status) {
          <li>
            <svg width="22" height="16" aria-hidden="true">
              <rect class="cell" [attr.data-tone]="z.tone" [attr.data-swatch]="z.swatch" width="22" height="16" rx="3" />
              @if (z.tone !== 'good') {
                <rect class="cell-pattern" width="22" height="16" rx="3" [attr.fill]="'url(#' + uid + '-' + z.tone + ')'" />
              }
            </svg>
            {{ z.status }}
          </li>
        }
        <li>
          <svg width="22" height="16" aria-hidden="true"><rect class="cell none" width="22" height="16" rx="3" /></svg>
          No readings
        </li>
      </ul>
    }

    @if (asTable() && !loading()) {
      <!-- About the heatmap's height, so switching views doesn't move the page. -->
      <div class="table-wrap" [style.height.px]="(graphicHeight() || g.height + 44) - 28" tabindex="0" role="region" [attr.aria-label]="'Table: ' + label()">
        <table>
          <caption class="visually-hidden">{{ label() }} One row per hour, one column per day.</caption>
          <thead>
            <tr>
              <th scope="col">Hour</th>
              @for (row of g.rows; track row.weekday) {
                <th scope="col">{{ row.label }}</th>
              }
            </tr>
          </thead>
          <tbody>
            @for (col of g.columns; track col.hour; let i = $index) {
              <tr>
                <th scope="row" class="keep-case">{{ col.long }}</th>
                @for (row of g.rows; track row.weekday) {
                  @let c = row.cells[i];
                  <td [class.out]="c.zone && c.zone.tone !== 'good'">
                    @if (c.zone) {
                      <span class="value">{{ c.value }}</span>
                      @if (c.zone.tone !== 'good') {
                        <span class="state" [attr.data-tone]="c.zone.tone">{{ c.zone.status }}</span>
                      }
                    } @else {
                      <span class="muted">—<span class="visually-hidden">No readings</span></span>
                    }
                  </td>
                }
              </tr>
            }
          </tbody>
        </table>
      </div>
      <p class="table-note">Values without a label were in the healthy range.</p>
    }
  `,
  styles: `
    :host {
      display: block;
    }
    .map {
      display: block;
      max-width: 100%;
      height: auto;
    }
    .axis {
      font-family: var(--font-mono);
      font-size: 10px;
      fill: var(--muted);
    }
    .cell-group {
      transform-box: fill-box;
      transform-origin: center;
    }
    .cell {
      fill: var(--good-fill);
      opacity: 0.55;
    }
    .cell[data-tone='watch'] {
      fill: var(--watch-fill);
      opacity: 0.85;
    }
    .cell[data-tone='alert'] {
      fill: var(--alert-fill);
      opacity: 0.95;
    }
    .cell[data-swatch='cold'] {
      fill: var(--cold-fill);
      opacity: 0.7;
    }
    .cell[data-swatch='comfort'] {
      fill: var(--comfort-fill);
      opacity: 0.8;
    }
    .cell[data-swatch='hot'] {
      fill: var(--hot-fill);
      opacity: 0.85;
    }
    .cell.none {
      fill: transparent;
      opacity: 1;
      stroke: var(--line-strong);
      stroke-dasharray: 2 2;
    }
    .hatch {
      stroke: var(--ink);
      stroke-width: 1.1;
    }
    .cell-pattern {
      opacity: 0.28;
      pointer-events: none;
    }
    .legend {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 18px;
      margin: 14px 0 0;
      padding: 0;
      list-style: none;
      font-size: 13.5px;
      color: var(--ink-2);
    }
    .legend li {
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    .skeleton {
      border-radius: 14px;
      background: var(--line);
      opacity: 0.4;
    }
    .table-wrap {
      overflow: auto;
      overscroll-behavior: contain;
      border-radius: 14px;
      box-shadow: var(--press-soft);
    }
    .table-wrap:focus-visible {
      outline: 2px solid var(--signal);
      outline-offset: 3px;
    }
    .table-note {
      height: 20px;
      margin-top: 8px;
      font-size: 13px;
      color: var(--muted);
    }
    table {
      width: 100%;
      border-collapse: separate;
      border-spacing: 0;
      font-size: 13.5px;
    }
    th,
    td {
      padding: 8px 12px;
      border-bottom: 1px solid var(--line);
      text-align: left;
      white-space: nowrap;
    }
    thead th {
      position: sticky;
      top: 0;
      z-index: 1;
      background: var(--paper);
      font-family: var(--font-mono);
      font-size: 11px;
      font-weight: 400;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--muted);
    }
    tbody th {
      position: sticky;
      left: 0;
      background: var(--paper);
      font-weight: 500;
      color: var(--ink-2);
    }
    thead th:first-child {
      left: 0;
      z-index: 2;
    }
    tbody tr:hover > * {
      background: color-mix(in srgb, var(--ink) 4%, var(--paper));
    }
    .value {
      font-variant-numeric: tabular-nums;
    }
    td.out .value {
      font-weight: 600;
    }
    td .state {
      margin-left: 6px;
      font-size: 12px;
    }
    .muted {
      color: var(--muted);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PatternHeatmap {
  readonly cells = input.required<PatternCell[]>();
  readonly info = input.required<HistoryMetricInfo>();
  readonly unit = input<TemperatureUnit>('F');
  readonly loading = input(false);
  /** A one-sentence summary for screen readers. */
  readonly label = input('');

  protected readonly uid = `hm${nextId++}`;
  /** Show the numbers as a table instead of the squares (the page owns the switch). */
  readonly asTable = input(false);
  private readonly narrow = mediaQuery('(max-width: 640px)');
  /** The component's width, so squares fill it while text stays at its real size. */
  private readonly width = signal(720);
  protected readonly graphicHeight = signal(0);

  constructor() {
    const host = inject(ElementRef<HTMLElement>).nativeElement as HTMLElement;
    const destroyRef = inject(DestroyRef);
    // New data: the squares pop in column by column, sweeping across the day.
    let tween: gsap.core.Tween | undefined;
    afterRenderEffect(() => {
      this.cells();
      this.info();
      if (this.asTable() || this.loading() || prefersReducedMotion()) return;
      const groups = host.querySelectorAll('.cell-group');
      if (!groups.length) return;
      const cols = untracked(() => this.grid().columns.length);
      tween?.kill();
      tween = gsap.fromTo(
        groups,
        { opacity: 0, scale: 0.55 },
        {
          opacity: 1,
          scale: 1,
          duration: 0.35,
          ease: 'back.out(1.6)',
          stagger: { amount: 0.5, grid: [7, cols], from: 'start', axis: 'x' },
          clearProps: 'opacity,transform',
        },
      );
    });
    destroyRef.onDestroy(() => tween?.kill());

    afterNextRender(() => {
      if (typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver(([entry]) => {
        this.width.set(Math.round(entry.contentRect.width));
        // The squares and key's height, so the table takes the same space.
        if (!untracked(() => this.asTable()) && !untracked(() => this.loading())) this.graphicHeight.set(Math.round(entry.contentRect.height));
      });
      ro.observe(host);
      destroyRef.onDestroy(() => ro.disconnect());
    });
  }

  /** Hours per column: 1 on wide screens, 3 on phones. */
  private readonly block = computed(() => (this.narrow() ? 3 : 1));

  protected readonly grid = computed(() => {
    const block = this.block();
    const info = this.info();
    const cols = 24 / block;
    const labelW = 38;
    // Fill the width, within limits so squares stay readable and don't balloon.
    const cellW = Math.max(block === 1 ? 20 : 34, Math.min(56, Math.floor((this.width() - labelW) / cols)));
    const cellH = Math.min(34, Math.max(24, Math.round(cellW * 0.8)));
    const top = 18;
    const byKey = new Map(this.cells().map((c) => [c.weekday * 24 + c.hour, c]));

    const columns = Array.from({ length: cols }, (_, i) => {
      const hour = i * block;
      const short = hour === 0 ? '12a' : hour === 12 ? '12p' : hour < 12 ? `${hour}a` : `${hour - 12}p`;
      return {
        hour,
        x: labelW + i * cellW,
        label: short,
        labeled: block === 3 || hour % 3 === 0,
        long: block === 1 ? formatHour(hour) : `${formatHour(hour)}–${formatHour((hour + block) % 24)}`,
      };
    });

    const rows = ROWS.map((weekday, r) => ({
      weekday,
      label: DAY_NAMES[weekday],
      y: top + r * cellH,
      cells: columns.map((col): Cell & { x: number; value: string } => {
        // Average the block's hours, weighted by how many readings each has.
        let sum = 0;
        let n = 0;
        for (let h = col.hour; h < col.hour + block; h++) {
          const c = byKey.get(weekday * 24 + h);
          if (c && c.n) {
            sum += c.avg * c.n;
            n += c.n;
          }
        }
        const avg = n ? sum / n : null;
        const zone = avg === null ? null : zoneAt(info.scale.zones, avg);
        const value = avg === null ? '' : formatValue(info, avg, this.unit());
        return {
          key: `${weekday}-${col.hour}`,
          weekday,
          hour: col.hour,
          avg,
          zone,
          x: col.x,
          value,
          label: `${DAY_NAMES[weekday]} ${col.long}: ${zone ? `${value}, ${zone.status}` : 'no readings'}`,
        };
      }),
    }));

    return { width: labelW + cols * cellW, height: top + 7 * cellH, cellW, cellH, columns, rows };
  });

  /** Each distinct zone, in scale order, for the key. */
  protected readonly legend = computed(() => {
    const seen = new Set<string>();
    return this.info().scale.zones.filter((z) => {
      const key = `${z.tone}-${z.swatch ?? ''}-${z.status}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  });
}

function zoneAt(zones: Zone[], value: number): Zone {
  if (value < zones[0].from) return zones[0];
  return zones.find((z) => value >= z.from && value < z.to) ?? zones[zones.length - 1];
}

