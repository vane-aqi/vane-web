import { HistoryMetricInfo } from './history-metrics';
import { HistoryRange, HistoryRoom, HistorySummary, Zone } from './models';

/**
 * Plain-language sentences for the History page, written for people who aren't
 * data experts: the headline answers "is it OK, and when isn't it?" before any chart.
 */

const PERIOD: Record<HistoryRange, string> = { '24h': 'the past day', '7d': 'the week', '30d': 'the month' };
const PERIOD_SHORT: Record<HistoryRange, string> = { '24h': 'yesterday', '7d': 'last week', '30d': 'last month' };

/** "3am", "noon", "6pm", "midnight". */
export function formatHour(hour: number): string {
  if (hour === 0) return 'midnight';
  if (hour === 12) return 'noon';
  return hour < 12 ? `${hour}am` : `${hour - 12}pm`;
}

/** "a few minutes ago", "3 hours ago", "2 days ago". */
export function timeAgo(then: number, now: number): string {
  const minutes = Math.round((now - then) / 60_000);
  if (minutes < 10) return 'a few minutes ago';
  if (minutes < 90) return `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} hours ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** What the good zone is called in a sentence: "healthy", "comfortable", "normal", "safe". */
function healthyWord(info: HistoryMetricInfo): string {
  const good = info.scale.zones.find((z) => z.tone === 'good');
  if (!good || good.status === 'Good') return 'healthy';
  return good.status.toLowerCase();
}

/**
 * "Your bedroom's CO₂" for plain room names; "In Jessie's room, CO₂" when lowercasing
 * the name could mangle it (capitals inside, possessives).
 */
function subject(roomName: string, info: HistoryMetricInfo): { lead: string; mid: boolean } {
  if (/^[A-Z]?[a-z]+( [a-z]+)*$/.test(roomName)) {
    return { lead: `Your ${roomName.toLowerCase()}'s ${info.noun}`, mid: false };
  }
  return { lead: `In ${roomName}, ${info.noun}`, mid: true };
}

/** The zone a value sits in, with its copy. */
function zoneAt(info: HistoryMetricInfo, value: number): Zone {
  const zones = info.scale.zones;
  if (value < zones[0].from) return zones[0];
  return zones.find((z) => value >= z.from && value < z.to) ?? zones[zones.length - 1];
}

export interface Headline {
  /** One or two sentences. */
  text: string;
  /**
   * What to do about it: the zone's advice from metric-definitions.ts when the room
   * spends real time out of range, otherwise a plain all-clear. Always present, so
   * the page keeps its shape as the reading changes.
   */
  advice: string;
}

/**
 * The headline for one room, e.g.
 *   "Your bedroom's CO₂ was healthy 81% of the week. It gets stuffiest around 2am."
 *   "Your kitchen's fine particles were healthy 82% of the month. They spike around 6pm."
 */
export function headline(
  summary: HistorySummary,
  info: HistoryMetricInfo,
  room: Pick<HistoryRoom, 'name' | 'lastReadingAt'>,
  now: number,
): Headline {
  const period = PERIOD[summary.range];
  const verb = info.plural ? 'were' : 'was';

  if (!summary.readings) {
    const last = room.lastReadingAt ? ` Its monitor last reported ${timeAgo(room.lastReadingAt, now)}.` : '';
    return {
      text: `No ${info.noun} readings from ${room.name} in ${period}.${last}`,
      advice: 'Check that its monitor is plugged in and on Wi-Fi.',
    };
  }

  const { lead } = subject(room.name, info);
  const pct = Math.round(summary.zones.good * 100);
  const healthy = healthyWord(info);
  const first =
    pct >= 100
      ? `${lead} ${verb} ${healthy} the whole time.`
      : pct <= 0
        ? `${lead} ${verb} never ${healthy} in ${period}.`
        : `${lead} ${verb} ${healthy} ${pct}% of ${period}.`;

  if (summary.worstHour === null || summary.worstHourAvg === null || pct >= 100) {
    return { text: first, advice: 'Nothing to change. Keep doing what you are doing.' };
  }

  const zone = zoneAt(info, summary.worstHourAvg);
  const good = info.scale.zones.find((z) => z.tone === 'good');
  const low = good ? summary.worstHourAvg < good.from : false;
  const second = `${low ? info.low : info.high} ${formatHour(summary.worstHour)}.`;
  // Advice only when it's out of range for a real share of the time.
  const advice =
    pct < 85 && zone.tone !== 'good' && zone.advice ? zone.advice : 'Nothing urgent. It was only out of range now and then.';
  return { text: `${first} ${second}`, advice };
}

export interface Change {
  /** ↑ / ↓ for the direction the average moved, '' when it barely moved. */
  arrow: '↑' | '↓' | '';
  /** "4%" change in the average. */
  pct: string;
  /** Judged by time spent in the healthy zone, so up isn't automatically bad. */
  word: 'better' | 'worse' | 'about the same';
  /** "than last week" */
  against: string;
}

/** How this period compares with the one before, or null when there's nothing to compare with. */
export function compare(summary: HistorySummary): Change | null {
  if (!summary.previous || summary.avg === null || !summary.previous.avg) return null;
  const delta = (summary.avg - summary.previous.avg) / Math.abs(summary.previous.avg);
  const goodDelta = summary.zones.good - summary.previous.good;
  return {
    arrow: Math.abs(delta) < 0.005 ? '' : delta > 0 ? '↑' : '↓',
    pct: `${Math.abs(delta * 100) < 10 ? Math.abs(delta * 100).toFixed(1).replace(/\.0$/, '') : Math.round(Math.abs(delta * 100))}%`,
    word: Math.abs(goodDelta) < 0.02 ? 'about the same' : goodDelta > 0 ? 'better' : 'worse',
    against: `than ${PERIOD_SHORT[summary.range]}`,
  };
}
