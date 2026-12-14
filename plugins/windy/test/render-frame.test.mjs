import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { compile, preprocess } from 'svelte/compiler';
import ts from 'typescript';

const nodeRequire = createRequire(import.meta.url);

class FakeNode {
  constructor(nodeType, text = '') {
    this.nodeType = nodeType;
    this._data = text;
    this.parentNode = null;
    this.childNodes = [];
  }
  get ownerDocument() {
    return globalThis.document;
  }
  getRootNode() {
    return globalThis.document;
  }
  get data() {
    return this._data;
  }
  set data(value) {
    this._data = String(value);
  }
  get textContent() {
    if (this.nodeType === 3) return this._data;
    return this.childNodes.map(child => child.textContent).join('');
  }
  set textContent(value) {
    if (this.nodeType === 3) {
      this._data = String(value);
      return;
    }
    this.childNodes = value ? [new FakeNode(3, String(value))] : [];
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child, anchor) {
    if (!anchor) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(anchor);
    child.parentNode = this;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
}

class FakeElement extends FakeNode {
  constructor(tagName) {
    super(1);
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
    this.checked = false;
    this.disabled = false;
    this.value = '';
    this.selected = false;
    this.classList = {
      add() {},
      remove() {},
      toggle() {},
      contains: () => false,
    };
  }
  get options() {
    return this.childNodes.filter(child => child.tagName === 'OPTION');
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  addEventListener(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(handler);
  }
  removeEventListener(event, handler) {
    this.listeners.get(event)?.delete(handler);
  }
  dispatchEvent(event) {
    for (const handler of this.listeners.get(event.type) ?? []) {
      handler.call(this, event);
    }
  }
  querySelector(selector) {
    const matches = node => {
      if (node.nodeType !== 1) return false;
      if (selector === 'input[type="checkbox"]') {
        return node.tagName === 'INPUT' && node.getAttribute('type') === 'checkbox';
      }
      return node.tagName.toLowerCase() === selector.toLowerCase();
    };
    const walk = node => {
      for (const child of node.childNodes) {
        if (matches(child)) return child;
        const nested = walk(child);
        if (nested) return nested;
      }
      return null;
    };
    return walk(this);
  }
}

let compiledPromise;
async function compilePluginComponent() {
  compiledPromise ??= (async () => {
    const source = await readFile(new URL('../src/plugin.svelte', import.meta.url), 'utf8');
    const preprocessed = await preprocess(
      source,
      {
        script({ content, attributes }) {
          if (attributes.lang !== 'ts') return { code: content };
          const transpiled = ts.transpileModule(content, {
            compilerOptions: {
              target: ts.ScriptTarget.ES2022,
              module: ts.ModuleKind.ESNext,
              verbatimModuleSyntax: true,
            },
          });
          return { code: transpiled.outputText };
        },
      },
      { filename: 'plugin.svelte' },
    );
    const compiled = compile(preprocessed.code, {
      filename: 'plugin.svelte',
      generate: 'dom',
      dev: false,
    });
    const cjsCode = ts.transpileModule(compiled.js.code, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    }).outputText;
    return { ...compiled, cjsCode };
  })();
  return compiledPromise;
}

async function setup() {
  const compiled = await compilePluginComponent();
  const frames = new Map();
  let frameId = 0;
  let onChange;
  let onSelect;
  let onViewport;
  let colorForSpeed;
  const listeners = new Map();
  const docListeners = new Map();
  const calls = { updates: [], viewports: 0, popup: [], focused: 0, cleared: 0, recolored: 0, colorSamples: [] };

  const fakeHead = new FakeElement('head');
  const fakeDocument = {
    hidden: false,
    activeElement: null,
    head: fakeHead,
    createElement: tag => new FakeElement(tag),
    createTextNode: text => new FakeNode(3, text),
    createComment: text => new FakeNode(8, text),
    getElementById: () => null,
    addEventListener(event, handler) {
      if (!docListeners.has(event)) docListeners.set(event, new Set());
      docListeners.get(event).add(handler);
    },
    removeEventListener(event, handler) {
      docListeners.get(event)?.delete(handler);
    },
    dispatch(event) {
      for (const handler of docListeners.get(event) ?? []) handler();
    },
  };
  const fakeWindow = {
    requestAnimationFrame(callback) {
      const id = frameId++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) {
      frames.delete(id);
    },
    setInterval() {
      return 1;
    },
    clearInterval() {},
    addEventListener() {},
    removeEventListener() {},
  };

  const marker = {
    update(...args) { calls.updates.push(args); },
    viewportSettled() { calls.viewports++; },
    refreshColors() { calls.recolored++; },
    focus() {},
    clear() { calls.cleared++; },
  };
  const popup = {
    update(...args) { calls.popup.push(args); },
    close() {},
    focus() { calls.focused++; },
    destroy() {},
  };
  const bounds = { getWest: () => 0, getSouth: () => 0, getEast: () => 1, getNorth: () => 1 };
  const initial = { entries: [], selectedCount: 0, visibleTotal: 0, catalogueStatus: 'loading', catalogueError: null, capped: false };
  const data = { getSnapshot: () => initial, setViewport() {}, suspend() {}, resume() {}, refresh() {}, destroy() {} };

  const svelteInternal = nodeRequire('svelte/internal');
  const mocks = {
    svelte: {
      onMount(fn) {
        svelteInternal.get_current_component().$$.on_mount.push(fn);
      },
    },
    '@windy/map': { map: { getBounds: () => bounds } },
    '@windy/metrics': { __esModule: true, default: { wind: { metric: 'kt' } } },
    '@windy/broadcast': {
      __esModule: true,
      default: {
        on(event, callback) { listeners.set(event, callback); },
        off(event, callback) { if (listeners.get(event) === callback) listeners.delete(event); },
      },
    },
    '@windy/colors': {
      __esModule: true,
      default: {
        wind: {
          colorDark(speed, amount) {
            calls.colorSamples.push([speed, amount]);
            return 'rgb(1, 2, 3)';
          },
        },
      },
    },
    '@stations/client': { createStationsClient: () => ({}) },
    '@stations/contracts': { STATION_CATEGORIES: ['freeflight', 'mountain', 'synoptic', 'marine', 'pws'] },
    './data.ts': {
      DEFAULT_MAX_CONCURRENT_REQUESTS: 4,
      createWindyData(options) {
        onChange = options.onChange;
        return data;
      },
    },
    './persistence.ts': {
      createIndexedDbSnapshotStore: () => ({ load: () => null, save: () => {} }),
    },
    './markers.ts': {
      createStationMarkers(map, select, color) {
        onSelect = select;
        colorForSpeed = color;
        return marker;
      },
      listenToViewport(_map, callback) {
        onViewport = callback;
        return () => { onViewport = null; };
      },
    },
    './popup.ts': {
      createStationPopup: () => popup,
    },
  };

  const prevGlobals = {
    document: globalThis.document,
    window: globalThis.window,
    performance: globalThis.performance,
    CustomEvent: globalThis.CustomEvent,
  };
  globalThis.document = fakeDocument;
  globalThis.window = fakeWindow;
  globalThis.performance = { now: () => 1000 };
  globalThis.CustomEvent = class CustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };

