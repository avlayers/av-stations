import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertAllowedUpstreamUrl,
  campbellConfigFromCatalogue,
  conaguaProvider,
  createProviderFetch, resolveEnvironment, fetchUpstreamText, memoryCache,
  createStationFeedHandler, defineStationAdapter,
  loadAmbientStation,
  loadConaguaStation,
  loadHilltopStation,
  loadHolfuyStation,
  loadRealtimeTxtStation,
  loadStationCurrent,
  loadSynopticStation,
  loadWeatherLinkStation,
  loadWuPwsStation,
} from '../dist/index.js';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const fast = fetch => createProviderFetch({ fetch, minIntervalMs: 0, baseDelayMs: 0 });
const quiet = { logger: () => {} };
const syntheticBaseStation = {
  uid: 'custom:test',
  vendor: 'custom',
  nativeId: 'test',
  name: 'Synthetic Test Station',
  latitude: 47.449,
  longitude: -122.309,
  elevationM: 100,
  country: 'US',
  region: 'WA',
  timeZone: 'America/Los_Angeles',
  pageUrl: null,
  capabilities: { gustLull: true, temperature: true, conditions: true, history: false },
  samplingWindowSeconds: 60,
  recommendedPollSeconds: 60,
  locator: {},
};

test('transient statuses retry within the attempt bound and discard failed bodies', async () => {
  for (const status of [408, 429, 500, 502, 503, 504]) {
    let calls = 0;
    let cancelled = 0;
    const fetch = fast(async () => {
      calls += 1;
      return calls < 3
        ? new Response(new ReadableStream({ cancel() { cancelled += 1; } }), { status })
        : new Response('recovered');
    });
    assert.equal(await (await fetch('https://weather.test/current')).text(), 'recovered');
    assert.equal(calls, 3);
    assert.equal(cancelled, 2);
  }
  let calls = 0;
  const fetch = fast(async () => { calls += 1; return new Response('still down', { status: 503 }); });
  const response = await fetch('https://weather.test/current');
  assert.equal(calls, 3);
  assert.equal(response.status, 503);
  assert.equal(await response.text(), 'still down');
});

test('network failures retry, but terminal HTTP errors and non-idempotent requests do not', async () => {
  let calls = 0;
  const fetch = fast(async () => {
    if (++calls === 1) throw new TypeError('network disconnected');
    return new Response('ok');
  });
  assert.equal((await fetch('https://weather.test')).status, 200);
  assert.equal(calls, 2);
  for (const status of [400, 401, 403, 404, 422, 501]) {
    let requests = 0;
    const terminal = fast(async () => { requests += 1; return new Response(null, { status }); });
    assert.equal((await terminal('https://weather.test')).status, status);
    assert.equal(requests, 1);
  }
  for (const method of ['POST', 'PUT', 'DELETE']) {
    let requests = 0;
    const once = fast(async () => { requests += 1; return new Response(null, { status: 503 }); });
    assert.equal((await once('https://weather.test', { method, body: 'unchanged' })).status, 503);
    assert.equal(requests, 1);
  }
});

test('request objects, headers, signals and init overrides survive HEAD retries', async () => {
  let calls = 0;
  const caller = new AbortController();
  const request = new Request('https://weather.test/current', { method: 'HEAD', headers: { 'X-Fixture': 'value' }, signal: caller.signal });
  const fetch = fast(async (input, init) => {
    const actual = new Request(input, init);
    assert.equal(actual.url, request.url);
    assert.equal(actual.method, 'HEAD');
    assert.equal(actual.headers.get('X-Fixture'), 'value');
    assert.equal(init.redirect, 'error');
    assert.equal(actual.signal.aborted, false);
    return new Response(null, { status: ++calls === 1 ? 502 : 200 });
  });
  assert.equal((await fetch(request, { redirect: 'error' })).status, 200);
  assert.equal(calls, 2);
});

test('Retry-After pauses other calls at the same origin, including after retries are exhausted', async () => {
  const starts = [];
  const fetch = createProviderFetch({ minIntervalMs: 0, maxAttempts: 1, baseDelayMs: 0,
    fetch: async input => {
      starts.push({ url: String(input), time: Date.now() });
      return new Response(null, { status: starts.length === 1 ? 429 : 200, headers: { 'Retry-After': '0.08' } });
    },
  });
  await fetch('https://weather.test/one');
  const same = fetch('https://weather.test/two');
  await fetch('https://other.test/current');
  assert.equal(starts[1].url, 'https://other.test/current');
  await same;
  assert.equal(starts[2].url, 'https://weather.test/two');
  assert.ok(starts[2].time - starts[0].time >= 70);
});

