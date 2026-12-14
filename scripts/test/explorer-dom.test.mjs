/**
 * Execute the shipped Explorer bundle (web/app.ts) against lightweight DOM and
 * MapLibre doubles to verify XSS safety, wind formatting, server-time anchored
 * freshness, batch polling, error surfacing, and antimeridian bounds.
 */
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import {
  STATION_SCHEMA_VERSION,
  parseStationCatalogueJson,
  parseStationFeedJson,
} from '@stations/contracts';
import { root } from '../workspace.mjs';

const SERVED_AT_MS = Date.parse('2026-10-27T12:00:00Z');

const compiled = await build({
  entryPoints: [resolve(root, 'web/app.ts')],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: ['es2022'],
  write: false,
  plugins: [
    {
      name: 'explorer-test-doubles',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^@azohra\/meteo\.station\/elements\/register$/ }, () => ({
          path: 'meteo-register-stub',
          namespace: 'stub',
        }));
        pluginBuild.onResolve({ filter: /^maplibre-gl$/ }, () => ({
          path: 'maplibre-stub',
          namespace: 'stub',
        }));
        pluginBuild.onLoad({ filter: /^meteo-register-stub$/, namespace: 'stub' }, () => ({
          contents: 'export {};',
          loader: 'js',
        }));
        pluginBuild.onLoad({ filter: /^maplibre-stub$/, namespace: 'stub' }, () => ({
          contents: `
            const hooks = globalThis.__maplibreTestHooks;
            export const setWorkerUrl = url => hooks.setWorkerUrl(url);
            export class NavigationControl {
              constructor(options) { this.options = options; }
            }
            export class Popup {
              constructor(options) {
                this.options = options;
                this.lngLat = null;
                this.domContent = null;
                this.addedTo = null;
                hooks.popups.push(this);
              }
              setLngLat(lngLat) { this.lngLat = lngLat; return this; }
              setHTML() {
                hooks.setHtmlCalls += 1;
                throw new Error('Popup.setHTML must never be called');
              }
              setDOMContent(node) {
                hooks.setDomContentCalls += 1;
                this.domContent = node;
                return this;
              }
              addTo(map) { this.addedTo = map; return this; }
            }
            export class Map {
              constructor(options) {
                this.options = options;
                this.sources = new globalThis.Map();
                this.layers = new globalThis.Map();
                this.listeners = [];
                this.zoom = options.zoom ?? 7;
                this.canvas = { style: {} };
                hooks.map = this;
              }
              addControl() {}
              getSource(id) { return this.sources.get(id); }
              addSource(id, spec) {
                const source = {
                  spec,
                  data: spec.data ?? null,
                  setData(data) { this.data = data; },
                };
                this.sources.set(id, source);
              }
              getLayer(id) { return this.layers.get(id); }
              addLayer(spec) { this.layers.set(spec.id, spec); }
              setLayoutProperty() {}
              getCanvas() { return this.canvas; }
              getZoom() { return this.zoom; }
              easeTo(opts) { if (opts.zoom !== undefined) this.zoom = opts.zoom; }
              jumpTo(opts) { if (opts.zoom !== undefined) this.zoom = opts.zoom; }
              getBounds() {
                const [west, south, east, north] = hooks.bounds;
                return {
                  getWest: () => west,
                  getSouth: () => south,
                  getEast: () => east,
                  getNorth: () => north,
                };
              }
              on(event, layerOrHandler, maybeHandler) {
                if (typeof layerOrHandler === 'function') {
                  this.listeners.push({ event, layer: null, handler: layerOrHandler });
                } else {
                  this.listeners.push({ event, layer: layerOrHandler, handler: maybeHandler });
                }
              }
            }
          `,
          loader: 'js',
        }));
      },
    },
  ],
});

const appSource = compiled.outputFiles[0].text;

