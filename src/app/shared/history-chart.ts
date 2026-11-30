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
  viewChild,
} from '@angular/core';
import { HistoryMetricInfo, displayUnit, formatValue, toDisplay } from '../core/history-metrics';
import { gsap, prefersReducedMotion } from '../motion/gsap';
import { HistoryBucket, HistoryRange, TemperatureUnit, Tone, Zone } from '../core/models';

/** One room's line. `index` (0–3) picks its color token and dash style. */
export interface ChartSeries {
  id: string;
  name: string;
  index: number;
  buckets: HistoryBucket[];
}

/** Dash styles per room, so lines differ by more than color. */
export const SERIES_DASH = ['', '7 5', '1.5 4.5', '10 4 2 4'];

let nextId = 0;

/**
 * A line chart of history, one line per room, in plain SVG.
 *
 *   - The metric's zones are soft background bands (patterned when out of range),
 *     so "is this OK?" is answered by where the line sits.
 *   - Each room: a min–max band, and its rolling average as the line.
 *   - Rooms differ by dash style and are named at their line ends.
 *   - Hover, tap, or focus it and use the arrow keys: a crosshair and tooltip show
 *     each room's value and zone, announced politely to screen readers.
 *   - "View as table" shows the same numbers as a table.
 */
@Component({
  selector: 'app-history-chart',
  template: `
    @let w = plotWidth();
    @let h = height();
    <div class="frame" #frame [hidden]="asTable()">
      @if (loading()) {
        <div class="skeleton" [style.height.px]="h" aria-hidden="true">
          <span class="sk-band one"></span>
          <span class="sk-band two"></span>
          <svg class="sk-line" viewBox="0 0 100 40" preserveAspectRatio="none">
            <path d="M0 26 C10 22 16 30 26 24 S42 10 52 18 S70 30 80 20 S94 14 100 16" />
          </svg>
        </div>
      } @else {
        <!-- The value axis stays put while a long time axis scrolls sideways on phones. -->
        <svg class="y-axis" #yAxis [attr.width]="Y_AXIS" [attr.height]="h" aria-hidden="true">
          @for (tick of yTicks(); track tick.value) {
            <text [attr.x]="Y_AXIS - 8" [attr.y]="tick.y + 4" text-anchor="end">{{ tick.label }}</text>
          }
          <text class="unit" [attr.x]="Y_AXIS - 8" y="11" text-anchor="end">{{ unitLabel() }}</text>
        </svg>

        <div class="scroll" [class.scrolls]="scrolls()" #scroll>
          <svg
            class="plot"
            [attr.width]="w + RIGHT"
            [attr.height]="h"
            [attr.viewBox]="'0 0 ' + (w + RIGHT) + ' ' + h"
            role="img"
            tabindex="0"
            [attr.aria-label]="label()"
            [attr.aria-describedby]="hintId"
            (pointermove)="onPointer($event)"
            (pointerdown)="onPointer($event)"
            (pointerleave)="onLeave($event)"
            (keydown)="onKey($event)"
            (focus)="onFocus()"
            (blur)="onBlur()"
          >
            <defs>
              <pattern [attr.id]="uid + '-watch'" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <line x1="0" y1="0" x2="0" y2="6" class="hatch" />
              </pattern>
              <pattern [attr.id]="uid + '-alert'" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <line x1="0" y1="0" x2="0" y2="6" class="hatch" />
                <line x1="0" y1="0" x2="6" y2="0" class="hatch" />
              </pattern>
              <clipPath [attr.id]="uid + '-clip'">
                <rect x="0" [attr.y]="TOP" [attr.width]="w" [attr.height]="h - TOP - BOTTOM" />
              </clipPath>
              <!-- Swept from left to right when the data changes, so lines redraw instead of jumping. -->
              <clipPath [attr.id]="uid + '-reveal'">
                <rect #reveal x="-4" y="0" [attr.width]="w + RIGHT + 8" [attr.height]="h" />
              </clipPath>
            </defs>

            <!-- Zones -->
            <g class="zones">
              @for (z of zoneBands(); track z.key) {
                <rect
                  class="zone"
                  [attr.data-tone]="z.tone"
                  [attr.data-swatch]="z.swatch"
                  x="0"
                  [attr.y]="z.y"
                  [attr.width]="w"
                  [attr.height]="z.height"
                  [style.y.px]="z.y"
                  [style.height.px]="z.height"
                />
                @if (z.tone !== 'good') {
                  <rect
                    class="zone-pattern"
                    [attr.data-tone]="z.tone"
                    x="0"
                    [attr.y]="z.y"
                    [attr.width]="w"
                    [attr.height]="z.height"
                    [style.y.px]="z.y"
                    [style.height.px]="z.height"
                    [attr.fill]="'url(#' + uid + '-' + z.tone + ')'"
                  />
                }
                @if (z.height >= 18) {
                  <text class="zone-label" [attr.data-tone]="z.tone" x="8" [attr.y]="z.y + 14">{{ z.status }}</text>
                }
              }
            </g>

            <!-- Grid and time axis -->
            <g class="grid">
              @for (tick of yTicks(); track tick.value) {
                <line x1="0" [attr.x2]="w" [attr.y1]="tick.y" [attr.y2]="tick.y" />
              }
              @for (tick of xTicks(); track tick.t) {
                <line [attr.x1]="tick.x" [attr.x2]="tick.x" [attr.y1]="TOP" [attr.y2]="h - BOTTOM" class="v" />
                <text class="x-label" [attr.x]="tick.x + 4" [attr.y]="h - 9">{{ tick.label }}</text>
              }
            </g>

            <!-- Rooms: min–max band, then the rolling average line -->
            <g [attr.clip-path]="'url(#' + uid + '-reveal)'">
            <g [attr.clip-path]="'url(#' + uid + '-clip)'">
              @for (s of paths(); track s.id) {
                <path class="band" [attr.d]="s.band" [style.fill]="'var(--series-' + (s.index + 1) + ')'" />
              }
              @for (s of paths(); track s.id) {
                <path
                  class="line"
                  [attr.d]="s.line"
                  [style.stroke]="'var(--series-' + (s.index + 1) + ')'"
                  [attr.stroke-dasharray]="s.dash"
                />
              }
            </g>
            </g>

            <!-- Direct labels at each line's end: a sample of its dash, then the room name. -->
            <g class="end-labels" #endLabelGroup>
            @for (l of endLabels(); track l.id) {
              <g class="end-label" [class.inside]="labelsInside()" [attr.transform]="'translate(' + l.x + ' ' + l.y + ')'">
                @if (labelsInside()) {
                  <!-- Phones: the name sits just above its line's end, which shows the line's style right beside it. -->
                  <text x="-2" y="-7" text-anchor="end">{{ l.name }}</text>
                } @else {
                  <line x1="0" x2="16" y1="0" y2="0" [style.stroke]="'var(--series-' + (l.index + 1) + ')'" [attr.stroke-dasharray]="l.dash" />
                  <text x="21" y="4">{{ l.name }}</text>
                }
              </g>
            }
            </g>

            <!-- Crosshair -->
            @if (active(); as a) {
              <g class="crosshair">
                <line [attr.x1]="a.x" [attr.x2]="a.x" [attr.y1]="TOP" [attr.y2]="h - BOTTOM" />
                @for (p of a.points; track p.id) {
                  <circle [attr.cx]="a.x" [attr.cy]="p.y" r="4.5" [style.stroke]="'var(--series-' + (p.index + 1) + ')'" />
                }
              </g>
            }
          </svg>

          @if (active(); as a) {
            <div class="tooltip" [class.flip]="a.flip" [style.left.px]="a.x" aria-hidden="true">
              <p class="tt-time mono keep-case">{{ a.time }}</p>
              @for (p of a.points; track p.id) {
                <p class="tt-row">
                  <svg width="18" height="6" aria-hidden="true">
                    <line x1="0" x2="18" y1="3" y2="3" [style.stroke]="'var(--series-' + (p.index + 1) + ')'" [attr.stroke-dasharray]="p.dash" />
                  </svg>
                  <span class="tt-name">{{ p.name }}</span>
                  <span class="tt-value">{{ p.value }}</span>
                  <span class="state" [attr.data-tone]="p.tone">{{ p.status }}</span>
                </p>
              }
              @if (!a.points.length) {
                <p class="tt-row muted">No readings</p>
              }
            </div>
          }
        </div>

        @if (empty()) {
          <p class="empty">{{ emptyText() }}</p>
        }
      }
    </div>

    <p class="visually-hidden" [id]="hintId">Use the left and right arrow keys to move through time. Home and End jump to the start and end.</p>
    <p class="visually-hidden" aria-live="polite">{{ announcement() }}</p>

    @if (asTable()) {
      <!-- Same height as the chart, so switching views doesn't move the page. -->
      <div class="table-view" [style.height.px]="frameHeight() || h">
        <div class="table-bar">
          <label class="filter">
            <input type="checkbox" [checked]="onlyOut()" (change)="onlyOut.set($any($event.target).checked)" />
            Only out of range <span class="count">({{ outCount() }})</span>
          </label>
          <button type="button" class="link-button" (click)="downloadCsv()">Download CSV</button>
        </div>
        <div class="table-wrap" tabindex="0" role="region" [attr.aria-label]="'Table: ' + label()">
          <table>
            <caption class="visually-hidden">{{ label() }} Newest first.</caption>
            <thead>
              <tr>
                <th scope="col">Time <span class="keep-case">· newest first</span></th>
                @for (s of series(); track s.id) {
                  <th scope="col">
                    <span class="col-head">
                      <svg width="18" height="6" aria-hidden="true">
                        <line x1="1" x2="17" y1="3" y2="3" [style.stroke]="'var(--series-' + (s.index + 1) + ')'" [attr.stroke-dasharray]="dashOf(s.index)" />
                      </svg>
                      <span class="keep-case">{{ s.name }}</span>
                    </span>
                  </th>
                }
              </tr>
            </thead>
            <tbody>
              @for (row of shownRows(); track row.t) {
                <tr [class.day-start]="row.dayStart">
                  <th scope="row" class="keep-case">{{ row.time }}</th>
                  @for (cell of row.cells; track $index) {
                    <td [class.out]="cell && cell.tone !== 'good'">
                      @if (cell) {
                        <span class="value">{{ cell.value }}</span>
                        <span class="state" [attr.data-tone]="cell.tone">{{ cell.status }}</span>
                      } @else {
                        <span class="muted">No reading</span>
                      }
                    </td>
                  }
                </tr>
              } @empty {
                <tr>
                  <td class="none" [attr.colspan]="series().length + 1">
                    {{ onlyOut() ? 'Nothing was out of range in this period.' : emptyText() }}
                  </td>
                </tr>
              }
            </tbody>
          </table>
        </div>
      </div>
    }
  `,
  styles: `
    :host {
      display: block;
    }
    .frame {
      position: relative;
      display: flex;
    }
    .y-axis {
      flex: none;
      overflow: visible;
    }
    .y-axis text,
    .x-label,
    .zone-label {
      font-family: var(--font-mono);
      font-size: 11px;
      fill: var(--muted);
    }
    .y-axis .unit {
      font-size: 10px;
    }
    .scroll {
      position: relative;
      flex: 1;
      min-width: 0;
    }
    .scroll.scrolls {
      overflow-x: auto;
      overscroll-behavior-x: contain;
      scrollbar-width: thin;
    }
    .plot {
      display: block;
      overflow: visible;
      border-radius: 12px;
      outline: none;
      touch-action: pan-x pan-y;
    }
    .plot:focus-visible {
      outline: 2px solid var(--signal);
      outline-offset: 4px;
    }

    /* Zone bands glide to their new place when the scale changes. */
    .zone,
    .zone-pattern {
      transition:
        y 0.6s cubic-bezier(0.65, 0, 0.35, 1),
        height 0.6s cubic-bezier(0.65, 0, 0.35, 1);
    }
    @media (prefers-reduced-motion: reduce) {
      .zone,
      .zone-pattern {
        transition: none;
      }
    }

    /* Zone bands use the range bar's tone colors, soft, with a hatch when out of range. */
    .zone {
      fill: var(--tone-fill);
      opacity: 0.16;
    }
    .zone[data-tone='good'] {
      fill: var(--good-fill);
      opacity: 0.2;
    }
    .zone[data-tone='watch'] {
      fill: var(--watch-fill);
    }
    .zone[data-tone='alert'] {
      fill: var(--alert-fill);
    }
    .zone[data-swatch='cold'] {
      fill: var(--cold-fill);
    }
    .zone[data-swatch='comfort'] {
      fill: var(--comfort-fill);
      opacity: 0.24;
    }
    .zone[data-swatch='hot'] {
      fill: var(--hot-fill);
    }
    .hatch {
      stroke: var(--ink);
      stroke-width: 1;
    }
    .zone-pattern {
      opacity: 0.07;
    }
    .zone-pattern[data-tone='alert'] {
      opacity: 0.1;
    }
    .zone-label {
      font-size: 10.5px;
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }
    .zone-label[data-tone='good'] {
      fill: var(--good-fg);
    }
    .zone-label[data-tone='watch'] {
      fill: var(--watch-fg);
    }
    .zone-label[data-tone='alert'] {
      fill: var(--alert-fg);
    }

    .grid line {
      stroke: var(--line);
      stroke-width: 1;
    }
    .grid line.v {
      stroke-dasharray: 2 4;
    }

    .band {
      opacity: 0.12;
    }
    .line {
      fill: none;
      stroke-width: 2.25;
      stroke-linecap: round;
      stroke-linejoin: round;
    }
    .end-label line {
      stroke-width: 2.25;
      stroke-linecap: round;
    }
    .end-label.inside text {
      font-size: 11.5px;
    }
    .end-label text {
      font-size: 12.5px;
      font-weight: 600;
      fill: var(--ink);
      paint-order: stroke;
      stroke: var(--paper);
      stroke-width: 3px;
      stroke-linejoin: round;
    }

    .crosshair line {
      stroke: var(--ink);
      stroke-width: 1;
      stroke-dasharray: 3 3;
    }
    .crosshair circle {
      fill: var(--paper);
      stroke-width: 2.5;
    }

    .tooltip {
      position: absolute;
      top: 8px;
      z-index: 2;
      min-width: 200px;
      padding: 10px 12px;
      border-radius: 14px;
      background: var(--paper);
      box-shadow: var(--raise-sm);
      border: 1px solid var(--line);
      transform: translateX(14px);
      pointer-events: none;
    }
    .tooltip.flip {
      transform: translateX(calc(-100% - 14px));
    }
    .tt-time {
      margin-bottom: 6px;
      color: var(--muted);
    }
    .tt-row {
      display: grid;
      grid-template-columns: 18px minmax(0, 1fr) auto;
      grid-template-areas:
        'dash name value'
        '. state state';
      align-items: center;
      gap: 0 8px;
      font-size: 13.5px;
    }
    .tt-row + .tt-row {
      margin-top: 6px;
    }
    .tt-row svg {
      grid-area: dash;
    }
    .tt-row line {
      stroke-width: 2.25;
      stroke-linecap: round;
    }
    .tt-name {
      grid-area: name;
      font-weight: 600;
    }
    .tt-value {
      grid-area: value;
      font-variant-numeric: tabular-nums;
    }
    .tt-row .state {
      grid-area: state;
      font-size: 12px;
    }

    .empty {
      position: absolute;
      inset: 0 0 28px 48px;
      display: grid;
      place-items: center;
      padding: 16px;
      color: var(--ink-2);
      text-align: center;
    }

    /* Loading: quiet shapes where the chart will be. */
    .skeleton {
      position: relative;
      flex: 1;
      overflow: hidden;
      border-radius: 16px;
    }
    .sk-band {
      position: absolute;
      left: 0;
      right: 0;
      border-radius: 10px;
      background: var(--line);
      opacity: 0.45;
    }
    .sk-band.one {
      top: 8%;
      height: 26%;
    }
    .sk-band.two {
      top: 38%;
      height: 50%;
      opacity: 0.25;
    }
    .sk-line {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
    }
    .sk-line path {
      fill: none;
      stroke: var(--line-strong);
      stroke-width: 1.4;
      vector-effect: non-scaling-stroke;
    }
    @media (prefers-reduced-motion: no-preference) {
      .skeleton {
        animation: pulse 1.4s ease-in-out infinite;
      }
      @keyframes pulse {
        50% {
          opacity: 0.55;
        }
      }
    }

    .frame[hidden] {
      display: none;
    }
    .table-view {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .table-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 4px 16px;
    }
    .filter {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-height: 32px;
      font-size: 14px;
      font-weight: 600;
      color: var(--ink-2);
      cursor: pointer;
    }
    .filter input {
      width: 18px;
      height: 18px;
      margin: 0;
      accent-color: var(--ink);
    }
    .filter .count {
      font-weight: 400;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }
    .link-button {
      min-height: 32px;
      padding: 0 4px;
      border: 0;
      background: none;
      color: var(--ink-2);
      font: inherit;
      font-size: 14px;
      font-weight: 600;
      text-decoration: underline;
      text-underline-offset: 4px;
      cursor: pointer;
    }
    .link-button:hover {
      color: var(--ink);
    }
    .table-wrap {
      flex: 1;
      min-height: 0;
      overflow: auto;
      overscroll-behavior: contain;
      border-radius: 14px;
      box-shadow: var(--press-soft);
    }
    .table-wrap:focus-visible {
      outline: 2px solid var(--signal);
      outline-offset: 3px;
    }
    table {
      width: 100%;
      border-collapse: separate;
      border-spacing: 0;
      font-size: 14px;
    }
    th,
    td {
      padding: 9px 14px;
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
    .col-head {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-family: var(--font-sans);
      font-size: 13px;
      font-weight: 600;
      letter-spacing: 0;
      color: var(--ink);
    }
    .col-head line {
      stroke-width: 2.25;
      stroke-linecap: round;
    }
    /* The time column stays put while wide tables scroll sideways. */
    tbody th {
      position: sticky;
      left: 0;
      background: var(--paper);
      font-weight: 500;
      color: var(--ink-2);
      font-variant-numeric: tabular-nums;
    }
    thead th:first-child {
      left: 0;
      z-index: 2;
    }
    tr.day-start > * {
      border-top: 1px solid var(--line-strong);
    }
    tbody tr:hover > * {
      background: color-mix(in srgb, var(--ink) 4%, var(--paper));
    }
    .value {
      display: inline-block;
      min-width: 7ch;
      font-variant-numeric: tabular-nums;
    }
    td .state {
      margin-left: 6px;
      font-size: 12px;
    }
    /* In range is the usual case, so it's quieter; out of range stands out. */
    td:not(.out) .state {
      opacity: 0.7;
    }
    td.out .value {
      font-weight: 600;
    }
    td.none {
      padding: 32px 14px;
      color: var(--ink-2);
      text-align: center;
      white-space: normal;
    }
    .muted {
      color: var(--muted);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HistoryChart {
  readonly series = input.required<ChartSeries[]>();
  /** Window start and end (unix ms) and bucket width. */
  readonly from = input.required<number>();
  readonly to = input.required<number>();
  readonly bucketMs = input.required<number>();
  readonly range = input.required<HistoryRange>();
  readonly info = input.required<HistoryMetricInfo>();
  readonly unit = input<TemperatureUnit>('F');
  /** The household's UTC offset in minutes, for time labels. */
  readonly tz = input(0);
  readonly loading = input(false);
  /** A one-sentence summary for screen readers. */
  readonly label = input('');
  readonly emptyText = input('No history for this period yet.');
  /** Show the numbers as a table instead of the chart (the page owns the switch). */
  readonly asTable = input(false);

  /** Space for the value axis, and to the right of the plot for the room labels. */
  protected readonly Y_AXIS_WIDE = 48;
  protected readonly RIGHT_WIDE = 112;
  protected readonly TOP = 26;
  protected readonly BOTTOM = 28;
  protected readonly uid = `hc${nextId++}`;
  protected readonly hintId = `${this.uid}-hint`;

  private readonly destroyRef = inject(DestroyRef);
  private readonly frame = viewChild<ElementRef<HTMLElement>>('frame');
  private readonly scroller = viewChild<ElementRef<HTMLElement>>('scroll');
  private readonly reveal = viewChild<ElementRef<SVGRectElement>>('reveal');
  private readonly endLabelGroup = viewChild<ElementRef<SVGGElement>>('endLabelGroup');
  private readonly yAxis = viewChild<ElementRef<SVGSVGElement>>('yAxis');
  private readonly width = signal(720);
  protected readonly frameHeight = signal(0);
  /** Table: only the times at least one room was out of range. */
  protected readonly onlyOut = signal(false);
  /** Crosshair position, as an index into the time grid. */
  private readonly index = signal<number | null>(null);
  protected readonly announcement = signal('');

  private readonly narrow = computed(() => this.width() < 600);
  /** Phones: a slimmer axis, and room labels sit inside the plot at each line's end. */
  protected get Y_AXIS(): number {
    return this.narrow() ? 38 : this.Y_AXIS_WIDE;
  }
  protected get RIGHT(): number {
    return this.narrow() ? 6 : this.RIGHT_WIDE;
  }
  protected readonly labelsInside = computed(() => this.narrow());
  /** Shorter on short screens, so the whole card fits in one view. */
  private readonly viewportHeight = signal(typeof window === 'undefined' ? 900 : window.innerHeight);
  protected readonly height = computed(() => (this.narrow() ? 250 : Math.max(220, Math.min(300, this.viewportHeight() - 590))));
  private readonly count = computed(() => Math.max(1, Math.round((this.to() - this.from()) / this.bucketMs())));
  /** On phones, 30 days gets a wider plot that scrolls sideways (about 6px per bucket). */
  protected readonly scrolls = computed(() => this.narrow() && this.range() === '30d');
  protected readonly plotWidth = computed(() => {
    const available = Math.max(200, this.width() - this.Y_AXIS - this.RIGHT);
    return this.scrolls() ? Math.max(available, this.count() * 6) : available;
  });

  protected readonly unitLabel = computed(() => displayUnit(this.info(), this.unit()));
  protected readonly empty = computed(() => !this.loading() && this.series().every((s) => !s.buckets.length));

  private readonly display = (v: number) => toDisplay(this.info(), v, this.unit());

  /** Value range shown: the data, stretched to include the nearest zone edge on each side. */
  private readonly domain = computed(() => {
    const info = this.info();
    let lo = Infinity;
    let hi = -Infinity;
    for (const s of this.series())
      for (const b of s.buckets) {
        lo = Math.min(lo, b.min);
        hi = Math.max(hi, b.max);
      }
    const good = info.scale.zones.find((z) => z.tone === 'good')!;
    if (!Number.isFinite(lo)) {
      lo = good.from;
      hi = good.to;
    }
    const edges = info.scale.zones.flatMap((z) => [z.from, z.to]);
    const above = edges.filter((e) => e >= hi).sort((a, b) => a - b)[0];
    const below = edges.filter((e) => e <= lo).sort((a, b) => b - a)[0];
    const span = hi - lo || 1;
    // Show the next zone if it's close, so the band above or below is visible.
    if (above !== undefined && above - hi < span * 0.6) hi = above;
    if (below !== undefined && lo - below < span * 0.6) lo = below;
    const pad = (hi - lo) * 0.06;
    lo = Math.max(info.scale.min, lo - pad);
    hi = Math.min(info.scale.max, hi + pad);
    const [dLo, dHi] = [this.display(lo), this.display(hi)];
    const step = niceStep((dHi - dLo) / (this.narrow() ? 4 : 5));
    return { lo: Math.floor(dLo / step) * step, hi: Math.ceil(dHi / step) * step, step };
  });

  private y(displayValue: number): number {
    const { lo, hi } = this.domain();
    const h = this.height();
    return this.TOP + (1 - (displayValue - lo) / (hi - lo)) * (h - this.TOP - this.BOTTOM);
  }

  private x(t: number): number {
    return ((t - this.from()) / (this.to() - this.from())) * this.plotWidth();
  }

  protected readonly yTicks = computed(() => {
    const { lo, hi, step } = this.domain();
    const decimals = step < 1 ? 1 : 0;
    const ticks: { value: number; y: number; label: string }[] = [];
    for (let v = lo; v <= hi + step / 2; v += step) {
      ticks.push({ value: v, y: this.y(v), label: v.toLocaleString('en-US', { maximumFractionDigits: decimals }) });
    }
    return ticks;
  });

  protected readonly xTicks = computed(() => {
    const range = this.range();
    const tzMs = this.tz() * 60_000;
    const HOUR = 3_600_000;
    const every = range === '24h' ? (this.narrow() ? 6 : 3) * HOUR : range === '7d' ? 24 * HOUR : (this.scrolls() ? 2 : this.narrow() ? 7 : 3) * 24 * HOUR;
    const first = Math.ceil((this.from() + tzMs) / every) * every - tzMs;
    const ticks: { t: number; x: number; label: string }[] = [];
    for (let t = first; t < this.to(); t += every) {
      ticks.push({ t, x: this.x(t), label: this.tickLabel(t, range) });
    }
    return ticks;
  });

  private tickLabel(t: number, range: HistoryRange): string {
    const d = new Date(t + this.tz() * 60_000);
    if (range === '24h') {
      const h = d.getUTCHours();
      return h === 0 ? WEEKDAYS[d.getUTCDay()] : h === 12 ? 'noon' : h < 12 ? `${h}am` : `${h - 12}pm`;
    }
    if (range === '7d') return WEEKDAYS[d.getUTCDay()];
    return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
  }

  protected readonly zoneBands = computed(() => {
    const { lo, hi } = this.domain();
    return this.info()
      .scale.zones.map((z, i) => {
        const zLo = Math.max(lo, this.display(z.from));
        const zHi = Math.min(hi, this.display(z.to));
        const top = this.y(i === this.info().scale.zones.length - 1 ? hi : zHi);
        const bottom = this.y(i === 0 ? lo : zLo);
        return { key: i, tone: z.tone, swatch: z.swatch ?? null, status: z.status, y: top, height: bottom - top };
      })
      .filter((z) => z.height > 0.5);
  });

  /** Line and band paths per room, broken where readings are missing. */
  protected readonly paths = computed(() => {
    const gap = this.bucketMs() * 1.5;
    const half = this.bucketMs() / 2;
    return this.series().map((s) => {
      const runs: HistoryBucket[][] = [];
      for (const b of s.buckets) {
        const run = runs[runs.length - 1];
        if (run && b.t - run[run.length - 1].t <= gap) run.push(b);
        else runs.push([b]);
      }
      const pt = (b: HistoryBucket, v: number) => `${this.x(b.t + half).toFixed(1)} ${this.y(this.display(v)).toFixed(1)}`;
      const line = runs.map((run) => 'M' + run.map((b) => pt(b, b.rolling)).join(' L')).join(' ');
      const band = runs
        .map(
          (run) =>
            'M' +
            run.map((b) => pt(b, b.max)).join(' L') +
            ' L' +
            [...run]
              .reverse()
              .map((b) => pt(b, b.min))
              .join(' L') +
            ' Z',
        )
        .join(' ');
      return { id: s.id, index: s.index, line, band, dash: SERIES_DASH[s.index] };
    });
  });

  /** Room names at their line ends, nudged apart so they never overlap. */
  protected readonly endLabels = computed(() => {
    const half = this.bucketMs() / 2;
    const labels = this.series()
      .filter((s) => s.buckets.length)
      .map((s) => {
        const last = s.buckets[s.buckets.length - 1];
        return {
          id: s.id,
          index: s.index,
          name: s.name,
          dash: SERIES_DASH[s.index],
          x: this.x(last.t + half) + (this.labelsInside() ? 0 : 8),
          y: this.y(this.display(last.rolling)),
        };
      })
      .sort((a, b) => a.y - b.y);
    const minGap = this.labelsInside() ? 15 : 16;
    const top = this.TOP + (this.labelsInside() ? 18 : 6);
    const bottom = this.height() - this.BOTTOM - 6;
    for (let i = 1; i < labels.length; i++) labels[i].y = Math.max(labels[i].y, labels[i - 1].y + minGap);
    const overflow = labels.length ? labels[labels.length - 1].y - bottom : 0;
    if (overflow > 0) for (const l of labels) l.y -= overflow;
    for (const l of labels) l.y = Math.max(top, l.y);
    return labels;
  });

  /** Buckets by start time, per room, for the crosshair and table. */
  private readonly lookup = computed(() => this.series().map((s) => new Map(s.buckets.map((b) => [b.t, b]))));

  private bucketAt(i: number): number {
    return this.from() + i * this.bucketMs();
  }

  protected readonly active = computed(() => {
    const i = this.index();
    if (i === null || this.loading()) return null;
    const t = this.bucketAt(i);
    const x = this.x(t + this.bucketMs() / 2);
    const info = this.info();
    const points = this.series()
      .map((s, k) => {
        const b = this.lookup()[k]?.get(t);
        if (!b) return null;
        const zone = zoneAt(info.scale.zones, b.avg);
        return {
          id: s.id,
          index: s.index,
          name: s.name,
          dash: SERIES_DASH[s.index],
          y: this.y(this.display(b.rolling)),
          value: formatValue(info, b.avg, this.unit()),
          tone: zone.tone as Tone,
          status: zone.status,
        };
      })
      .filter((p) => p !== null);
    return { x, t, time: this.timeLabel(t), points, flip: x > this.plotWidth() * 0.55 };
  });

  /** "Mon 3:05pm", "Mon Nov 23, 4pm–8pm". */
  private timeLabel(t: number): string {
    const d = new Date(t + this.tz() * 60_000);
    const day = `${WEEKDAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
    const clock = (date: Date) => {
      const h = date.getUTCHours();
      const m = date.getUTCMinutes();
      const suffix = h < 12 ? 'am' : 'pm';
      const h12 = h % 12 === 0 ? 12 : h % 12;
      return m ? `${h12}:${String(m).padStart(2, '0')}${suffix}` : `${h12}${suffix}`;
    };
    if (this.range() === '24h') return `${day}, ${clock(d)}`;
    const end = new Date(d.getTime() + this.bucketMs());
    return `${day}, ${clock(d)}–${clock(end)}`;
  }

  /** Newest first: the latest readings are what people look for first. */
  protected readonly tableRows = computed(() => {
    const info = this.info();
    const tzMs = this.tz() * 60_000;
    const times = new Set<number>();
    for (const s of this.series()) for (const b of s.buckets) times.add(b.t);
    const sorted = [...times].sort((a, b) => b - a);
    return sorted.map((t, i) => {
      const day = Math.floor((t + tzMs) / 86_400_000);
      const prevDay = i ? Math.floor((sorted[i - 1] + tzMs) / 86_400_000) : day;
      const cells = this.lookup().map((m) => {
        const b = m.get(t);
        if (!b) return null;
        const zone = zoneAt(info.scale.zones, b.avg);
        return { value: formatValue(info, b.avg, this.unit()), raw: b.avg, tone: zone.tone, status: zone.status };
      });
      return { t, time: this.timeLabel(t), dayStart: i > 0 && day !== prevDay, cells, out: cells.some((c) => c && c.tone !== 'good') };
    });
  });

  protected readonly outCount = computed(() => this.tableRows().filter((r) => r.out).length);
  protected readonly shownRows = computed(() => (this.onlyOut() ? this.tableRows().filter((r) => r.out) : this.tableRows()));

  protected dashOf(index: number): string {
    return SERIES_DASH[index];
  }

  /** The table as a CSV file: one row per time, a value and zone column per room. */
  protected downloadCsv(): void {
    const info = this.info();
    const unit = displayUnit(info, this.unit());
    const quote = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const header = ['time (ISO)', ...this.series().flatMap((s) => [`${s.name} (${unit})`, `${s.name} zone`])];
    const lines = [...this.tableRows()].reverse().map((r) => [
      new Date(r.t).toISOString(),
      ...r.cells.flatMap((c) => (c ? [String(+this.display(c.raw).toFixed(info.decimals + 1)), c.status] : ['', ''])),
    ]);
    const csv = [header, ...lines].map((l) => l.map(quote).join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `vane-${info.id}-${this.range()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  constructor() {
    // New data (another reading, range or set of rooms): the lines redraw from left to
    // right, the value axis fades to its new numbers and the room names arrive last.
    let tween: gsap.core.Timeline | undefined;
    afterRenderEffect(() => {
      this.series();
      this.info();
      this.range();
      // Coming back from the table replays it too.
      if (this.asTable()) return;
      const rect = this.reveal()?.nativeElement;
      if (!rect || prefersReducedMotion()) return;
      // Width is read untracked: resizing the window shouldn't replay the animation.
      const full = untracked(() => this.plotWidth()) + this.RIGHT + 8;
      const labels = this.endLabelGroup()?.nativeElement;
      const ticks = this.yAxis()?.nativeElement.querySelectorAll('text');
      tween?.kill();
      tween = gsap
        .timeline({ defaults: { overwrite: true } })
        .fromTo(rect, { attr: { width: 0 } }, { attr: { width: full }, duration: 0.9, ease: 'power2.inOut' })
        .fromTo(ticks ?? [], { opacity: 0 }, { opacity: 1, duration: 0.4, ease: 'power1.out', clearProps: 'opacity' }, 0)
        .fromTo(labels ?? [], { opacity: 0 }, { opacity: 1, duration: 0.35, clearProps: 'opacity' }, 0.65);
    });
    this.destroyRef.onDestroy(() => tween?.kill());

    // A scrolling chart opens at its newest end: what people want to see first.
    afterRenderEffect(() => {
      const el = this.scroller()?.nativeElement;
      if (!el || !this.scrolls() || this.loading()) return;
      this.series();
      el.scrollLeft = el.scrollWidth;
    });

    afterNextRender(() => {
      const el = this.frame()?.nativeElement;
      if (!el || typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver(([entry]) => {
        this.width.set(Math.round(entry.contentRect.width));
        // Remember the chart's height (it's hidden, height 0, while the table shows).
        if (entry.contentRect.height) this.frameHeight.set(Math.round(entry.contentRect.height));
        this.viewportHeight.set(window.innerHeight);
      });
      ro.observe(el);
      this.destroyRef.onDestroy(() => ro.disconnect());
    });
  }

  protected onPointer(event: PointerEvent): void {
    const svg = event.currentTarget as SVGSVGElement;
    const x = event.clientX - svg.getBoundingClientRect().left;
    if (x < 0 || x > this.plotWidth()) return;
    this.index.set(Math.min(this.count() - 1, Math.max(0, Math.floor((x / this.plotWidth()) * this.count()))));
  }

  protected onLeave(event: PointerEvent): void {
    // Keep the crosshair after a tap, so touch users can read it.
    if (event.pointerType === 'mouse' && document.activeElement !== event.currentTarget) this.index.set(null);
  }

  protected onFocus(): void {
    if (this.index() === null) this.moveTo(this.lastIndexWithData());
  }

  protected onBlur(): void {
    this.index.set(null);
  }

  protected onKey(event: KeyboardEvent): void {
    const i = this.index() ?? this.lastIndexWithData();
    const last = this.count() - 1;
    const page = Math.max(1, Math.round(this.count() / 12));
    const next: Record<string, number> = {
      ArrowLeft: i - 1,
      ArrowRight: i + 1,
      PageUp: i - page,
      PageDown: i + page,
      Home: 0,
      End: last,
    };
    if (!(event.key in next)) return;
    event.preventDefault();
    this.moveTo(Math.min(last, Math.max(0, next[event.key])));
  }

  private moveTo(i: number): void {
    this.index.set(i);
    const a = this.active();
    if (!a) return;
    const rooms = a.points.map((p) => `${p.name} ${p.value}, ${p.status}`).join('. ');
    this.announcement.set(`${a.time}. ${rooms || 'No readings'}.`);
  }

  private lastIndexWithData(): number {
    let latest = this.from();
    for (const s of this.series()) if (s.buckets.length) latest = Math.max(latest, s.buckets[s.buckets.length - 1].t);
    return Math.min(this.count() - 1, Math.round((latest - this.from()) / this.bucketMs()));
  }
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 1, 2, 2.5 or 5 times a power of ten, at least `raw`. */
function niceStep(raw: number): number {
  const power = 10 ** Math.floor(Math.log10(raw || 1));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * power >= raw) return m * power;
  return 10 * power;
}

function zoneAt(zones: Zone[], value: number): Zone {
  if (value < zones[0].from) return zones[0];
  return zones.find((z) => value >= z.from && value < z.to) ?? zones[zones.length - 1];
}