test('HTTP-date cooldowns outlive a caller deadline and are not truncated to maxDelayMs', async () => {
  let calls = 0;
  const fetch = createProviderFetch({ minIntervalMs: 0, maxDelayMs: 0, maxElapsedMs: 25,
    fetch: async () => {
      calls += 1;
      return new Response(null, { status: 503, headers: { 'Retry-After': new Date(Date.now() + 3000).toUTCString() } });
    },
  });
  await assert.rejects(fetch('https://weather.test/one'), { name: 'TimeoutError' });
  await assert.rejects(fetch('https://weather.test/two'), { name: 'TimeoutError' });
  assert.equal(calls, 1);
});

test('invalid Retry-After falls back to bounded jitter and does not trap the origin', async () => {
  for (const header of ['garbage', '-1', '', 'Infinity']) {
    let calls = 0;
    const fetch = createProviderFetch({ minIntervalMs: 0, baseDelayMs: 5, maxDelayMs: 5,
      fetch: async () => new Response(null, { status: ++calls === 1 ? 503 : 200, headers: { 'Retry-After': header } }),
    });
    assert.equal((await fetch('https://weather.test')).status, 200);
    assert.equal(calls, 2);
  }
});

test('spacing and concurrency apply across independent requests, while other origins make progress', async () => {
  let active = 0;
  let peak = 0;
  const starts = [];
  const fetch = createProviderFetch({ maxConcurrent: 2, minIntervalMs: 15,
    fetch: async input => {
      if (new URL(String(input)).hostname === 'other.test') return new Response('other');
      active += 1;
      peak = Math.max(peak, active);
      starts.push(Date.now());
      await pause(40);
      active -= 1;
      return new Response('ok');
    },
  });
  const requests = Array.from({ length: 5 }, (_, i) => fetch(`https://weather.test/${i}`));
  assert.equal(await (await fetch('https://other.test')).text(), 'other');
  await Promise.all(requests);
  assert.equal(peak, 2);
  for (let i = 1; i < starts.length; i += 1) assert.ok(starts[i] - starts[i - 1] >= 13);
});

test('queued cancellation and queue overflow do not consume a request or strand permits', async () => {
  let finish;
  let calls = 0;
  const fetch = createProviderFetch({ minIntervalMs: 0, maxConcurrent: 1, maxQueueSize: 1,
    fetch: async () => {
      calls += 1;
      if (calls === 1) await new Promise(resolve => { finish = resolve; });
      return new Response('ok');
    },
  });
  const first = fetch('https://weather.test/one');
  await pause(0);
  const controller = new AbortController();
  const queued = fetch('https://weather.test/two', { signal: controller.signal });
  const cancelled = assert.rejects(queued, { name: 'AbortError' });
  await assert.rejects(fetch('https://weather.test/overflow'), /queue is full/);
  controller.abort();
  await cancelled;
  finish();
  await first;
  assert.equal((await fetch('https://weather.test/three')).status, 200);
  assert.equal(calls, 2);
});

