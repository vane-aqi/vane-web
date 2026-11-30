import { cToF, formatNumber, withUnit } from './evaluate';
import { GAS_DEFINITIONS, METRIC_DEFINITIONS } from './metric-definitions';
import { HistoryMetric, MetricId, Scale, TemperatureUnit } from './models';

/** What the History page needs to know about each metric it can chart. */
export interface HistoryMetricInfo {
  id: HistoryMetric;
  /** "Carbon dioxide" */
  label: string;
  /** "CO₂", for the picker. */
  short: string;
  /** How a sentence names it: "CO₂", "fine particles", "temperature". */
  noun: string;
  /** "were" for plurals ("fine particles were"), otherwise "was". */
  plural: boolean;
  /** Unit as stored (SensorSnapshot units). */
  unit: string;
  decimals: number;
  /** Zones with their status and advice, from metric-definitions.ts. */
  scale: Scale;
  /** The reading page this belongs to (carbon monoxide lives under "gases"). */
  readingId: MetricId;
  /** How the headline describes the worst hour when values run high or low. */
  high: string;
  low: string;
}

const PHRASES: Record<HistoryMetric, { noun: string; plural: boolean; high: string; low: string }> = {
  co2: { noun: 'CO₂', plural: false, high: 'It gets stuffiest around', low: 'It is lowest around' },
  pm25: { noun: 'fine particles', plural: true, high: 'They spike around', low: 'They are lowest around' },
  pm10: { noun: 'dust', plural: false, high: 'It peaks around', low: 'It is lowest around' },
  temperature: { noun: 'temperature', plural: false, high: 'It is warmest around', low: 'It is coolest around' },
  humidity: { noun: 'humidity', plural: false, high: 'It is most humid around', low: 'It is driest around' },
  pressure: { noun: 'air pressure', plural: false, high: 'It is highest around', low: 'It is lowest around' },
  co: { noun: 'carbon monoxide', plural: false, high: 'It spikes around', low: 'It is lowest around' },
  isoprene: { noun: 'isoprene', plural: false, high: 'It peaks around', low: 'It is lowest around' },
  ethane: { noun: 'ethane', plural: false, high: 'It peaks around', low: 'It is lowest around' },
};

function fromReading(id: Exclude<HistoryMetric, 'co' | 'isoprene' | 'ethane'>): HistoryMetricInfo {
  const def = METRIC_DEFINITIONS.find((d) => d.id === id)!;
  return {
    id,
    label: def.label,
    short: def.shortLabel,
    unit: def.unit,
    decimals: def.decimals,
    scale: def.scale,
    readingId: id,
    ...PHRASES[id],
  };
}

function fromGas(id: 'co' | 'isoprene' | 'ethane', short: string): HistoryMetricInfo {
  const def = GAS_DEFINITIONS.find((d) => d.id === id)!;
  return {
    id,
    label: def.name,
    short,
    unit: def.unit,
    decimals: 1,
    scale: def.scale,
    readingId: 'gases',
    ...PHRASES[id],
  };
}

/**
 * The metrics the History page offers, in picker order. Isoprene and ethane are
 * recorded too but left out of the picker: they rarely leave their normal range,
 * and nine options would crowd it.
 */
export const HISTORY_METRICS: HistoryMetricInfo[] = [
  fromReading('co2'),
  fromReading('pm25'),
  fromReading('pm10'),
  fromReading('temperature'),
  fromReading('humidity'),
  fromReading('pressure'),
  fromGas('co', 'CO'),
];

export const ALL_HISTORY_METRICS: HistoryMetricInfo[] = [
  ...HISTORY_METRICS,
  fromGas('isoprene', 'Isoprene'),
  fromGas('ethane', 'Ethane'),
];

export function historyMetric(id: string | null | undefined): HistoryMetricInfo {
  return ALL_HISTORY_METRICS.find((m) => m.id === id) ?? HISTORY_METRICS[0];
}

/** The history series behind a reading page ("gases" shows carbon monoxide). */
export function historyMetricFor(readingId: MetricId): HistoryMetric {
  return readingId === 'gases' ? 'co' : readingId;
}

/** A stored value in the user's units: temperature follows the °F / °C setting. */
export function toDisplay(info: HistoryMetricInfo, value: number, temperatureUnit: TemperatureUnit): number {
  return info.id === 'temperature' && temperatureUnit === 'F' ? cToF(value) : value;
}

export function displayUnit(info: HistoryMetricInfo, temperatureUnit: TemperatureUnit): string {
  return info.id === 'temperature' ? `°${temperatureUnit}` : info.unit;
}

/** "670 ppm", "68°F", "7.8 µg/m³" */
export function formatValue(info: HistoryMetricInfo, value: number, temperatureUnit: TemperatureUnit): string {
  const decimals = info.id === 'temperature' && temperatureUnit === 'F' ? 0 : info.decimals;
  return withUnit(formatNumber(toDisplay(info, value, temperatureUnit), decimals), displayUnit(info, temperatureUnit));
}
