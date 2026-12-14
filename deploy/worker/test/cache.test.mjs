import assert from 'node:assert/strict';
import test from 'node:test';
import { cachedResponse, cacheResponse } from '../cache.ts';

function realisticEdgeCache() {
  const entries = new Map();
  let putRejections = 0;
  return {
    entries,
    putRejections: () => putRejections,
    async match(key) {
      return entries.get(key.url)?.clone();
    },
    async put(key, response) {
      try {
        const bytes = await response.arrayBuffer();
        entries.set(key.url, new Response(bytes, { status: response.status, headers: response.headers }));
      } catch (error) {
        putRejections += 1;
        throw error;
      }
    },
  };
}

test('a stalled edge fill cancels its owned stream after the I/O budget', async () => {
  let cancelled = false;
  const source = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('partial')); },
    cancel() { cancelled = true; },
  });
  const cache = { put: () => new Promise(() => {}) };
  await cacheResponse(cache, new Request('https://stations.example/cache'), new Response(source), 30, 0, 5);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, true);
});

test('cancelling a failed cache fill leaves the client branch readable', async () => {
  const response = new Response('client response');
  const cache = { put: async () => { throw new Error('offline'); } };
  await cacheResponse(cache, new Request('https://stations.example/cache'), response.clone(), 30, 0, 5);
  assert.equal(await response.text(), 'client response');
});

test('slow stream aborted mid-cache-fill never commits a truncated 200 cache hit', async () => {
  const cache = realisticEdgeCache();
  const key = new Request('https://stations.example/api/stations/catalogue');
  const fullPayload = '{"stations":[{"uid":"awc:KSEA"}]}';
  const partialChunk = new TextEncoder().encode('{"stations":');
  let sentPartial = false;
  let cancelled = false;

  const slowStream = new ReadableStream({
    pull(controller) {
      if (!sentPartial) {
        sentPartial = true;
        controller.enqueue(partialChunk);
        return;
      }
      // Stall indefinitely after the first chunk.
      return new Promise(() => {});
    },
    cancel() {
      cancelled = true;
    },
  });

  const response = new Response(slowStream, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(fullPayload)),
      ETag: '"v1"',
    },
  });

  await cacheResponse(cache, key, response, 60, 1_000, 15);
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(cancelled, true, 'source reader is cancelled after erroring the cache stream');
  assert.equal(cache.putRejections(), 1, 'cache.put rejects instead of committing partial JSON');
  assert.equal(cache.entries.size, 0, 'truncated entry is never stored');
  assert.equal(await cachedResponse(cache, key, 2_000), null, 'next request gets a cache miss, not truncated 200');
});

test('early EOF shorter than Content-Length rejects cache fill instead of storing truncated 200', async () => {
  const cache = realisticEdgeCache();
  const key = new Request('https://stations.example/api/stations/catalogue');
  const truncatedStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"stations":'));
      controller.close();
    },
  });
  const response = new Response(truncatedStream, {
    status: 200,
    headers: {
      'Content-Length': '50',
      ETag: '"v1"',
    },
  });

  await cacheResponse(cache, key, response, 60, 1_000, 100);
  assert.equal(cache.putRejections(), 1);
  assert.equal(cache.entries.size, 0);
  assert.equal(await cachedResponse(cache, key, 2_000), null);

  // A complete body matching Content-Length still caches normally.
  const body = '{"stations":[]}';
  await cacheResponse(
    cache,
    key,
    new Response(body, { status: 200, headers: { 'Content-Length': String(body.length), ETag: '"v1"' } }),
    60,
    1_000,
    100,
  );
  const hit = await cachedResponse(cache, key, 2_000);
  assert.ok(hit);
  assert.equal(await hit.text(), body);
});
