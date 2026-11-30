/**
 * Simulated history for the sample rooms, shared by the browser
 * (sample-history-source.ts) and the bridge's database seed (bridge/seed.js),
 * so the live site and a seeded bridge show the same numbers.
 *
 * Every value is a pure function of (room, metric, time, time zone): there is no
 * running random generator, so any window can be generated on its own and the
 * same timestamp always gives the same reading. Randomness comes from hashing
 * the room, the metric and the time, which makes it reproducible.
 *
 * The rooms follow believable household patterns:
 *   Bedroom      CO₂ climbs overnight with the door shut, airs out in the morning;
 *                humidity bumps with the morning shower
 *   Kitchen      PM2.5, CO and humidity spike at breakfast and (more) at dinner
 *   Living room  busier in the evening and at weekends; a weekly vacuum raises dust
 *   Office       occupied 9 to 5 on weekdays, cooler and empty at weekends
 * plus weather (pressure, slow temperature and humidity drift) shared by the home,
 * and noise.
 *
 * This file must stay free of imports and of TypeScript-only syntax (enums,
 * parameter properties, namespaces): Node runs it directly by stripping the types.
 */

export type HistoryMetricId = 'co2' | 'pm25' | 'pm10' | 'temperature' | 'humidity' | 'pressure' | 'co' | 'isoprene' | 'ethane';

export const HISTORY_METRIC_IDS: HistoryMetricId[] = [
  'co2',
  'pm25',
  'pm10',
  'temperature',
  'humidity',
  'pressure',
  'co',
  'isoprene',
  'ethane',
];

/** Readings are generated (and seeded) every 5 minutes. */
export const SAMPLE_INTERVAL_MS = 5 * 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export interface SampleHistoryRoom {
  id: string;
  name: string;
  /** Earlier names, newest last, with how long before "now" the room was renamed. */
  formerNames: { name: string; renamedAgoMs: number }[];
  /** The monitor stopped reporting this long before "now" (0 = still reporting). */
  quietForMs: number;
}

/** The sample rooms (same ids and names as sample-sensor-source.ts). */
export const SAMPLE_HISTORY_ROOMS: SampleHistoryRoom[] = [
  { id: 'living-room', name: 'Living room', formerNames: [], quietForMs: 0 },
  { id: 'bedroom', name: 'Bedroom', formerNames: [], quietForMs: 0 },
  { id: 'kitchen', name: 'Kitchen', formerNames: [], quietForMs: 0 },
  // Was "Study" until 12 days ago, and its monitor went quiet 2 days ago (it shows offline).
  { id: 'office', name: 'Office', formerNames: [{ name: 'Study', renamedAgoMs: 12 * DAY_MS }], quietForMs: 2 * DAY_MS },
];

/** Decimal places each metric is stored with. */
const DECIMALS: Record<HistoryMetricId, number> = {
  co2: 0,
  pm25: 1,
  pm10: 0,
  temperature: 1,
  humidity: 1,
  pressure: 1,
  co: 1,
  isoprene: 2,
  ethane: 2,
};

/** Times on the 5-minute grid from `from` (rounded up) to `to` (inclusive). */
export function sampleTimes(from: number, to: number): number[] {
  const times: number[] = [];
  for (let t = Math.ceil(from / SAMPLE_INTERVAL_MS) * SAMPLE_INTERVAL_MS; t <= to; t += SAMPLE_INTERVAL_MS) times.push(t);
  return times;
}

/** Whether a room has a reading at `t`, given the current time (rooms can go quiet). */
export function sampleRoomReports(roomId: string, t: number, now: number): boolean {
  const room = SAMPLE_HISTORY_ROOMS.find((r) => r.id === roomId);
  return !!room && t <= now - room.quietForMs;
}

/**
 * The simulated reading for a room at time `t` (unix ms), in SensorSnapshot units.
 * `tzOffsetMin` is the household's offset from UTC in minutes (east positive),
 * because daily routines follow local time. Unknown rooms give undefined.
 */
export function sampleValue(roomId: string, metric: HistoryMetricId, t: number, tzOffsetMin: number): number | undefined {
  const room = ROOMS[roomId];
  if (!room) return undefined;
  const local = t + tzOffsetMin * 60_000;
  const day = Math.floor(local / DAY_MS);
  const clock: Clock = {
    t,
    day,
    hour: (local - day * DAY_MS) / HOUR_MS,
    // 1970-01-01 was a Thursday (4).
    weekday: (((day + 4) % 7) + 7) % 7,
  };
  const value = room(metric, clock, `${roomId}:${metric}`);
  const factor = 10 ** DECIMALS[metric];
  return Math.round(Math.max(0, value) * factor) / factor;
}

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

interface Clock {
  t: number;
  /** Local day number since 1970-01-01. */
  day: number;
  /** Local hour of day, 0–24 with fractions. */
  hour: number;
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
}

type Room = (metric: HistoryMetricId, c: Clock, key: string) => number;

/** FNV-1a, then a final mix: a well-spread 32-bit hash of a string. */
function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** A reproducible random number in [0, 1) for a key. */
function rand(key: string): number {
  return hash(key) / 4294967296;
}