class TextNode {
  constructor(data) {
    this.tagName = '#TEXT';
    this.data = String(data);
    this.parentNode = null;
  }
  get textContent() {
    return this.data;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
}

class Element {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.className = '';
    this.id = '';
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.style = {};
    this.classList = {
      contains: name => this.className.split(/\s+/).includes(name),
      add: (...names) => {
        this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(' ');
      },
      remove: (...names) => {
        this.className = this.className
          .split(/\s+/)
          .filter(name => !names.includes(name))
          .join(' ');
      },
    };
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = String(value);
    if (name === 'hidden') this.hidden = true;
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  appendChild(child) {
    child.remove();
    this.children.push(child);
    child.parentNode = this;
    return child;
  }
  append(...nodes) {
    for (const node of nodes) {
      this.appendChild(typeof node === 'string' ? new TextNode(node) : node);
    }
  }
  replaceChildren(...nodes) {
    for (const child of [...this.children]) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  get textContent() {
    return this.children.map(child => child.textContent).join('');
  }
  set textContent(value) {
    this.replaceChildren();
    if (value !== '' && value !== null && value !== undefined) {
      this.appendChild(new TextNode(String(value)));
    }
  }
  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  dispatchEvent(type, event = {}) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function walkElements(node, out = []) {
  for (const child of node.children ?? []) {
    if (child.tagName && child.tagName !== '#TEXT') {
      out.push(child);
      walkElements(child, out);
    }
  }
  return out;
}

function makeCatalogueStation(overrides = {}) {
  return {
    uid: 'holfuy:100',
    vendor: 'holfuy',
    nativeId: '100',
    name: 'Tiger Launch',
    latitude: 47.5,
    longitude: -122.0,
    elevationM: 600,
    country: 'US',
    region: 'WA',
    timeZone: 'America/Los_Angeles',
    pageUrl: null,
    capabilities: { gustLull: true, temperature: true, conditions: false, history: true },
    samplingWindowSeconds: 60,
    recommendedPollSeconds: 60,
    category: 'freeflight',
    locator: {},
    ...overrides,
  };
}

function makeLiveStation(uid, overrides = {}) {
  const { reading: readingOverrides, ...rest } = overrides;
  return {
    id: uid,
    name: 'Tiger Launch',
    sourceLabel: 'Holfuy',
    pageUrl: null,
    latitude: 47.5,
    longitude: -122.0,
    timeZone: 'America/Los_Angeles',
    elevationM: 600,
    capabilities: { gustLull: true, temperature: true, conditions: false, history: true },
    samplingWindowSeconds: 60,
    recommendedPollSeconds: 60,
    status: 'ok',
    reading: {
      observedAt: new Date(SERVED_AT_MS - 120_000).toISOString(),
      windAvgMps: 5,
      windDirectionDeg: 270,
      windGustMps: 7,
      windLullMps: null,
      temperatureC: 15,
      windChillC: null,
      conditions: null,
      ...readingOverrides,
    },
    history: null,
    ...rest,
  };
}

function makeCatalogueDoc(stations) {
  const doc = {
    schemaVersion: 1,
    generatedAt: new Date(SERVED_AT_MS).toISOString(),
    regions: ['US', 'NZ'],
    stations,
  };
  assert.ok(parseStationCatalogueJson(JSON.stringify(doc)), 'catalogue fixture must satisfy contract');
  return doc;
}

function makeFeedDoc(stations, servedAtMs = SERVED_AT_MS) {
  const doc = {
    schemaVersion: STATION_SCHEMA_VERSION,
    servedAt: new Date(servedAtMs).toISOString(),
    primaryStationId: stations[0]?.id ?? null,
    stations,
  };
  assert.ok(parseStationFeedJson(JSON.stringify(doc)), 'feed fixture must satisfy contract');
  return doc;
}

async function flushMicrotasks(turns = 12) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise(resolveImmediate => setImmediate(resolveImmediate));
  }
}

function createExplorerHarness({
  catalogueStations,
  feedHandler,
  bounds = [-124, 46, -120, 49],
  initialUnits = 'metric',
  dateNowOffsetMs = 0,
}) {
  const elements = new Map();
  const docListeners = new Map();
  const document = {
    visibilityState: 'visible',
    createElement(tag) {
      return new Element(tag, document);
    },
    createTextNode(text) {
      return new TextNode(text);
    },
    getElementById(id) {
      return elements.get(id) ?? null;
    },
    addEventListener(type, listener) {
      const list = docListeners.get(type) ?? [];
      list.push(listener);
      docListeners.set(type, list);
    },
    dispatchEvent(type) {
      for (const listener of docListeners.get(type) ?? []) {
        listener({});
      }
    },
  };

  const ids = [
    ['unit-system', 'select'],
    ['preset-select', 'select'],
    ['country-select', 'select'],
    ['category-select', 'select'],
    ['vendor-select', 'select'],
    ['station-search', 'input'],
    ['poll-viewport-btn', 'button'],
    ['catalogue-summary', 'p'],
    ['explorer-notice', 'p'],
    ['viewport-status', 'span'],
    ['station-title', 'h2'],
    ['station-subtitle', 'p'],
    ['station-meta-dl', 'dl'],
    ['station-extra-dl', 'dl'],
    ['station-details', 'details'],
    ['live-card-mount', 'div'],
    ['stations-table-body', 'tbody'],
    ['stations-map', 'div'],
  ];
  for (const [id, tag] of ids) {
    const el = new Element(tag, document);
    el.setAttribute('id', id);
    if (id === 'explorer-notice' || id === 'station-details') el.hidden = true;
    elements.set(id, el);
  }

  const storage = new Map([['stations-units', initialUnits]]);
  const localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
  };