test('caller cancellation interrupts backoff and a signal-ignoring custom fetch', async () => {
  let calls = 0;
  const fetch = fast(async () => {
    calls += 1;
    return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  });
  const controller = new AbortController();
  const pending = assert.rejects(fetch('https://weather.test', { signal: controller.signal }), { name: 'AbortError' });
  await pause(5);
  controller.abort();
  await pending;
  assert.equal(calls, 1);
  const hung = fast(() => new Promise(() => {}));
  await assert.rejects(hung('https://weather.test', { signal: AbortSignal.timeout(15) }), { name: 'TimeoutError' });
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(fetch('https://weather.test', { signal: aborted.signal }), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('attempt timeouts retry within the total budget and late responses are cancelled', async () => {
  let calls = 0;
  let cancelled = 0;
  const fetch = createProviderFetch({ minIntervalMs: 0, baseDelayMs: 0, attemptTimeoutMs: 10, maxElapsedMs: 200,
    fetch: async () => {
      if (++calls > 1) return new Response('recovered');
      await pause(50);
      return new Response(new ReadableStream({ cancel() { cancelled += 1; } }));
    },
  });
  assert.equal(await (await fetch('https://weather.test')).text(), 'recovered');
  await pause(60);
  assert.equal(calls, 2);
  assert.equal(cancelled, 1);
});

test('a successful stream is returned unchanged and is never replayed on body failure', async () => {
  let calls = 0;
  const response = new Response(new ReadableStream({ start(controller) { controller.error(new Error('stream broke')); } }), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
  const fetch = fast(async () => { calls += 1; return response; });
  const result = await fetch('https://weather.test/live');
  assert.equal(result, response);
  await assert.rejects(result.text(), /stream broke/);
  assert.equal(calls, 1);
});

test('origin overrides and invalid configuration are handled before network access', async () => {
  for (const options of [
    { maxAttempts: 0 }, { maxAttempts: 1.5 }, { maxConcurrent: 0 }, { minIntervalMs: -1 },
    { maxQueueSize: 0 }, { maxElapsedMs: Infinity }, { attemptTimeoutMs: 2 ** 32 },
    { origins: { 'https://weather.test/path': {} } },
  ]) assert.throws(() => createProviderFetch(options));
  const starts = [];
  const fetch = createProviderFetch({ minIntervalMs: 1000, origins: { 'https://weather.test': { minIntervalMs: 0 } },
    fetch: async () => { starts.push(Date.now()); return new Response('ok'); },
  });
  await fetch('https://weather.test/one');
  await fetch('https://weather.test/two');
  assert.ok(starts[1] - starts[0] < 500);
});

test('an aborted in-flight permit does not block the next request', async () => {
  let calls = 0;
  const fetch = createProviderFetch({ minIntervalMs: 0, maxConcurrent: 1, maxAttempts: 1,
    fetch: async () => {
      calls += 1;
      if (calls === 1) return new Promise(() => {});
      return new Response('ok');
    },
  });
  await assert.rejects(fetch('https://weather.test/stuck', { signal: AbortSignal.timeout(30) }), { name: 'TimeoutError' });
  assert.equal(await (await fetch('https://weather.test/next')).text(), 'ok');
  assert.equal(calls, 2);
});

test('in-flight upstream loads do not cross environment resolves', async () => {
  let release = () => {};
  let calls = 0;
  const fetch = fast(async () => {
    calls += 1;
    if (calls === 1) await new Promise(resolve => { release = resolve; });
    return new Response('ok');
  });
  const cache = memoryCache();
  const request = {
    url: 'https://weather.test/a', cacheKey: 'same', cacheTtlSeconds: 30, subject: 'a',
  };
  const first = fetchUpstreamText(resolveEnvironment({ fetch, cache, ...quiet }), request);
  await pause(0);
  const second = fetchUpstreamText(resolveEnvironment({ fetch, cache, ...quiet }), request);
  await pause(0);
  assert.equal(calls, 2);
  release();
  assert.equal(await first, 'ok');
  assert.equal(await second, 'ok');
});

test('environment defaults share limiter state, and explicit transports are not wrapped again', async () => {
  const mock = async () => new Response('ok');
  assert.equal(resolveEnvironment({ fetch: mock }).fetch, resolveEnvironment({ fetch: mock }).fetch);
  assert.equal(resolveEnvironment().fetch, resolveEnvironment().fetch);
  const managed = fast(mock);
  assert.equal(resolveEnvironment({ fetch: managed }).fetch, managed);
  let calls = 0;
  const retrying = fast(async () => { calls += 1; return new Response(null, { status: 503 }); });
  await assert.rejects(fetchUpstreamText(resolveEnvironment({ fetch: retrying, cache: memoryCache() }), {
    url: 'https://weather.test', cacheKey: 'transport-fixture', cacheTtlSeconds: 1, subject: 'fixture',
  }));
  assert.equal(calls, 3);
});

test('public adapter and handler entry points inject retries into upstream loaders', async () => {
  const metadata = { id: 'fixture', name: 'fixture', latitude: 40, longitude: 44, elevationM: 100, timeZone: 'UTC', pageUrl: null,
    capabilities: { gustLull: false, temperature: false, conditions: false, history: false },
    samplingWindowSeconds: null, recommendedPollSeconds: 60, sourceLabel: 'fixture',
  };
  const adapter = defineStationAdapter({ meta: () => metadata, load: async (_, { environment }) => {
    await environment.fetch('https://weather.test/adapter');
    throw new Error('No observation needed for this transport test');
  } });
  let calls = 0;
  const mock = async () => new Response(null, { status: ++calls % 2 === 1 ? 503 : 200 });
  await adapter({}, { environment: { ...quiet, fetch: mock } });
  assert.equal(calls, 2);
  const station = { vendor: 'custom', id: 'fixture', name: 'fixture', async load({ environment }) {
    await environment.fetch('https://weather.test/custom');
    throw new Error('No observation needed for this transport test');
  } };
  const environment = { ...quiet, fetch: mock };
  const current = await loadStationCurrent({ stations: [station], stationId: 'fixture', environment });
  assert.equal(current.station.status, 'unavailable');
  assert.equal(calls, 4);
  const handler = createStationFeedHandler({ stations: [station], environment });
  assert.equal((await handler(new Request('https://app.test/current?station=fixture'))).status, 200);
  assert.equal(calls, 6);
});

test('assertAllowedUpstreamUrl and providerFetch reject SSRF targets, IP literals, localhost and non-HTTPS origins', async () => {
  const blockedUrls = [
    'http://169.254.169.254/latest/meta-data/',
    'https://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1/admin',
    'https://127.0.0.1/admin',
    'http://127.0.0.1:8080/status',
    'https://[::1]/secret',
    'https://[fe80::1]/secret',
    'http://0x7f000001/',
    'http://2130706433/',
    'http://10.0.0.1/internal',
    'https://localhost/secret',
    'https://api.localhost/secret',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://printer.local/status',
    'https://intranet/data',
    'http://weather.test/insecure',
    'http://www.findu.com:8080/cgi-bin/rawwx.cgi',
    'file:///etc/passwd',
    'https://user:pass@weather.test/secret',
  ];

  for (const url of blockedUrls) {
    assert.throws(() => assertAllowedUpstreamUrl(url), `Expected ${url} to be rejected`);
  }

  // Legacy HTTP origins and public HTTPS hosts remain allowed.
  assert.equal(
    assertAllowedUpstreamUrl('http://www.findu.com/cgi-bin/rawwx.cgi').origin,
    'http://www.findu.com',
  );
  assert.equal(
    assertAllowedUpstreamUrl('http://odp.es.govt.nz/data.hts').origin,
    'http://odp.es.govt.nz',
  );
  assert.equal(
    assertAllowedUpstreamUrl('https://smn.conagua.gob.mx/data.json', {
      allowedHosts: ['conagua.gob.mx', '.conagua.gob.mx'],
    }).hostname,
    'smn.conagua.gob.mx',
  );
  assert.throws(
    () => assertAllowedUpstreamUrl('https://evil.example/data.json', { allowedHosts: ['.conagua.gob.mx'] }),
    /not in the allowed host list/,
  );

  let networkCalls = 0;
  const managed = fast(async () => {
    networkCalls += 1;
    return new Response('ok');
  });
  await assert.rejects(managed('http://169.254.169.254/latest/meta-data/'));
  await assert.rejects(managed('http://127.0.0.1/'));
  await assert.rejects(managed('https://localhost/'));
  assert.equal(networkCalls, 0);
});

test('providerFetch defaults redirect to manual and rejects cross-origin 302 redirects on keyed requests', async () => {
  const seenRedirects = [];
  let calls = 0;
  let cancelled = 0;
  const managed = fast(async (_input, init) => {
    calls += 1;
    seenRedirects.push(init?.redirect);
    return new Response(new ReadableStream({ cancel() { cancelled += 1; } }), {
      status: 302,
      headers: { location: 'https://evil.example/steal-key' },
    });
  });

  await assert.rejects(
    managed('https://api.synopticdata.com/v2/stations/latest?token=SECRET_TOKEN'),
    /cross-origin redirect/i,
  );
  assert.equal(calls, 1);
  assert.equal(cancelled, 1);
  assert.deepEqual(seenRedirects, ['manual']);

  // Keyed provider adapters fail closed on cross-origin 302 redirects without following them.
  const mkStation = (vendor, nativeId = 'test', locator = {}) => ({
    ...syntheticBaseStation,
    uid: `${vendor}:${nativeId}`,
    vendor,
    nativeId,
    locator,
  });

  const redirectCalls = [];
  const redirectEnv = {
    cache: memoryCache(),
    now: () => new Date('2026-10-27T12:00:00Z'),
    logger: () => {},
    fetch: async (input, init) => {
      redirectCalls.push({ url: String(input), redirect: init?.redirect });
      return new Response('', {
        status: 302,
        headers: { location: 'https://attacker.example/leak' },
      });
    },
  };

  assert.equal(
    (await loadSynopticStation({ station: mkStation('synoptic', 'KSEA'), token: 'secret-token' }, { environment: redirectEnv })).status,
    'unavailable',
  );
  assert.equal(
    (await loadWuPwsStation({ station: mkStation('wunderground', 'KTEST1'), apiKey: 'secret-wu-key' }, { environment: redirectEnv })).status,
    'unavailable',
  );
  assert.equal(
    (await loadHolfuyStation({ station: mkStation('holfuy', '1652'), password: 'secret-holfuy-pw' }, { environment: redirectEnv })).status,
    'unavailable',
  );
  assert.equal(
    (await loadAmbientStation(
      { station: mkStation('ambient', 'AA:BB:CC:DD:EE:FF'), apiKey: 'secret-ambient-api', applicationKey: 'secret-ambient-app' },
      { environment: redirectEnv },
    )).status,
    'unavailable',
  );
  assert.equal(redirectCalls.length, 4);
  assert.ok(redirectCalls.every(entry => entry.redirect === 'manual'));
});

test('locator-driven adapters reject untrusted hostnames, IP literals and non-HTTPS URLs before fetching', async () => {
  const mkStation = (vendor, locator) => ({
    ...syntheticBaseStation,
    uid: `${vendor}:ssrf-test`,
    vendor,
    nativeId: 'ssrf-test',
    timeZone: 'Etc/UTC',
    pageUrl: null,
    locator,
  });

  let fetchCount = 0;
  const env = {
    cache: memoryCache(),
    now: () => new Date('2026-10-27T12:00:00Z'),
    logger: () => {},
    fetch: async () => {
      fetchCount += 1;
      return new Response('{}');
    },
  };

  // CONAGUA: untrusted host and metadata IP in locator.endpointUrl
  for (const endpointUrl of [
    'https://untrusted.example/ema.json',
    'http://169.254.169.254/latest/meta-data/',
    'http://smn.conagua.gob.mx/ema.json',
  ]) {
    const st = mkStation('conagua', { endpointUrl });
    assert.equal((await loadConaguaStation({ station: st }, { environment: env })).status, 'unavailable');
    const cfg = conaguaProvider.toStationConfig(st);
    assert.equal(cfg.vendor, 'custom');
    assert.equal((await cfg.load({ environment: env, mode: 'current', historyHours: 1 })).reason, 'not_configured');
  }

  // Hilltop: untrusted host and metadata IP in locator.baseUrl
  for (const baseUrl of [
    'https://untrusted.example/data.hts',
    'http://169.254.169.254/data.hts',
    'http://127.0.0.1/data.hts',
    'http://hilltop.gw.govt.nz/data.hts',
  ]) {
    const st = mkStation('hilltop', { baseUrl, siteName: 'TestSite' });
    assert.equal((await loadHilltopStation({ station: st }, { environment: env })).status, 'unavailable');
  }

  // Campbell: IP literal, localhost and plain HTTP in locator.baseUrl
  for (const baseUrl of [
    'http://169.254.169.254/',
    'http://127.0.0.1/',
    'https://127.0.0.1/',
    'https://localhost/',
    'http://campbell.test/',
  ]) {
    const cfg = campbellConfigFromCatalogue(mkStation('campbell', { baseUrl, source: 'Loggernet:s1' }));
    assert.equal(cfg.vendor, 'custom');
    assert.equal((await cfg.load({ environment: env, mode: 'current', historyHours: 1 })).reason, 'not_configured');
  }

  // WeatherLink (unauthenticated): untrusted host and metadata IP in locator.endpointUrl
  for (const endpointUrl of [
    'https://untrusted.example/bulletin',
    'http://169.254.169.254/latest/meta-data/',
    'http://www.weatherlink.com/bulletin/data/test',
  ]) {
    const st = mkStation('weatherlink', { endpointUrl });
    assert.equal((await loadWeatherLinkStation({ station: st }, { environment: env })).status, 'unavailable');
  }

  // realtime_txt: IP literal, localhost and plain HTTP in locator.realtimeUrl
  for (const realtimeUrl of [
    'http://169.254.169.254/realtime.txt',
    'http://127.0.0.1/realtime.txt',
    'https://localhost/realtime.txt',
    'http://club.example/realtime.txt',
  ]) {
    const st = mkStation('realtime_txt', { realtimeUrl });
    assert.equal((await loadRealtimeTxtStation({ station: st }, { environment: env })).status, 'unavailable');
  }

  assert.equal(fetchCount, 0, 'Disallowed locator URLs must never trigger network requests');
});
