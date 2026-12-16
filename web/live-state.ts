/** Monotonic per-station live reading merge with future-skew rejection. */
import { MAX_FUTURE_SKEW_MS, type Station } from '@stations/contracts';
import {
  observationAgeMs,
  type NearbyWindObservation,
  type NearbyWindResult,
} from './xct-feed.ts';

export type RetainedObservation = NearbyWindObservation & { refreshFailed: boolean };

export interface LiveReadingEntry {
  readonly station: Station;
  readonly servedAt: string;
  /** Monotonic performance.now() timestamp at receipt, immune to device clock skew. */
  readonly receivedAtMs: number;
  readonly refreshFailed: boolean;
}

/**
 * Returns the parsed epoch ms of `observedAt` when both timestamps are finite and
 * `observedAt` does not exceed `servedAt + MAX_FUTURE_SKEW_MS`; otherwise `null`.
 */
export function parseValidObservedAtMs(observedAt: string, servedAt: string): number | null {
  const obsMs = Date.parse(observedAt);
  const servedMs = Date.parse(servedAt);
  if (!Number.isFinite(obsMs) || !Number.isFinite(servedMs)) return null;
  if (obsMs - servedMs > MAX_FUTURE_SKEW_MS) return null;
  return obsMs;
}

/**
 * Merges a nearby-wind poll result into `liveByUid` in place:
 * - Drops non-candidates, unrefreshed non-failed entries, and hard-expired entries.
 * - Rejects implausible future-skewed readings (`> MAX_FUTURE_SKEW_MS` ahead of `servedAt`)
 *   without poisoning the per-station watermark.
 * - Retains an existing valid non-expired reading when an incoming reading has a strictly
 *   older `observedAt`, while allowing equal-or-newer timestamps (same-timestamp corrections).
 */
export function mergeXctPollResult(
  liveByUid: Map<string, RetainedObservation>,
  result: Pick<NearbyWindResult, 'candidateUids' | 'failedUids' | 'observations'>,
  maxAgeMs: number,
  nowMs = performance.now(),
): void {
  const candidates = new Set(result.candidateUids);
  const failed = new Set(result.failedUids);
  const refreshed = new Set(result.observations.map(entry => entry.station.id));

  for (const [uid, entry] of liveByUid) {
    // Keep only failed candidates' last good observations, with their ORIGINAL
    // time anchor. A successful expiry or new search never resurrects old data.
    if (
      !candidates.has(uid) ||
      (!failed.has(uid) && !refreshed.has(uid)) ||
      observationAgeMs(entry, nowMs) > maxAgeMs
    ) {
      liveByUid.delete(uid);
    } else if (failed.has(uid)) {
      entry.refreshFailed = true;
    }
  }

  for (const entry of result.observations) {
    const uid = entry.station.id;
    const incomingObsMs = parseValidObservedAtMs(entry.station.reading.observedAt, entry.servedAt);
    const existing = liveByUid.get(uid);
    const existingObsMs =
      existing && observationAgeMs(existing, nowMs) <= maxAgeMs
        ? parseValidObservedAtMs(existing.station.reading.observedAt, existing.servedAt)
        : null;

    if (incomingObsMs === null) {
      if (existingObsMs === null) liveByUid.delete(uid);
      continue;
    }

    if (existing && existingObsMs !== null && incomingObsMs < existingObsMs) {
      existing.refreshFailed = false;
      continue;
    }

    if (observationAgeMs(entry, nowMs) <= maxAgeMs) {
      liveByUid.set(uid, { ...entry, refreshFailed: false });
    } else {
      liveByUid.delete(uid);
    }
  }
}

/**
 * Merges a single explorer live reading update against the currently retained entry:
 * - Rejects implausible future-skewed readings (`> MAX_FUTURE_SKEW_MS` ahead of `servedAt`).
 * - Retains an existing valid reading if the incoming reading has a strictly older `observedAt`,
 *   preserving the existing entry's original time anchor.
 * - Replaces on equal-or-newer `observedAt`, preserving cached history when the incoming
 *   payload omits history (`history: false` viewport polls).
 */
export function mergeExplorerLiveReading(
  existing: LiveReadingEntry | undefined,
  incoming: LiveReadingEntry,
): LiveReadingEntry | undefined {
  if (incoming.station.status !== 'ok') {
    return incoming;
  }

  const incomingObsMs = parseValidObservedAtMs(
    incoming.station.reading.observedAt,
    incoming.servedAt,
  );
  const existingOk =
    existing !== undefined && existing.station.status === 'ok'
      ? { entry: existing, station: existing.station }
      : undefined;
  const existingObsMs = existingOk
    ? parseValidObservedAtMs(existingOk.station.reading.observedAt, existingOk.entry.servedAt)
    : null;

  if (incomingObsMs === null) {
    if (existing?.station.status === 'unavailable') return existing;
    return existingObsMs !== null && existingOk ? existingOk.entry : undefined;
  }

  if (existingOk && existingObsMs !== null && incomingObsMs < existingObsMs) {
    return existingOk.entry.refreshFailed
      ? { ...existingOk.entry, refreshFailed: false }
      : existingOk.entry;
  }

  const mergedStation: Station =
    incoming.station.history === null &&
    existingOk !== undefined &&
    existingOk.station.history !== null
      ? { ...incoming.station, history: existingOk.station.history }
      : incoming.station;

  return {
    ...incoming,
    station: mergedStation,
  };
}
