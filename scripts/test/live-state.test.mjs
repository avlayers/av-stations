import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: [new URL('../../web/live-state.ts', import.meta.url).pathname],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
});
const {
  parseValidObservedAtMs,
  mergeXctPollResult,
  mergeExplorerLiveReading,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const capabilities = { gustLull: true, temperature: false, conditions: false, history: false };
const MAX_AGE_MS = 60 * 60_000;

function makeStation(id, observedAt, { windAvgMps = 8, windGustMps = 12, windDirectionDeg = 0, history = null } = {}) {
  return {
    id,
    name: `Station ${id}`,
    sourceLabel: 'Test',
    latitude: 45.7,
    longitude: -121.5,
    elevationM: 900,
    pageUrl: null,
    timeZone: 'UTC',
    capabilities,
    samplingWindowSeconds: 60,
    recommendedPollSeconds: 60,
    status: 'ok',
    reading: {
      observedAt,
      windAvgMps,
      windGustMps,
      windLullMps: null,
      windDirectionDeg,
      temperatureC: null,
      windChillC: null,
      conditions: null,
    },
    history,
  };
}

function makeObservation(id, observedAt, servedAt, receivedAtMs, wind = {}) {
  return {
    station: makeStation(id, observedAt, wind),
    shortName: id,
    category: 'freeflight',
    categorySource: 'catalogue',
    landform: 'ridge',
    servedAt,
    receivedAtMs,
  };
}

test('xct merge retains 16:59Z (N G12) when a second isolate returns older 16:52Z (S G6)', () => {
  const liveByUid = new Map();
  const uid = 'holfuy:1104';

  mergeXctPollResult(
    liveByUid,
    {
      candidateUids: [uid],
      failedUids: [],
      observations: [
        makeObservation(uid, '2026-10-27T16:59:00Z', '2026-10-27T17:00:00Z', 10_000, {
          windAvgMps: 9,
          windGustMps: 12,
          windDirectionDeg: 0,
        }),
      ],
    },
    MAX_AGE_MS,
    10_000,
  );

  mergeXctPollResult(
    liveByUid,
    {
      candidateUids: [uid],
      failedUids: [],
      observations: [
        makeObservation(uid, '2026-10-27T16:52:00Z', '2026-10-27T17:00:30Z', 40_000, {
          windAvgMps: 4,
          windGustMps: 6,
          windDirectionDeg: 180,
        }),
      ],
    },
    MAX_AGE_MS,
    40_000,
  );

  const retained = liveByUid.get(uid);
  assert.ok(retained);
  assert.equal(retained.station.reading.observedAt, '2026-10-27T16:59:00Z');
  assert.equal(retained.station.reading.windDirectionDeg, 0);
  assert.equal(retained.station.reading.windGustMps, 12);
  // Original time anchor must be preserved so ageing/expiry continues monotonically.
  assert.equal(retained.servedAt, '2026-10-27T17:00:00Z');
  assert.equal(retained.receivedAtMs, 10_000);
  assert.equal(retained.refreshFailed, false);
});

test('xct merge replaces 16:59Z when an equal-timestamp update carries a corrected gust', () => {
  const liveByUid = new Map();
  const uid = 'holfuy:1104';

  mergeXctPollResult(
    liveByUid,
    {
      candidateUids: [uid],
      failedUids: [],
      observations: [
        makeObservation(uid, '2026-10-27T16:59:00Z', '2026-10-27T17:00:00Z', 10_000, {
          windAvgMps: 9,
          windGustMps: 12,
          windDirectionDeg: 0,
        }),
      ],
    },
    MAX_AGE_MS,
    10_000,
  );

  mergeXctPollResult(
    liveByUid,
    {
      candidateUids: [uid],
      failedUids: [],
      observations: [
        makeObservation(uid, '2026-10-27T16:59:00Z', '2026-10-27T17:00:20Z', 30_000, {
          windAvgMps: 9,
          windGustMps: 15,
          windDirectionDeg: 0,
        }),
      ],
    },
    MAX_AGE_MS,
    30_000,
  );

  const updated = liveByUid.get(uid);
  assert.ok(updated);
  assert.equal(updated.station.reading.observedAt, '2026-10-27T16:59:00Z');
  assert.equal(updated.station.reading.windGustMps, 15);
  assert.equal(updated.receivedAtMs, 30_000);
});

test('xct merge rejects implausible +60 min future timestamps without poisoning subsequent 17:01Z updates', () => {
  const uid = 'holfuy:1104';

  // Case 1: Empty state receives +60 min future reading, then valid 17:01Z reading.
  const emptyMap = new Map();
  mergeXctPollResult(
    emptyMap,
    {
      candidateUids: [uid],
      failedUids: [],
      observations: [
        makeObservation(uid, '2026-10-27T18:00:00Z', '2026-10-27T17:00:00Z', 10_000, {
          windGustMps: 25,
        }),
      ],
    },
    MAX_AGE_MS,
    10_000,
  );
  assert.equal(emptyMap.has(uid), false);

  mergeXctPollResult(
    emptyMap,
    {
      candidateUids: [uid],
      failedUids: [],
      observations: [
        makeObservation(uid, '2026-10-27T17:01:00Z', '2026-10-27T17:02:00Z', 130_000, {
          windGustMps: 11,
        }),
      ],
    },
    MAX_AGE_MS,
    130_000,
  );
  assert.equal(emptyMap.get(uid)?.station.reading.observedAt, '2026-10-27T17:01:00Z');
  assert.equal(emptyMap.get(uid)?.station.reading.windGustMps, 11);

  // Case 2: Existing valid 16:59Z reading is preserved across a +60 min future reading, then replaced by 17:01Z.
  const existingMap = new Map();
  mergeXctPollResult(
    existingMap,
    {
      candidateUids: [uid],
      failedUids: [],
      observations: [
        makeObservation(uid, '2026-10-27T16:59:00Z', '2026-10-27T17:00:00Z', 10_000, {
          windGustMps: 12,
        }),
      ],
    },
    MAX_AGE_MS,
    10_000,
  );

  mergeXctPollResult(
    existingMap,
    {
      candidateUids: [uid],
      failedUids: [],
      observations: [
        makeObservation(uid, '2026-10-27T18:00:00Z', '2026-10-27T17:00:30Z', 40_000, {
          windGustMps: 30,
        }),
      ],
    },
    MAX_AGE_MS,
    40_000,
  );
  assert.equal(existingMap.get(uid)?.station.reading.observedAt, '2026-10-27T16:59:00Z');
  assert.equal(existingMap.get(uid)?.station.reading.windGustMps, 12);

  mergeXctPollResult(
    existingMap,
    {
      candidateUids: [uid],
      failedUids: [],
      observations: [
        makeObservation(uid, '2026-10-27T17:01:00Z', '2026-10-27T17:02:00Z', 130_000, {
          windGustMps: 14,
        }),
      ],
    },
    MAX_AGE_MS,
    130_000,
  );
  assert.equal(existingMap.get(uid)?.station.reading.observedAt, '2026-10-27T17:01:00Z');
  assert.equal(existingMap.get(uid)?.station.reading.windGustMps, 14);
});

test('parseValidObservedAtMs enforces the exact MAX_FUTURE_SKEW_MS (120s) boundary', () => {
  const servedAt = '2026-10-27T17:00:00.000Z';
  const servedMs = Date.parse(servedAt);

  assert.equal(
    parseValidObservedAtMs(new Date(servedMs + 120_000).toISOString(), servedAt),
    servedMs + 120_000,
  );
  assert.equal(
    parseValidObservedAtMs(new Date(servedMs + 120_001).toISOString(), servedAt),
    null,
  );
  assert.equal(parseValidObservedAtMs('not-a-date', servedAt), null);
  assert.equal(parseValidObservedAtMs(servedAt, 'not-a-date'), null);
});

test('xct merge scopes watermarks per station ID and resets cleanly on cache clear or hard stale expiry', () => {
  const liveByUid = new Map();
  const uidA = 'holfuy:1104';
  const uidB = 'windguru:2041';

  // Station A at 16:59Z does not block Station B at 16:52Z.
  mergeXctPollResult(
    liveByUid,
    {
      candidateUids: [uidA, uidB],
      failedUids: [],
      observations: [
        makeObservation(uidA, '2026-10-27T16:59:00Z', '2026-10-27T17:00:00Z', 0),
        makeObservation(uidB, '2026-10-27T16:52:00Z', '2026-10-27T17:00:00Z', 0),
      ],
    },
    MAX_AGE_MS,
    0,
  );
  assert.equal(liveByUid.get(uidA)?.station.reading.observedAt, '2026-10-27T16:59:00Z');
  assert.equal(liveByUid.get(uidB)?.station.reading.observedAt, '2026-10-27T16:52:00Z');

  // Lagging isolate returning an expired 15:00Z reading does not evict valid 16:59Z on uidA.
  mergeXctPollResult(
    liveByUid,
    {
      candidateUids: [uidA, uidB],
      failedUids: [],
      observations: [
        makeObservation(uidA, '2026-10-27T15:00:00Z', '2026-10-27T17:01:00Z', 60_000),
      ],
    },
    MAX_AGE_MS,
    60_000,
  );
  assert.equal(liveByUid.get(uidA)?.station.reading.observedAt, '2026-10-27T16:59:00Z');

  // Once uidA crosses its hard stale expiry window (61m old > 60m), it is evicted and watermark resets.
  mergeXctPollResult(
    liveByUid,
    {
      candidateUids: [uidA],
      failedUids: [],
      observations: [],
    },
    MAX_AGE_MS,
    MAX_AGE_MS,
  );
  assert.equal(liveByUid.has(uidA), false);

  // After cache clear, any valid reading is accepted cleanly.
  liveByUid.clear();
  mergeXctPollResult(
    liveByUid,
    {
      candidateUids: [uidA],
      failedUids: [],
      observations: [
        makeObservation(uidA, '2026-10-27T16:55:00Z', '2026-10-27T17:00:00Z', 0),
      ],
    },
    MAX_AGE_MS,
    0,
  );
  assert.equal(liveByUid.get(uidA)?.station.reading.observedAt, '2026-10-27T16:55:00Z');
});

test('explorer merge guards against older isolate readings, allows equal-timestamp corrections with history preservation, and rejects +60 min future timestamps', () => {
  const uid = 'holfuy:1104';
  const cachedHistory = [
    {
      observedAt: '2026-10-27T16:50:00Z',
      windAvgMps: 7,
      windGustMps: 10,
      windLullMps: null,
      windDirectionDeg: 350,
      temperatureC: null,
      windChillC: null,
      conditions: null,
    },
  ];

  // Initial valid 16:59Z reading with history.
  const first = mergeExplorerLiveReading(undefined, {
    station: makeStation(uid, '2026-10-27T16:59:00Z', {
      windAvgMps: 9,
      windGustMps: 12,
      windDirectionDeg: 0,
      history: cachedHistory,
    }),
    servedAt: '2026-10-27T17:00:00Z',
    receivedAtMs: 10_000,
    refreshFailed: false,
  });
  assert.ok(first);
  assert.equal(first.station.reading.observedAt, '2026-10-27T16:59:00Z');

  // Out-of-order 16:52Z (S G6) from a lagging isolate retains 16:59Z (N G12).
  const afterOlder = mergeExplorerLiveReading(first, {
    station: makeStation(uid, '2026-10-27T16:52:00Z', {
      windAvgMps: 4,
      windGustMps: 6,
      windDirectionDeg: 180,
      history: null,
    }),
    servedAt: '2026-10-27T17:00:30Z',
    receivedAtMs: 40_000,
    refreshFailed: false,
  });
  assert.equal(afterOlder, first);

  // Equal-timestamp 16:59Z update with corrected gust replaces 16:59Z and keeps cached history.
  const afterCorrection = mergeExplorerLiveReading(afterOlder, {
    station: makeStation(uid, '2026-10-27T16:59:00Z', {
      windAvgMps: 9,
      windGustMps: 15,
      windDirectionDeg: 0,
      history: null,
    }),
    servedAt: '2026-10-27T17:00:45Z',
    receivedAtMs: 55_000,
    refreshFailed: false,
  });
  assert.ok(afterCorrection);
  assert.equal(afterCorrection.station.reading.windGustMps, 15);
  assert.deepEqual(afterCorrection.station.history, cachedHistory);

  // Implausible +60 min future reading is rejected from empty state without poisoning 17:01Z.
  const rejectedEmpty = mergeExplorerLiveReading(undefined, {
    station: makeStation(uid, '2026-10-27T18:00:00Z', { windGustMps: 30 }),
    servedAt: '2026-10-27T17:00:00Z',
    receivedAtMs: 10_000,
    refreshFailed: false,
  });
  assert.equal(rejectedEmpty, undefined);

  const acceptedAfterReject = mergeExplorerLiveReading(rejectedEmpty, {
    station: makeStation(uid, '2026-10-27T17:01:00Z', { windGustMps: 11 }),
    servedAt: '2026-10-27T17:02:00Z',
    receivedAtMs: 130_000,
    refreshFailed: false,
  });
  assert.equal(acceptedAfterReject?.station.reading.observedAt, '2026-10-27T17:01:00Z');

  // Implausible +60 min future reading does not overwrite existing valid 16:59Z reading.
  const afterFuture = mergeExplorerLiveReading(afterCorrection, {
    station: makeStation(uid, '2026-10-27T18:00:00Z', { windGustMps: 30 }),
    servedAt: '2026-10-27T17:01:00Z',
    receivedAtMs: 70_000,
    refreshFailed: false,
  });
  assert.equal(afterFuture, afterCorrection);
});
