import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeMapDirectory,
  encodeMapDirectory,
  encodeMapSnapshot,
  selectMapDirectoryStations,
} from '@stations/contracts';
import { createStationsClient } from '../dist/index.js';

function sampleStations() {
  return selectMapDirectoryStations([
    {
      uid: 'awc:KSEA',
      vendor: 'awc',
      nativeId: 'KSEA',
      name: 'Seattle-Tacoma',
      latitude: 47.449,
      longitude: -122.309,
      elevationM: 132,
      country: 'US',
      region: 'WA',
      timeZone: 'America/Los_Angeles',
      pageUrl: null,
      capabilities: { gustLull: true, temperature: true, conditions: true, history: false },
      samplingWindowSeconds: 120,
      recommendedPollSeconds: 120,
      category: 'synoptic',
      place: 'airport',
      locator: {},
    },
  ], 'default');
}

test('createStationsClient loads binary map-directory and map-snapshot and refreshes directory on revision mismatch', async () => {
  const stations = sampleStations();
  const dirV1Bytes = encodeMapDirectory({
    scope: 'default',
    generatedAt: '2026-10-20T00:00:00.000Z',
    stations,
  });
  const dirV1 = decodeMapDirectory(dirV1Bytes);

  const dirV2Bytes = encodeMapDirectory({
    scope: 'default',
    generatedAt: '2026-10-27T00:00:00.000Z',
    stations,
  });
  const dirV2 = decodeMapDirectory(dirV2Bytes);

  const snapV2Bytes = encodeMapSnapshot({
    scope: 'default',
    catalogueRevision: dirV2.catalogueRevision,
    generatedAt: '2026-10-27T12:00:00.000Z',
    records: [{
      dirIndex: 0,
      windAvgMps: 4.5,
      windGustMps: 6.0,
      windDirectionDeg: 220,
      temperatureC: 15,
      ageMinutes: 3,
      freshness: 'live',
    }],
  });

  const calls = [];
  const client = createStationsClient({
    baseUrl: 'https://stations.example/api/stations',
    fetch: async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        cache: init?.cache ?? null,
        cacheControl: init?.headers?.['Cache-Control'] ?? null,
      });
      if (url.includes('/map-directory.bin')) {
        return new Response(dirV2Bytes, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }
      if (url.includes('/map-snapshot.bin')) {
        return new Response(snapV2Bytes, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  // Pass stale v1 directory: client must detect mismatch against v2 snapshot,
  // refresh map-directory.bin with ?rev=<v2>, cache: 'reload', and Cache-Control: no-cache.
  const synced = await client.loadSyncedMapSnapshot(dirV1, 'default');
  assert.equal(synced.error, null);
  assert.equal(synced.data.directoryRefreshed, true);
  assert.equal(synced.data.directory.catalogueRevisionHex, dirV2.catalogueRevisionHex);
  assert.equal(synced.data.snapshot.catalogueRevisionHex, dirV2.catalogueRevisionHex);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://stations.example/api/stations/map-snapshot.bin');
  assert.equal(
    calls[1].url,
    `https://stations.example/api/stations/map-directory.bin?rev=${dirV2.catalogueRevisionHex}`,
  );
  assert.equal(calls[1].cache, 'reload');
  assert.equal(calls[1].cacheControl, 'no-cache');

  // Subsequent poll with matching v2 directory does NOT re-fetch directory.
  const steady = await client.loadSyncedMapSnapshot(synced.data.directory, 'default');
  assert.equal(steady.error, null);
  assert.equal(steady.data.directoryRefreshed, false);
  assert.equal(calls.length, 3);
});

test('loadSyncedMapSnapshot fails closed with kind=mismatch if refreshed directory still disagrees', async () => {
  const stations = sampleStations();
  const dirV1Bytes = encodeMapDirectory({
    scope: 'default',
    generatedAt: '2026-10-20T00:00:00.000Z',
    stations,
  });
  const dirV2 = decodeMapDirectory(
    encodeMapDirectory({
      scope: 'default',
      generatedAt: '2026-10-27T00:00:00.000Z',
      stations,
    }),
  );
  const snapV2Bytes = encodeMapSnapshot({
    scope: 'default',
    catalogueRevision: dirV2.catalogueRevision,
    generatedAt: '2026-10-27T12:00:00.000Z',
    records: [],
  });

  const client = createStationsClient({
    baseUrl: 'https://stations.example/api/stations',
    fetch: async input => {
      const url = String(input);
      if (url.includes('map-directory.bin')) {
        return new Response(dirV1Bytes, { status: 200 });
      }
      return new Response(snapV2Bytes, { status: 200 });
    },
  });

  const result = await client.loadSyncedMapSnapshot(null, 'default');
  assert.equal(result.data, null);
  assert.equal(result.error.kind, 'mismatch');
});