  let monotonicMs = 1_000;
  let currentDateNowMs = SERVED_AT_MS + dateNowOffsetMs;
  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(currentDateNowMs);
      else super(...args);
    }
    static now() {
      return currentDateNowMs;
    }
  }

  let nextTimerId = 1;
  const activeIntervals = new Map();
  const fakeSetInterval = (fn, ms) => {
    const id = nextTimerId++;
    activeIntervals.set(id, { fn, ms });
    return id;
  };
  const fakeClearInterval = id => {
    activeIntervals.delete(id);
  };

  const maplibreHooks = {
    bounds: [...bounds],
    map: null,
    popups: [],
    setHtmlCalls: 0,
    setDomContentCalls: 0,
    setWorkerUrl() {},
  };

  const fetchCalls = [];
  const catalogueDoc = makeCatalogueDoc(catalogueStations);
  const fakeFetch = async input => {
    const url = new URL(String(input), 'http://127.0.0.1');
    fetchCalls.push(url);
    if (url.pathname.endsWith('/catalogue')) {
      return new Response(JSON.stringify(catalogueDoc), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname.endsWith('/feed')) {
      return feedHandler(url);
    }
    return new Response('not found', { status: 404 });
  };

  const sandbox = {
    document,
    localStorage,
    fetch: fakeFetch,
    performance: { now: () => monotonicMs },
    Date: FakeDate,
    URL,
    URLSearchParams,
    Response,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    console,
    Map,
    Set,
    Promise,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Error,
    RangeError,
    __maplibreTestHooks: maplibreHooks,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  runInNewContext(appSource, sandbox, { filename: 'web/app.ts' });

  const emitMapEvent = async (event, layer, payload) => {
    for (const listener of maplibreHooks.map.listeners) {
      if (listener.event === event && listener.layer === layer) {
        await listener.handler(payload);
      }
    }
    await flushMicrotasks();
  };

  return {
    document,
    elements,
    maplibreHooks,
    fetchCalls,
    activeIntervals,
    emitMapEvent,
    setBounds(nextBounds) {
      maplibreHooks.bounds = [...nextBounds];
    },
    advanceMonotonicMs(deltaMs) {
      monotonicMs += deltaMs;
    },
    tickIntervals() {
      for (const { fn } of [...activeIntervals.values()]) fn();
    },
    getTableRows() {
      return elements.get('stations-table-body').children.map(tr =>
        tr.children.map(td => td.textContent),
      );
    },
    getMetaMap() {
      const children = elements.get('station-meta-dl').children;
      const map = new Map();
      for (let i = 0; i < children.length; i += 2) {
        map.set(children[i].textContent, children[i + 1].textContent);
      }
      return map;
    },
  };
}

test('marker click renders XSS station name as inert DOM text and reuses a single Popup', async () => {
  const xssName = '<img src=x onerror=alert(1)>';
  const stations = [
    makeCatalogueStation({ uid: 'cwop:XSS1', vendor: 'cwop', nativeId: 'XSS1', name: xssName }),
    makeCatalogueStation({ uid: 'holfuy:200', vendor: 'holfuy', nativeId: '200', name: 'Safe Ridge' }),
  ];

  const harness = createExplorerHarness({
    catalogueStations: stations,
    feedHandler: url => {
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
      return new Response(JSON.stringify(makeFeedDoc(ids.map(id => makeLiveStation(id)))), {
        status: 200,
      });
    },
  });

  await harness.emitMapEvent('load', null);
  await harness.emitMapEvent('click', 'stations-Point', {
    features: [
      {
        geometry: { type: 'Point', coordinates: [-122.0, 47.5] },
        properties: { uid: 'cwop:XSS1', name: xssName, vendor: 'cwop' },
      },
    ],
  });

  assert.equal(harness.maplibreHooks.setHtmlCalls, 0);
  assert.equal(harness.maplibreHooks.setDomContentCalls, 1);
  assert.equal(harness.maplibreHooks.popups.length, 1);

  const popupNode = harness.maplibreHooks.popups[0].domContent;
  assert.ok(popupNode, 'popup DOM node should be set');
  assert.equal(popupNode.textContent, `${xssName}cwop`);
  const tags = walkElements(popupNode).map(el => el.tagName);
  assert.ok(!tags.includes('IMG'), 'XSS payload must not create an <img> element');
  assert.ok(!tags.includes('SCRIPT'), 'XSS payload must not create a <script> element');

  await harness.emitMapEvent('click', 'stations-Point', {
    features: [
      {
        geometry: { type: 'Point', coordinates: [-122.0, 47.5] },
        properties: { uid: 'holfuy:200', name: 'Safe Ridge', vendor: 'holfuy' },
      },
    ],
  });
  assert.equal(harness.maplibreHooks.popups.length, 1, 'subsequent clicks must reuse the same Popup');
  assert.equal(harness.maplibreHooks.popups[0].domContent.textContent, 'Safe Ridgeholfuy');
});

test('formatWind handles VRB 12g22 kt, 0 m/s @ 180°, and 359.8° with zero gust accurately', async () => {
  const KNOT_TO_MPS = 1852 / 3600;
  const stations = [
    makeCatalogueStation({ uid: 'awc:KVRB', vendor: 'awc', nativeId: 'KVRB', name: '1-Variable' }),
    makeCatalogueStation({ uid: 'awc:KCLM', vendor: 'awc', nativeId: 'KCLM', name: '2-CalmDir' }),
    makeCatalogueStation({ uid: 'awc:K360', vendor: 'awc', nativeId: 'K360', name: '3-Wrap360' }),
  ];

  const readingsById = {
    'awc:KVRB': makeLiveStation('awc:KVRB', {
      reading: {
        windAvgMps: 12 * KNOT_TO_MPS,
        windGustMps: 22 * KNOT_TO_MPS,
        windDirectionDeg: null,
      },
    }),
    'awc:KCLM': makeLiveStation('awc:KCLM', {
      reading: {
        windAvgMps: 0,
        windGustMps: null,
        windDirectionDeg: 180,
      },
    }),
    'awc:K360': makeLiveStation('awc:K360', {
      reading: {
        windAvgMps: 5,
        windGustMps: 0,
        windDirectionDeg: 359.8,
      },
    }),
  };

  const harness = createExplorerHarness({
    catalogueStations: stations,
    initialUnits: 'metric',
    feedHandler: url => {
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
      return new Response(
        JSON.stringify(makeFeedDoc(ids.map(id => readingsById[id]))),
        { status: 200 },
      );
    },
  });

  await harness.emitMapEvent('load', null);
  harness.elements.get('poll-viewport-btn').dispatchEvent('click');
  await flushMicrotasks();

  const rowsByName = new Map(harness.getTableRows().map(cols => [cols[0], cols]));
  assert.equal(rowsByName.get('1-Variable')[5], 'Variable / dir unavailable · 22 g41 km/h');
  assert.equal(rowsByName.get('2-CalmDir')[5], 'Calm');
  assert.equal(rowsByName.get('3-Wrap360')[5], 'N (0°) · 18 km/h');
});

test('freshness anchors to servedAt under skewed Date.now() and advances on visibility-gated 30s timer', async () => {
  const stations = [
    makeCatalogueStation({ uid: 'holfuy:100', name: 'Skew Station', category: 'freeflight' }),
  ];

  const harness = createExplorerHarness({
    catalogueStations: stations,
    // Device clock is 4 hours fast relative to server time.
    dateNowOffsetMs: 4 * 60 * 60_000,
    feedHandler: () =>
      new Response(
        JSON.stringify(
          makeFeedDoc([
            makeLiveStation('holfuy:100', {
              reading: { observedAt: new Date(SERVED_AT_MS - 2 * 60_000).toISOString() },
            }),
          ]),
        ),
        { status: 200 },
      ),
  });

  await harness.emitMapEvent('load', null);

  assert.equal(harness.getTableRows()[0][7], 'Live · 2m ago');
  assert.equal(harness.getMetaMap().get('Pilot freshness'), 'Live · 2m ago');
  assert.equal(harness.activeIntervals.size, 1);
  assert.equal([...harness.activeIntervals.values()][0].ms, 30_000);

  // Advance monotonic clock by 3 minutes (total age 5m > 4m freeflight live threshold).
  harness.advanceMonotonicMs(3 * 60_000);
  harness.tickIntervals();
  assert.equal(harness.getTableRows()[0][7], 'Aging · 5m ago');
  assert.equal(harness.getMetaMap().get('Pilot freshness'), 'Aging · 5m ago');

  // Hiding the tab stops the 30s interval timer.
  harness.document.visibilityState = 'hidden';
  harness.document.dispatchEvent('visibilitychange');
  assert.equal(harness.activeIntervals.size, 0);

  // Becoming visible again immediately refreshes stale age and re-arms the 30s timer.
  harness.advanceMonotonicMs(11 * 60_000);
  harness.document.visibilityState = 'visible';
  harness.document.dispatchEvent('visibilitychange');
  assert.equal(harness.activeIntervals.size, 1);
  assert.equal(harness.getTableRows()[0][7], 'Stale · 16m ago');
  assert.equal(harness.getMetaMap().get('Pilot freshness'), 'Stale · 16m ago');
});

test('pollVisibleStations sends 2x30 history=0 batches, updates sidebar directly, and surfaces poll failures', async () => {
  const stations = Array.from({ length: 65 }, (_, idx) =>
    makeCatalogueStation({
      uid: `holfuy:${String(idx + 1).padStart(3, '0')}`,
      nativeId: String(idx + 1).padStart(3, '0'),
      name: `Station ${String(idx + 1).padStart(3, '0')}`,
      latitude: 47.2 + idx * 0.01,
      longitude: -122.0,
    }),
  );

  let failNextFeed = false;
  let feedWindMps = 4;
  const harness = createExplorerHarness({
    catalogueStations: stations,
    feedHandler: url => {
      if (failNextFeed) {
        return new Response('upstream failure', { status: 502 });
      }
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
      return new Response(
        JSON.stringify(
          makeFeedDoc(ids.map(id => makeLiveStation(id, { reading: { windAvgMps: feedWindMps } }))),
        ),
        { status: 200 },
      );
    },
  });

  await harness.emitMapEvent('load', null);
  // Initial load fetches catalogue + initial selected station feed.
  harness.fetchCalls.length = 0;

  feedWindMps = 8;
  harness.elements.get('poll-viewport-btn').dispatchEvent('click');
  await flushMicrotasks();

  // Exactly 2 batched /feed requests of 30 with history=0 — no redundant 3rd request for selectedStationUid.
  const feedCalls = harness.fetchCalls.filter(url => url.pathname.endsWith('/feed'));
  assert.equal(feedCalls.length, 2);
  for (const call of feedCalls) {
    assert.equal(call.searchParams.get('history'), '0');
    assert.equal(call.searchParams.get('ids').split(',').length, 30);
  }
  assert.ok(
    harness.elements.get('viewport-status').textContent.includes('Polled 60 of 65 in view'),
    `unexpected viewport-status: ${harness.elements.get('viewport-status').textContent}`,
  );
  assert.equal(harness.elements.get('explorer-notice').hidden, true);
  // Sidebar card was updated directly from batch data.
  const mountedFeedEl = harness.elements.get('live-card-mount').children[0];
  assert.equal(mountedFeedEl.feed.stations[0].reading.windAvgMps, 8);

  // Now fail the next poll and verify notice + table status badges surface the failure.
  failNextFeed = true;
  harness.elements.get('poll-viewport-btn').dispatchEvent('click');
  await flushMicrotasks();

  assert.equal(harness.elements.get('explorer-notice').hidden, false);
  assert.ok(
    harness.elements.get('explorer-notice').textContent.includes('HTTP 502'),
    `expected HTTP 502 in notice, got: ${harness.elements.get('explorer-notice').textContent}`,
  );
  const firstRowObsCell = harness.elements.get('stations-table-body').children[0].children[7];
  assert.ok(
    firstRowObsCell.textContent.includes('Refresh failed'),
    `expected Refresh failed badge in row, got: ${firstRowObsCell.textContent}`,
  );
  const badges = walkElements(firstRowObsCell).filter(el => el.classList.contains('badge-error'));
  assert.equal(badges.length, 1);

  // A subsequent successful poll clears the notice and Refresh failed badges.
  failNextFeed = false;
  harness.elements.get('poll-viewport-btn').dispatchEvent('click');
  await flushMicrotasks();
  assert.equal(harness.elements.get('explorer-notice').hidden, true);
  assert.ok(!harness.getTableRows()[0][7].includes('Refresh failed'));
});

test('NZ + Chatham Islands dateline bounds include stations on both sides of 180°', async () => {
  const stations = [
    makeCatalogueStation({
      uid: 'holfuy:nz-wlg',
      nativeId: 'nz-wlg',
      name: 'Wellington NZ',
      latitude: -41.29,
      longitude: 174.78,
      country: 'NZ',
    }),
    makeCatalogueStation({
      uid: 'holfuy:nz-cht',
      nativeId: 'nz-cht',
      name: 'Chatham Islands',
      latitude: -43.95,
      longitude: -176.55,
      country: 'NZ',
    }),
    makeCatalogueStation({
      uid: 'holfuy:au-syd',
      nativeId: 'au-syd',
      name: 'Sydney AU',
      latitude: -33.87,
      longitude: 151.21,
      country: null,
    }),
    makeCatalogueStation({
      uid: 'holfuy:us-sea',
      nativeId: 'us-sea',
      name: 'Seattle US',
      latitude: 47.5,
      longitude: -122.3,
      country: 'US',
    }),
  ];

  const harness = createExplorerHarness({
    catalogueStations: stations,
    // MapLibre unwrapped bounds crossing +180° covering NZ + Chatham Islands.
    bounds: [172, -47, 186, -33],
    feedHandler: url => {
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
      return new Response(JSON.stringify(makeFeedDoc(ids.map(id => makeLiveStation(id)))), {
        status: 200,
      });
    },
  });

  await harness.emitMapEvent('load', null);
  const visibleNames = harness.getTableRows().map(cols => cols[0]);
  assert.deepEqual(visibleNames, ['Chatham Islands', 'Wellington NZ']);

  // Also verify bounds panned one full world east (234..242 => -126..-118) still find Seattle.
  harness.setBounds([234, 46, 242, 50]);
  await harness.emitMapEvent('moveend', null);
  assert.deepEqual(harness.getTableRows().map(cols => cols[0]), ['Seattle US']);
});