  const customRequire = id => {
    if (id in mocks) return mocks[id];
    return nodeRequire(id);
  };

  const mod = { exports: {} };
  const factory = new Function('require', 'module', 'exports', 'process', compiled.cjsCode);
  factory(customRequire, mod, mod.exports, { env: { STATIONS_API_BASE_URL: 'https://stations.invalid' } });
  const PluginComponent = mod.exports.default;

  const target = new FakeElement('div');
  const component = new PluginComponent({ target });

  function flush() {
    const current = [...frames.values()];
    frames.clear();
    for (const callback of current) callback();
  }

  function setEnabled(nextEnabled) {
    const checkbox = target.querySelector('input[type="checkbox"]');
    assert.ok(checkbox, 'toggle checkbox is rendered');
    checkbox.checked = nextEnabled;
    checkbox.dispatchEvent({ type: 'change', target: checkbox });
  }

  function destroy() {
    component.$destroy();
    globalThis.document = prevGlobals.document;
    globalThis.window = prevGlobals.window;
    globalThis.performance = prevGlobals.performance;
    globalThis.CustomEvent = prevGlobals.CustomEvent;
  }

  return {
    compiled,
    calls,
    target,
    destroy,
    document: fakeDocument,
    frames,
    flush,
    listeners,
    colorForSpeed,
    setEnabled,
    triggerViewport: () => onViewport?.(),
    triggerMetric: () => listeners.get('metricChanged')?.(),
    triggerVisibility: () => fakeDocument.dispatch('visibilitychange'),
    onChange: next => onChange(next),
    onSelect: uid => onSelect(uid),
  };
}

