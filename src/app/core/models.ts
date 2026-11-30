/** How healthy a value is. Drives every color and label in the UI. */
export type Tone = 'good' | 'watch' | 'alert';

export type MetricId = 'co2' | 'pm25' | 'pm10' | 'temperature' | 'humidity' | 'pressure' | 'gases';
export type GasId = 'co' | 'isoprene' | 'ethane';
export type TemperatureUnit = 'F' | 'C';
export type ConnectionState = 'disconnected' | 'connecting' | 'connected';
export type DataSource = 'sample' | 'mock' | 'live';

export type IconName =
  | 'co2'
  | 'temperature'
  | 'humidity'
  | 'pressure'
  | 'gases'
  | 'particles'
  | 'arrow-right'
  | 'arrow-left'
  | 'device'
  | 'bulb'
  | 'mail'
  | 'check'
  | 'sun'
  | 'moon';

/**
 * One raw reading from a monitor. Every sensor is optional: a monitor only
 * reports what it has (the current hardware sends temperature, humidity,
 * PM2.5 and PM10), and the app shows exactly those readings.
 */
export interface SensorSnapshot {
  co2Ppm?: number;
  temperatureC?: number;
  humidityPct?: number;
  pressureHpa?: number;
  /** Fine particles, µg/m³. */
  pm25?: number;
  /** Coarse particles, µg/m³. */
  pm10?: number;
  coPpm?: number;
  isoprenePpb?: number;
  ethanePpb?: number;
  takenAt: Date;
}

/**
 * Optional color for a zone on its scale, used instead of the status tone.
 * Temperature uses these so cold reads blue and hot reads red, as people expect.
 */
export type Swatch = 'cold' | 'comfort' | 'hot';

/** A band on a scale, with what to tell the user when a value falls in it. */
export interface Zone {
  from: number;
  to: number;
  tone: Tone;
  status: string;
  advice: string;
  swatch?: Swatch;
}

export interface Scale {
  min: number;
  max: number;
  zones: Zone[];
}

/** A zone expressed as a slice of the scale, ready for drawing. */
export interface Segment {
  startPct: number;
  widthPct: number;
  tone: Tone;
  swatch?: Swatch;
}

export interface MetricDefinition {
  id: MetricId;
  label: string;
  shortLabel: string;
  unit: string;
  decimals: number;
  icon: IconName;
  summary: string;
  about: string;
  whyItMatters: string;
  healthyRange: string;
  scale: Scale;
  read: (snapshot: SensorSnapshot) => number | undefined;
}

export interface GasDefinition {
  id: GasId;
  name: string;
  unit: string;
  about: string;
  typical: string;
  scale: Scale;
  read: (snapshot: SensorSnapshot) => number | undefined;
}

/** A value after it has been checked against its scale and formatted. */
interface Evaluated {
  value: number;
  display: string;
  unit: string;
  tone: Tone;
  status: string;
  advice: string;
  markerPct: number;
  segments: Segment[];
}

export interface GasReading extends Evaluated {
  def: GasDefinition;
}

export interface Reading extends Evaluated {
  id: MetricId;
  def: MetricDefinition;
  scaleMin: string;
  scaleMax: string;
  /** Where one zone ends and the next begins, as a position on the scale plus a display label. */
  bounds: { pct: number; label: string }[];
  healthy: string;
  gases: GasReading[];
}

export interface OverallHealth {
  label: 'Good' | 'Fair' | 'Poor';
  tone: Tone;
  counts: Record<Tone, number>;
}

/** One physical monitor as the sensor source reports it. */
export interface MonitorFeed {
  id: string;
  /** The room it lives in, e.g. "Bedroom". */
  name: string;
  online: boolean;
  /** Latest reading, or null if it has never reported or is offline. */
  snapshot: SensorSnapshot | null;
  /** True for made-up data (sample rooms, or the bridge's mock monitors). */
  simulated?: boolean;
  /** The serial port it's plugged into, when it comes from the bridge. */
  portPath?: string;
  /** The room its history is kept under (the bridge's room id). Defaults to `id`. */
  roomId?: string;
}