/** Smooth noise in [-1, 1]: random values at knots `period` ms apart, eased in between. */
function smooth(key: string, t: number, period: number): number {
  const x = t / period;
  const i = Math.floor(x);
  const f = x - i;
  const ease = f * f * (3 - 2 * f);
  const a = rand(`${key}#${i}`) * 2 - 1;
  const b = rand(`${key}#${i + 1}`) * 2 - 1;
  return a + (b - a) * ease;
}

/** Small reading-to-reading jitter in [-1, 1], one value per 5-minute slot. */
function jitter(key: string, t: number): number {
  return rand(`${key}~${Math.floor(t / SAMPLE_INTERVAL_MS)}`) * 2 - 1;
}

/** A bell-shaped bump around `center` (hours), `width` hours wide, wrapping past midnight. */
function bump(hour: number, center: number, width: number): number {
  let d = Math.abs(hour - center);
  if (d > 12) d = 24 - d;
  return Math.exp(-0.5 * (d / width) ** 2);
}

/** A per-day multiplier between lo and hi, so no two days look the same. */
function dayFactor(key: string, day: number, lo: number, hi: number): number {
  return lo + rand(`${key}@${day}`) * (hi - lo);
}

/** True on a share of days (e.g. the evenings nobody cooks). */
function someDays(key: string, day: number, share: number): boolean {
  return rand(`${key}?${day}`) < share;
}

const isWeekday = (c: Clock) => c.weekday >= 1 && c.weekday <= 5;

/** Weather shared by the whole home: pressure systems and slow drifts. */
function weatherPressure(t: number): number {
  return 1013 + 9 * smooth('weather:pressure', t, 2.6 * DAY_MS) + 4 * smooth('weather:pressure2', t, 0.9 * DAY_MS);
}
const weatherWarmth = (t: number) => 0.8 * smooth('weather:warmth', t, 3 * DAY_MS);
const weatherDamp = (t: number) => 6 * smooth('weather:damp', t, 2.2 * DAY_MS);

/** Gases and pressure that behave the same way in every room. */
function common(metric: HistoryMetricId, c: Clock, key: string, extraCo = 0, extraEthane = 0): number {
  switch (metric) {
    case 'pressure':
      return weatherPressure(c.t) + 0.3 * jitter(key, c.t);
    case 'co':
      return 0.6 + 0.3 * smooth(key, c.t, 6 * HOUR_MS) + 0.1 * jitter(key, c.t) + extraCo;
    case 'isoprene':
      return 0.45 + 0.15 * smooth(key, c.t, 4 * HOUR_MS) + 0.03 * jitter(key, c.t);
    case 'ethane':
      return 1.1 + 0.3 * smooth(key, c.t, 8 * HOUR_MS) + 0.05 * jitter(key, c.t) + extraEthane;
    default:
      return 0;
  }
}

// ---------------------------------------------------------------------------
// Rooms
// ---------------------------------------------------------------------------