test('plugin.svelte compiles cleanly via svelte/compiler without warnings', async () => {
  const compiled = await compilePluginComponent();
  assert.equal(compiled.warnings.length, 0, `Unexpected Svelte warnings: ${compiled.warnings.map(w => w.message).join('; ')}`);
  assert.ok(compiled.js.code.length > 0);
});

test('host wind colors are injected and gradient redraw listener is removed on destroy', async () => {
  const fixture = await setup();
  try {
    assert.equal(fixture.colorForSpeed(2.5), 'rgb(1, 2, 3)');
    assert.deepEqual(fixture.calls.colorSamples, [[2.5, 20]]);
    fixture.listeners.get('redrawLayers')();
    assert.equal(fixture.calls.recolored, 1);
  } finally {
    fixture.destroy();
  }
  assert.equal(fixture.listeners.has('redrawLayers'), false);
  assert.equal(fixture.listeners.has('metricChanged'), false);
});

test('snapshot, viewport, metric and selection emissions coalesce with latest data', async () => {
  const fixture = await setup();
  try {
    const { calls, frames, flush } = fixture;
    const first = { entries: [{ station: { uid: 'a' } }], selectedCount: 1, visibleTotal: 1, catalogueStatus: 'ready', catalogueError: null, capped: false };
    const latest = { entries: [{ station: { uid: 'b' } }], selectedCount: 1, visibleTotal: 1, catalogueStatus: 'ready', catalogueError: null, capped: false };
    fixture.onChange(first);
    fixture.onChange(latest);
    fixture.triggerMetric();
    fixture.triggerViewport();
    fixture.triggerViewport();
    fixture.document.activeElement = { classList: { contains: () => true } };
    fixture.onSelect('b');
    assert.equal(frames.size, 1);
    assert.equal(calls.updates.length, 0);
    flush();
    assert.equal(calls.updates.length, 1);
    assert.equal(calls.updates[0][0], latest.entries);
    assert.equal(calls.updates[0][3], 'b');
    assert.equal(calls.viewports, 1);
    assert.equal(calls.popup[0][0], latest.entries[0]);
    assert.equal(calls.focused, 1);
  } finally {
    fixture.destroy();
  }
});

test('hidden, disabled and destroyed lifecycle cancels pending frames', async () => {
  const fixture = await setup();
  try {
    const { calls, document, frames, flush } = fixture;
    assert.equal(frames.size, 1);
    document.hidden = true;
    fixture.triggerVisibility();
    assert.equal(frames.size, 0);
    fixture.onChange({ entries: [], selectedCount: 0, visibleTotal: 0, catalogueStatus: 'ready', catalogueError: null, capped: false });
    assert.equal(frames.size, 0);
    document.hidden = false;
    fixture.triggerVisibility();
    assert.equal(frames.size, 1);
    fixture.setEnabled(false);
    assert.equal(frames.size, 0);
    assert.equal(calls.cleared, 1);
    fixture.setEnabled(true);
    assert.equal(frames.size, 1);
    fixture.destroy();
    assert.equal(frames.size, 0);
    fixture.onChange({ entries: [], selectedCount: 0, visibleTotal: 0, catalogueStatus: 'ready', catalogueError: null, capped: false });
    assert.equal(frames.size, 0);
    flush();
    assert.equal(calls.updates.length, 0);
  } catch (error) {
    fixture.destroy();
    throw error;
  }
});

test('compiled Svelte reactive statements render refreshing, failed, and unavailable notices', async () => {
  const fixture = await setup();
  try {
    fixture.onChange({
      catalogueStatus: 'ready',
      catalogueError: null,
      selectedCount: 3,
      visibleTotal: 5,
      capped: false,
      entries: [
        { station: { uid: 'a' }, refreshing: true, status: 'ok' },
        { station: { uid: 'b' }, refreshing: false, status: 'refresh-failed', error: { kind: 'timeout' } },
        { station: { uid: 'c' }, refreshing: false, status: 'unavailable' },
      ],
    });
    // Svelte batches DOM updates in a microtask.
    await Promise.resolve();
    const text = fixture.target.textContent;
    assert.match(text, /Showing 3 of 5 visible stations\./);
    assert.match(text, /Loading or refreshing 1\./);
    assert.match(text, /1 station refresh failed\./);
    assert.match(text, /Some requests timed out\./);
    assert.match(text, /1 station unavailable\./);
  } finally {
    fixture.destroy();
  }
});
