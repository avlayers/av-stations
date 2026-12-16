import type { Reading } from '@azohra/meteo.station';
import type { MapSnapshotScope, StationCatalogueDocument } from '@stations/contracts';
import {
  assembleMapSnapshot,
  type AssembledMapSnapshot,
  type ProviderCredentials,
  type ServerEnvironment,
  type StationRequestContext,
} from '@stations/providers';
import { mapSnapshotKey, type WritableSnapshotStore } from './catalogue.ts';

/**
 * Compresses raw bytes with gzip using Web Streams (`CompressionStream`),
 * working identically in Cloudflare Workers (`workerd`) and Node 22+.
 */
export async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const input = new Blob([
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  ]).stream();
  const compressed = input.pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(compressed).arrayBuffer());
}

export interface PublishScheduledMapSnapshotsOptions {
  readonly loadHydrated: (context?: StationRequestContext) => Promise<StationCatalogueDocument>;
  readonly store: WritableSnapshotStore;
  readonly prefix: string;
  readonly credentials?: ProviderCredentials;
  readonly environment?: ServerEnvironment;
  readonly scopes?: readonly MapSnapshotScope[];
  readonly synopticWithinMinutes?: number;
  readonly maxAwcBatches?: number;
  readonly extraReadings?: ReadonlyMap<string, Reading>;
}

export interface PublishedScopeArtifact {
  readonly key: string;
  readonly scope: MapSnapshotScope;
  readonly catalogueRevisionHex: string;
  readonly generatedAt: string;
  readonly stationCount: number;
  readonly reportingCount: number;
  readonly rawBytes: number;
  readonly gzipBytes: number;
}

export interface PublishedScheduledSnapshots {
  readonly generatedAt: string;
  readonly published: readonly PublishedScopeArtifact[];
  readonly skippedScopes: readonly MapSnapshotScope[];
  readonly stats: AssembledMapSnapshot['stats'];
}

/**
 * Scheduled Worker entrypoint (`triggers.crons`): assembles bulk observation
 * snapshots for the active hydrated catalogue and writes pre-gzipped binary
 * objects to R2 with `catalogueRevision` metadata.
 *
 * If all upstream fetches fail for a non-empty directory (`reportingCount === 0`
 * with `failedVendors.length > 0`), the R2 write is skipped so the last-good
 * snapshot remains available instead of blanking the map globally.
 */
export async function publishScheduledMapSnapshots(
  options: PublishScheduledMapSnapshotsOptions,
): Promise<PublishedScheduledSnapshots> {
  const catalogue = await options.loadHydrated();
  const assembled = await assembleMapSnapshot({
    catalogue,
    credentials: options.credentials,
    environment: options.environment,
    scopes: options.scopes,
    synopticWithinMinutes: options.synopticWithinMinutes,
    maxAwcBatches: options.maxAwcBatches,
    extraReadings: options.extraReadings,
  });

  const published: PublishedScopeArtifact[] = [];
  const skippedScopes: MapSnapshotScope[] = [];
  for (const scopeSnapshot of Object.values(assembled.scopes)) {
    if (!scopeSnapshot) continue;
    if (
      scopeSnapshot.stationCount > 0 &&
      scopeSnapshot.reportingCount === 0 &&
      assembled.stats.failedVendors.length > 0
    ) {
      skippedScopes.push(scopeSnapshot.scope);
      options.environment?.logger?.({
        level: 'warn',
        code: 'upstream_failure',
        message: `Skipping R2 map-snapshot overwrite for scope "${scopeSnapshot.scope}" (0/${scopeSnapshot.stationCount} reporting after vendor failures); preserving last-good snapshot`,
        detail: {
          scope: scopeSnapshot.scope,
          stationCount: scopeSnapshot.stationCount,
          failedVendors: assembled.stats.failedVendors,
        },
      });
      continue;
    }
    const compressed = await gzipBytes(scopeSnapshot.bytes);
    const key = mapSnapshotKey(options.prefix, scopeSnapshot.scope);
    await options.store.put(key, compressed, {
      httpMetadata: {
        contentType: 'application/octet-stream',
        contentEncoding: 'gzip',
      },
      customMetadata: {
        catalogueRevision: scopeSnapshot.catalogueRevisionHex,
        generatedAt: scopeSnapshot.generatedAt,
        scope: scopeSnapshot.scope,
      },
    });
    published.push({
      key,
      scope: scopeSnapshot.scope,
      catalogueRevisionHex: scopeSnapshot.catalogueRevisionHex,
      generatedAt: scopeSnapshot.generatedAt,
      stationCount: scopeSnapshot.stationCount,
      reportingCount: scopeSnapshot.reportingCount,
      rawBytes: scopeSnapshot.bytes.byteLength,
      gzipBytes: compressed.byteLength,
    });
  }

  return {
    generatedAt: assembled.generatedAt,
    published,
    skippedScopes,
    stats: assembled.stats,
  };
}