const ROOMS: Record<string, Room> = {
  bedroom(metric, c, key) {
    // Asleep 23:00–07:00 with the door shut. `slept` is hours since bedtime.
    const night = c.hour >= 23 ? c.day : c.day - 1;
    const slept = c.hour >= 23 ? c.hour - 23 : c.hour < 7 ? c.hour + 1 : -1;
    // Some nights the window is left open and CO₂ barely builds.
    const windowOpen = someDays('bedroom:window', night, 0.2);
    const build = (windowOpen ? 300 : 860) * dayFactor('bedroom:co2', night, 0.75, 1.3);
    const sinceWake = c.hour >= 7 && c.hour < 11 ? c.hour - 7 : -1;
    const occupied = slept >= 0 ? 1 - Math.exp(-slept / 2.2) : sinceWake >= 0 ? (1 - Math.exp(-8 / 2.2)) * Math.exp(-sinceWake / 0.45) : 0;
    const shower = bump(c.hour, isWeekday(c) ? 7.2 : 9, 0.35) * dayFactor('bedroom:shower', c.day, 0.7, 1.2);

    switch (metric) {
      case 'co2':
        return 520 + build * occupied + 40 * smooth(key, c.t, 3 * HOUR_MS) + 12 * jitter(key, c.t);
      case 'pm25':
        return 4 + 5 * bump(c.hour, 7.6, 0.4) + 1.2 * smooth(key, c.t, 5 * HOUR_MS) + 0.4 * jitter(key, c.t);
      case 'pm10':
        return 12 + 22 * bump(c.hour, 7.6, 0.4) + 3 * smooth(key, c.t, 5 * HOUR_MS) + jitter(key, c.t);
      case 'temperature':
        // Cools overnight, heating comes on at 6.
        return 20.5 - 0.9 * bump(c.hour, 5, 2.5) + 0.8 * bump(c.hour, 8, 1.5) + weatherWarmth(c.t) + 0.08 * jitter(key, c.t);
      case 'humidity':
        return 43 + 14 * shower + 5 * occupied + weatherDamp(c.t) + 0.6 * jitter(key, c.t);
      default:
        return common(metric, c, key) + (metric === 'isoprene' ? 0.5 * occupied : 0);
    }
  },

  kitchen(metric, c, key) {
    // Breakfast every day; dinner on most evenings, and some dinners are a big fry-up.
    const breakfast = bump(c.hour, isWeekday(c) ? 7.5 : 9.2, 0.45) * dayFactor('kitchen:breakfast', c.day, 0.6, 1.2);
    const lunch = isWeekday(c) ? 0 : bump(c.hour, 12.8, 0.5) * 0.6;
    const cooksDinner = !someDays('kitchen:no-dinner', c.day, 0.15);
    const dinner = cooksDinner ? bump(c.hour, 18.8, 0.7) * dayFactor('kitchen:dinner', c.day, 0.6, 1.5) : 0;
    const cooking = breakfast + lunch + dinner;

    switch (metric) {
      case 'co2':
        return 470 + 260 * cooking + 30 * smooth(key, c.t, 4 * HOUR_MS) + 10 * jitter(key, c.t);
      case 'pm25':
        return 5 + 24 * breakfast + 10 * lunch + 42 * dinner + 1.5 * smooth(key, c.t, 5 * HOUR_MS) + 0.6 * jitter(key, c.t);
      case 'pm10':
        return 16 + 40 * breakfast + 18 * lunch + 70 * dinner + 4 * smooth(key, c.t, 5 * HOUR_MS) + 1.5 * jitter(key, c.t);
      case 'temperature':
        return 21.3 + 1.6 * cooking + weatherWarmth(c.t) + 0.1 * jitter(key, c.t);
      case 'humidity':
        return 47 + 9 * breakfast + 6 * lunch + 22 * dinner + weatherDamp(c.t) + 0.7 * jitter(key, c.t);
      default:
        // The gas stove adds carbon monoxide and ethane while it's on.
        return common(metric, c, key, 7 * dinner + 1.5 * breakfast, 1.6 * dinner);
    }
  },

  'living-room'(metric, c, key) {
    const weekend = !isWeekday(c);
    const evening = bump(c.hour, 20.5, 1.6);
    const daytime = weekend ? bump(c.hour, 14, 3) : 0;
    const people = evening + 0.8 * daytime;
    // A candle or the fire on some evenings.
    const candle = someDays('living:candle', c.day, 0.3) ? bump(c.hour, 21, 0.8) : 0;
    // The weekly vacuum, Saturday mid-morning.
    const vacuum = c.weekday === 6 ? bump(c.hour, 10.5, 0.4) : 0;

    switch (metric) {
      case 'co2':
        return 480 + 360 * people * dayFactor('living:co2', c.day, 0.8, 1.3) + 35 * smooth(key, c.t, 4 * HOUR_MS) + 12 * jitter(key, c.t);
      case 'pm25':
        return 6 + 14 * candle + 4 * vacuum + 1.5 * smooth(key, c.t, 6 * HOUR_MS) + 0.5 * jitter(key, c.t);
      case 'pm10':
        return 20 + 22 * candle + 110 * vacuum + 5 * smooth(key, c.t, 6 * HOUR_MS) + 1.5 * jitter(key, c.t);
      case 'temperature':
        return 20.6 + 1.4 * people + weatherWarmth(c.t) + 0.08 * jitter(key, c.t);
      case 'humidity':
        return 44 + 5 * people + weatherDamp(c.t) + 0.6 * jitter(key, c.t);
      default:
        return common(metric, c, key, 0.6 * candle);
    }
  },

  office(metric, c, key) {
    // Someone works here 9 to 5 on weekdays, with the door closed; out for lunch around 12:30.
    const working = isWeekday(c) ? (c.hour >= 9 && c.hour < 17 ? 1 - 0.7 * bump(c.hour, 12.6, 0.35) : 0) : 0;
    const ramp = isWeekday(c) && c.hour >= 9 && c.hour < 17 ? Math.min(1, (c.hour - 9) / 1.5) : 0;
    const airing = isWeekday(c) && c.hour >= 17 && c.hour < 19 ? Math.exp(-(c.hour - 17) / 0.4) : 0;
    const busy = working * ramp + airing;

    switch (metric) {
      case 'co2':
        return 450 + 620 * busy * dayFactor('office:co2', c.day, 0.8, 1.3) + 25 * smooth(key, c.t, 4 * HOUR_MS) + 10 * jitter(key, c.t);
      case 'pm25':
        return 5 + 2 * busy + 1.2 * smooth(key, c.t, 6 * HOUR_MS) + 0.4 * jitter(key, c.t);
      case 'pm10':
        return 14 + 8 * busy + 3 * smooth(key, c.t, 6 * HOUR_MS) + jitter(key, c.t);
      case 'temperature':
        // Heated on workdays, left cool otherwise.
        return (isWeekday(c) ? 20.1 + 2.1 * bump(c.hour, 13, 3.2) : 19.7) + weatherWarmth(c.t) + 0.08 * jitter(key, c.t);
      case 'humidity':
        return 37 + 3 * busy + weatherDamp(c.t) + 0.5 * jitter(key, c.t);
      default:
        return common(metric, c, key);
    }
  },
};
