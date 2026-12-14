import { unavailableReasonForError } from '@azohra/meteo.core';
import type { ResolvedEnvironment, ServerEnvironment } from '@azohra/meteo.station/server';
import type { CatalogueStation } from '@stations/contracts';
import { AWC_METAR_URL, awcStationCacheKey } from './awc.ts';
import {
  SYNOPTIC_LATEST_URL,
  classifySynopticResponse,
  resolveSynopticWithinMinutes,
  selectSynopticToken,
  synopticStationCacheKey,
} from './synoptic.ts';
import { cacheIdentity, credentialCacheScope } from './freeflight-observations.ts';
import { isRecord } from './observation-values.ts';
import { fetchUpstreamText, resolveEnvironment } from './server.ts';
import type { StationRequestContext } from './station-cache.ts';
import type { ProviderCredentials } from './types.ts';

const BATCH_CACHE_TTL_SECONDS = 60;
const BATCH_RESPONSE_LIMIT_BYTES = 2 * 1024 * 1024;

export interface BatchSharedFailure {
  readonly status: number | null;
  readonly reason: 'upstream_error' | 'rate_limited';
}

export interface BatchPreloadResult {
  readonly rowsByNativeId: ReadonlyMap<string, string>;
  readonly absentIds: ReadonlySet<string>;
  readonly sharedFailure: BatchSharedFailure | null;
}

export interface BatchPreloadOptions {
  readonly context?: StationRequestContext;
  readonly synopticWithinMinutes?: number;
}

function normalizeNativeId(nativeId: string): string {
  return nativeId.trim().toUpperCase();
}

function classifySharedBatchFailure(error: unknown): BatchSharedFailure | null {
  if (unavailableReasonForError(error) === 'rate_limited') {
    return { status: 429, reason: 'rate_limited' };
  }
  const message = error instanceof Error ? error.message : String(error);
  const statusMatch = /\breturned (\d{3})\b/.exec(message);
  const status = statusMatch ? Number(statusMatch[1]) : null;
  if (status === 401 || status === 403) {
    return { status, reason: 'upstream_error' };
  }
  if (status === 429 || /rate limit/i.test(message)) {
    return { status: 429, reason: 'rate_limited' };
  }
  return null;
}

function persistEntriesAsync(
  environment: ResolvedEnvironment,
  entries: readonly (readonly [string, string])[],
  context?: StationRequestContext,
): void {
  if (entries.length === 0) return;
  const write = Promise.allSettled(
    entries.map(([key, value]) => environment.cache.put(key, value, BATCH_CACHE_TTL_SECONDS)),
  );
  if (context?.waitUntil) {
    context.waitUntil(write);
  } else {
    void write;
  }
}