/** A serial port the bridge can see, for the "connect a monitor" flow. */
export interface SerialPortInfo {
  path: string;
  manufacturer: string | null;
  inUse: boolean;
}

export interface ConnectRequest {
  portPath: string;
  /** The room it's going in, e.g. "Bedroom". */
  name: string;
}

/** A monitor after its readings have been evaluated. What the screens use. */
export interface Monitor {
  id: string;
  /** Which room's history this monitor feeds (see HistorySource). */
  roomId: string;
  name: string;
  online: boolean;
  takenAt: Date | null;
  readings: Reading[];
  /** Null when there are no readings (offline). */
  overall: OverallHealth | null;
  /** Readings that need something done, most urgent first. */
  actions: Reading[];
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

/** Every series history is kept for: the six main readings plus each gas. */
export type HistoryMetric = 'co2' | 'pm25' | 'pm10' | 'temperature' | 'humidity' | 'pressure' | 'co' | 'isoprene' | 'ethane';
export type HistoryRange = '24h' | '7d' | '30d';

/** Where history comes from: generated in the browser, or the bridge's database. */
export type HistoryOrigin = 'browser' | 'bridge';

/** A room with history. History belongs to the room, so it survives renames. */
export interface HistoryRoom {
  id: string;
  name: string;
  /** Earlier names, oldest first; renamedAt is when it stopped being called that (unix ms). */
  formerNames: { name: string; renamedAt: number }[];
  /** When its monitor last reported (unix ms), or null if never. */
  lastReadingAt: number | null;
}

/** One time bucket. Values are in SensorSnapshot units (°C, %, µg/m³, ppm, ppb, hPa). */
export interface HistoryBucket {
  /** Bucket start, unix ms. */
  t: number;
  avg: number;
  min: number;
  max: number;
  /** Average of this bucket and the 5 before it. */
  rolling: number;
  /** Readings in the bucket. */
  n: number;
}

export interface RoomSeries {
  room: string;
  buckets: HistoryBucket[];
}

export interface HistorySeries {
  metric: HistoryMetric;
  range: HistoryRange;
  bucketMs: number;
  /** Window start (inclusive) and end (exclusive), unix ms. */
  from: number;
  to: number;
  rooms: RoomSeries[];
  /** True when the history is made up (sample or seeded), not from real monitors. */
  simulated: boolean;
}

export interface PatternCell {
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
  /** 0–23, local time. */
  hour: number;
  avg: number;
  n: number;
}

export interface DailyPattern {
  metric: HistoryMetric;
  room: string;
  days: number;
  cells: PatternCell[];
  simulated: boolean;
}

export interface HistorySummary {
  metric: HistoryMetric;
  room: string;
  range: HistoryRange;
  /** Readings in the period. 0 means no history for it. */
  readings: number;
  avg: number | null;
  /** Share of the period in each zone, 0–1. */
  zones: Record<Tone, number>;
  /** Local hour with the highest average. */
  peakHour: number | null;
  /** Local hour most often out of range (unhealthy counts double), or null if always healthy. */
  worstHour: number | null;
  /** Average at the worst hour, to tell "too high" from "too low". */
  worstHourAvg: number | null;
  /** The period before, for comparison. Null when there's no history that far back. */
  previous: { avg: number; good: number } | null;
  simulated: boolean;
}

export interface SeriesQuery {
  metric: HistoryMetric;
  rooms: string[];
  range: HistoryRange;
  /** Offset from UTC in minutes, east positive. */
  tz: number;
}

export interface PatternQuery {
  metric: HistoryMetric;
  room: string;
  days: number;
  tz: number;
}

export interface SummaryQuery {
  metric: HistoryMetric;
  room: string;
  range: HistoryRange;
  tz: number;
}
