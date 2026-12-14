import {
  MAX_FUTURE_SKEW_MS,
  compassDirection,
  defaultCategoryForVendor,
  isCalm,
  pilotFreshness,
  plausibleElevationM,
} from '@stations/contracts';
import type { WindyDataEntry } from './data.ts';

export interface UnitMetric {
  readonly metric?: string;
  convertValue(value: number): string;
}

export interface WindMetric extends UnitMetric {
  convertNumber(value: number): number;
}

export interface StationMetrics {
  readonly wind: UnitMetric;
  readonly temp?: UnitMetric;
  readonly elevation?: UnitMetric;
}

export function safeSourceUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

export function windDirectionRotation(direction: number | null): number | null {
  return direction === null || !Number.isFinite(direction) ? null : ((direction % 360) + 360) % 360;
}

export function presentMarker(entry: WindyDataEntry, nowMs: number) {
  const observation = entry.observation?.status === 'ok' ? entry.observation : null;
  const reading = observation?.reading ?? null;
  const serverAgeMs = reading && entry.servedAt !== null && entry.receivedAtMs !== null
    ? Date.parse(entry.servedAt) - Date.parse(reading.observedAt)
    : null;
  const ageMs = serverAgeMs !== null && Number.isFinite(serverAgeMs) && serverAgeMs >= -MAX_FUTURE_SKEW_MS && entry.receivedAtMs !== null
    ? Math.max(0, serverAgeMs) + Math.max(0, nowMs - entry.receivedAtMs)
    : null;
  const age = ageMs !== null && Number.isFinite(ageMs) ? Math.floor(ageMs / 60_000) : null;
  const freshness = reading && observation && entry.servedAt !== null && entry.receivedAtMs !== null
    ? pilotFreshness(
      { observedAt: reading.observedAt, servedAt: entry.servedAt, receivedAtMs: entry.receivedAtMs, nowMs },
      observation,
      entry.station.category ?? defaultCategoryForVendor(entry.station.vendor),
    )
    : null;
  const status = entry.status === 'catalogue' ? 'Not yet loaded'
    : entry.status === 'loading' ? 'Loading'
    : entry.status === 'unavailable' ? 'Unavailable'
    : entry.status === 'refresh-failed' ? 'Refresh failed'
    : 'Available';
  const calm = reading?.windAvgMps != null && Number.isFinite(reading.windAvgMps) && isCalm(reading.windAvgMps);
  const rawDirection = reading?.windDirectionDeg ?? null;
  const roundedDirection = !calm && rawDirection !== null && Number.isFinite(rawDirection)
    ? ((Math.round(rawDirection) % 360) + 360) % 360
    : null;
  const direction = calm
    ? 'Calm'
    : roundedDirection === null
      ? 'Not reported'
      : `${roundedDirection}° ${compassDirection(roundedDirection)} from`;
  const rotation = calm ? null : windDirectionRotation(rawDirection);
  return {
    status,
    freshness,
    age: age === null ? 'Unknown age' : age === 0 ? 'Less than 1 min ago' : `${age} min ago`,
    observedAt: reading?.observedAt ?? null,
    direction,
    rotation,
  };
}

function formatTemperature(value: number | null | undefined, tempMetric?: UnitMetric): string {
  if (value == null || !Number.isFinite(value)) return 'Not reported';
  if (tempMetric) return tempMetric.convertValue(value + 273.15);
  const rounded = Math.round(value * 10) / 10;
  return `${Object.is(rounded, -0) ? 0 : rounded} °C`;
}

function formatElevation(
  observationElevationM: number | null | undefined,
  stationElevationM: number | null | undefined,
  elevationMetric?: UnitMetric,
): string {
  const elev = plausibleElevationM(observationElevationM) ?? plausibleElevationM(stationElevationM);
  if (elev === null) return 'Not reported';
  if (elevationMetric) return elevationMetric.convertValue(elev);
  const rounded = Math.round(elev);
  return `${Object.is(rounded, -0) ? 0 : rounded} m`;
}

export function presentStation(entry: WindyDataEntry, metric: UnitMetric | StationMetrics, nowMs: number) {
  const observation = entry.observation?.status === 'ok' ? entry.observation : null;
  const reading = observation?.reading ?? null;
  const windMetric = 'wind' in metric ? metric.wind : metric;
  const tempMetric = 'wind' in metric ? metric.temp : undefined;
  const elevationMetric = 'wind' in metric ? metric.elevation : undefined;
  const speed = (value: number | null | undefined) =>
    value == null || !Number.isFinite(value) ? 'Not reported' : windMetric.convertValue(value);
  return {
    ...presentMarker(entry, nowMs),
    average: speed(reading?.windAvgMps),
    gust: speed(reading?.windGustMps),
    temperature: formatTemperature(reading?.temperatureC, tempMetric),
    elevation: formatElevation(observation?.elevationM, entry.station.elevationM, elevationMetric),
    source: observation?.sourceLabel ?? entry.unavailable?.sourceLabel ?? entry.station.vendor,
    sourceUrl: safeSourceUrl((observation ?? entry.unavailable)?.pageUrl ?? entry.station.pageUrl),
  };
}