/** Preload one vendor group directly for the active request and persist per-station cache entries asynchronously. */
export async function prewarmBatchFeedCache(
  stations: readonly CatalogueStation[],
  credentials: ProviderCredentials | undefined,
  rawEnv: ServerEnvironment | undefined,
  options?: BatchPreloadOptions,
): Promise<BatchPreloadResult> {
  const rowsByNativeId = new Map<string, string>();
  const absentIds = new Set<string>();
  let sharedFailure: BatchSharedFailure | null = null;

  if (stations.length < 2) {
    return { rowsByNativeId, absentIds, sharedFailure };
  }
  const environment = resolveEnvironment(rawEnv);

  const awcStations = stations.filter(s => s.vendor === 'awc');
  const synopticStations = stations.filter(s => s.vendor === 'synoptic');
  const tasks: Promise<void>[] = [];

  if (awcStations.length >= 2) {
    tasks.push(
      (async () => {
        const uniqueIds = [...new Set(awcStations.map(s => normalizeNativeId(s.nativeId)).filter(Boolean))];
        const missingIds: string[] = [];
        await Promise.all(
          uniqueIds.map(async id => {
            const cached = await environment.cache.get(awcStationCacheKey(id));
            if (cached != null) rowsByNativeId.set(id, cached);
            else missingIds.push(id);
          }),
        );
        missingIds.sort();
        if (missingIds.length < 2) return;
        try {
          const url = new URL(AWC_METAR_URL);
          url.searchParams.set('ids', missingIds.join(','));
          url.searchParams.set('format', 'json');
          url.searchParams.set('hours', '3');
          const batchHash = await cacheIdentity(missingIds.join(','));
          const text = await fetchUpstreamText(environment, {
            url,
            cacheKey: `awc/metar/batch/${batchHash}`,
            cacheTtlSeconds: BATCH_CACHE_TTL_SECONDS,
            subject: `AWC batch METAR (${missingIds.length} stations)`,
            timeoutMs: 8_000,
            limitBytes: BATCH_RESPONSE_LIMIT_BYTES,
          });
          const parsed: unknown = text.trim() ? JSON.parse(text) : [];
          if (!Array.isArray(parsed)) return;
          const byIcao = new Map<string, unknown[]>();
          for (const row of parsed) {
            if (!isRecord(row) || typeof row.icaoId !== 'string') continue;
            const id = normalizeNativeId(row.icaoId);
            if (!id) continue;
            let list = byIcao.get(id);
            if (!list) {
              list = [];
              byIcao.set(id, list);
            }
            list.push(row);
          }
          const toPersist: [string, string][] = [];
          for (const [id, rows] of byIcao.entries()) {
            const serialized = JSON.stringify(rows);
            rowsByNativeId.set(id, serialized);
            toPersist.push([awcStationCacheKey(id), serialized]);
          }
          for (const id of missingIds) {
            if (!rowsByNativeId.has(id)) absentIds.add(id);
          }
          persistEntriesAsync(environment, toPersist, options?.context);
        } catch (error) {
          const failure = classifySharedBatchFailure(error);
          if (failure) {
            sharedFailure = failure;
            environment.logger({
              level: 'warn',
              code: 'upstream_failure',
              message: `AWC batch METAR failed (${failure.status ?? failure.reason}); suppressing individual retries`,
              detail: { vendor: 'awc', status: failure.status, count: missingIds.length },
            });
          }
        }
      })(),
    );
  }

  const selectedSynoptic = selectSynopticToken(credentials, 'live');
  if (synopticStations.length >= 2 && selectedSynoptic) {
    const withinMinutes = resolveSynopticWithinMinutes(options?.synopticWithinMinutes);
    tasks.push(
      (async () => {
        const missingIds: string[] = [];
        try {
          const token = selectedSynoptic.token;
          const scope = await credentialCacheScope(token);
          const uniqueIds = [
            ...new Set(synopticStations.map(s => normalizeNativeId(s.nativeId)).filter(Boolean)),
          ];
          await Promise.all(
            uniqueIds.map(async id => {
              const cached = await environment.cache.get(
                synopticStationCacheKey(scope, withinMinutes, id),
              );
              if (cached != null) rowsByNativeId.set(id, cached);
              else missingIds.push(id);
            }),
          );
          missingIds.sort();
          if (missingIds.length < 2) return;
          const url = new URL(SYNOPTIC_LATEST_URL);
          url.searchParams.set('stid', missingIds.join(','));
          url.searchParams.set('within', String(withinMinutes));
          url.searchParams.set('units', 'metric');
          url.searchParams.set('token', token);
          const batchHash = await cacheIdentity(missingIds.join(','));
          const text = await fetchUpstreamText(environment, {
            url,
            cacheKey: `synoptic/latest/batch/${scope}/${withinMinutes}/${batchHash}`,
            cacheTtlSeconds: BATCH_CACHE_TTL_SECONDS,
            subject: `Synoptic batch latest (${missingIds.length} stations)`,
            timeoutMs: 8_000,
            limitBytes: BATCH_RESPONSE_LIMIT_BYTES,
          });
          const classified = classifySynopticResponse(text, 200);
          if (classified.outcome === 'auth_denied') {
            sharedFailure = {
              status: classified.summaryCode ?? 403,
              reason: 'upstream_error',
            };
            environment.logger({
              level: 'warn',
              code: 'upstream_failure',
              message: 'Synoptic batch latest denied; suppressing individual retries',
              detail: { vendor: 'synoptic', status: sharedFailure.status, count: missingIds.length },
            });
            return;
          }
          if (classified.outcome === 'rate_limited') {
            sharedFailure = { status: 429, reason: 'rate_limited' };
            environment.logger({
              level: 'warn',
              code: 'upstream_failure',
              message: 'Synoptic batch latest rate limited; suppressing individual retries',
              detail: { vendor: 'synoptic', status: 429, count: missingIds.length },
            });
            return;
          }
          if (classified.outcome === 'upstream_error' || classified.outcome === 'malformed') {
            return;
          }
          const parsed: unknown = JSON.parse(text);
          const rows: unknown[] =
            isRecord(parsed) && Array.isArray(parsed.STATION) ? parsed.STATION : [];
          const toPersist: [string, string][] = [];
          for (const row of rows) {
            if (!isRecord(row) || typeof row.STID !== 'string') continue;
            const stid = normalizeNativeId(row.STID);
            if (!stid) continue;
            const serialized = JSON.stringify({ STATION: [row] });
            rowsByNativeId.set(stid, serialized);
            toPersist.push([synopticStationCacheKey(scope, withinMinutes, stid), serialized]);
          }
          for (const id of missingIds) {
            if (!rowsByNativeId.has(id)) absentIds.add(id);
          }
          persistEntriesAsync(environment, toPersist, options?.context);
        } catch (error) {
          const failure = classifySharedBatchFailure(error);
          if (failure) {
            sharedFailure = failure;
            environment.logger({
              level: 'warn',
              code: 'upstream_failure',
              message: `Synoptic batch latest failed (${failure.status ?? failure.reason}); suppressing individual retries`,
              detail: { vendor: 'synoptic', status: failure.status, count: missingIds.length },
            });
          }
        }
      })(),
    );
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }

  return { rowsByNativeId, absentIds, sharedFailure };
}
