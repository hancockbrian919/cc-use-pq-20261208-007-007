import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CatalogController} from '../src/market/controller.js';
import {queryCatalogPage, generateOrders} from '../src/market/catalog.js';

function jsonResponse(value) {
  return {ok: true, status: 200, json: async () => value};
}

function pageData(overrides = {}) {
  const orders = generateOrders(60);
  const result = queryCatalogPage(orders, {}, 0, 30);
  return {
    page: result.page,
    pages: result.pages,
    count: result.count,
    summary: result.summary,
    rows: result.rows,
    ...overrides,
  };
}

// A fetch stub whose requests expose AbortSignal and whose responses are
// resolved by the test, optionally rejecting with AbortError on cancellation.
function deferredFetch() {
  const requests = [];
  let sequence = 0;
  const fetchImpl = (url, init = {}) => {
    const id = ++sequence;
    const signal = init.signal;
    let resolveResponse;
    let reject;
    const promise = new Promise((res, rej) => {
      resolveResponse = res;
      reject = rej;
    });
    const request = {id, url, signal, resolve: resolveResponse, reject};
    if (signal) {
      signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }
    requests.push(request);
    return promise;
  };
  return {fetchImpl, requests};
}

test('initial apply requests the full-catalog query page and commits an atomic view', async () => {
  const {fetchImpl, requests} = deferredFetch();
  const controller = new CatalogController({fetchImpl, debounceMs: 0});
  const pending = controller.apply({}, {source: 'startup'});
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /^\/api\/catalog\?/);
  assert.match(requests[0].url, /page=0/);
  assert.match(requests[0].url, /pageSize=30/);
  requests[0].resolve(jsonResponse(pageData()));
  const view = await pending;
  assert.equal(view.rows.length, 30);
  assert.equal(view.summary.count, 54); // 60 deterministic orders, 6 closed by default
  assert.equal(view.count, 54);
  assert.equal(controller.view().pages, 2);
  assert.equal(controller.history.length, 1);
});

test('a newer generation aborts the older request and stale responses never commit', async () => {
  const {fetchImpl, requests} = deferredFetch();
  const controller = new CatalogController({fetchImpl, debounceMs: 0});

  const first = controller.apply({sector: 'industry'}, {source: 'submit'});
  const firstRequest = requests.at(-1);
  const second = controller.apply({sector: 'commerce'}, {source: 'submit'});
  const secondRequest = requests.at(-1);
  assert.notEqual(firstRequest.id, secondRequest.id);
  assert.equal(firstRequest.signal.aborted, true);

  // The newest result commits.
  secondRequest.resolve(jsonResponse(pageData({count: 3, pages: 1, rows: generateOrders(8).slice(0, 3)})));
  const secondView = await second;
  assert.equal(secondView.seq, 2);
  assert.equal(controller.committed.queryKey.split('|')[0], 'commerce');
  assert.equal(controller.history.length, 1);

  // Even if the cancelled response somehow resolves later, the generation guard
  // must prevent it from writing back over the newer filter.
  firstRequest.resolve(jsonResponse(pageData({count: 999, pages: 34, rows: []})));
  const firstView = await first;
  assert.equal(firstView, null);
  assert.equal(controller.committed.count, 3);
  assert.equal(controller.history.length, 1);
  assert.equal(controller.generation, 2);
});

test('out-of-order responses without abort are still discarded by generation', async () => {
  const requests = [];
  const fetchImpl = (url, init) => {
    let resolve;
    const promise = new Promise(res => { resolve = res; });
    requests.push({url, signal: init.signal, resolve});
    return promise;
  };
  const controller = new CatalogController({fetchImpl, debounceMs: 0});
  const slow = controller.apply({sort: 'amount'}, {source: 'live'});
  const slowRequest = requests[0];
  const fast = controller.apply({sort: 'recent'}, {source: 'submit'});
  const fastRequest = requests[1];

  fastRequest.resolve(jsonResponse(pageData({count: 10, pages: 1})));
  const fastView = await fast;
  assert.equal(fastView.count, 10);

  slowRequest.resolve(jsonResponse(pageData({count: 999, pages: 99})));
  const slowView = await slow;
  assert.equal(slowView, null);
  assert.equal(controller.committed.count, 10);
});

test('live edits coalesce into one latest query after the debounce window', async () => {
  const {fetchImpl, requests} = deferredFetch();
  const controller = new CatalogController({fetchImpl, debounceMs: 25});
  controller.schedule({sector: 'industry'});
  controller.schedule({sector: 'industry', maxDuration: '12'});
  controller.schedule({sector: 'commerce', maxDuration: '20', sort: 'amount'});
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(requests.length, 1);
  const url = requests[0].url;
  assert.match(url, /sector=commerce/);
  assert.match(url, /maxDuration=20/);
  assert.match(url, /sort=amount/);
  requests[0].resolve(jsonResponse(pageData()));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(controller.history.at(-1).source, 'live');
});

test('selection snapshots survive query changes and enforce the three-order cap', async () => {
  const {fetchImpl, requests} = deferredFetch();
  const controller = new CatalogController({fetchImpl, debounceMs: 0});
  const initial = controller.apply({}, {source: 'startup'});
  requests.at(-1).resolve(jsonResponse(pageData()));
  await initial;

  const [a, b, c] = controller.committed.rows;
  const view1 = controller.toggleSelection(a);
  assert.deepEqual(view1.selected, [a.id]);
  controller.toggleSelection(b);
  controller.toggleSelection(c);
  assert.equal(controller.selectedOrders().length, 3);
  const fourth = generateOrders(8)[3];
  assert.throws(() => controller.toggleSelection(fourth), /三个/);
  const closed = generateOrders(60)[0]; // OP-00001 is closed by the deterministic rule
  assert.equal(closed.available, false);
  assert.throws(() => controller.toggleSelection(closed), /关闭/);

  // Switch conditions to an empty result; the chosen orders still compare.
  const filtered = controller.apply({text: 'definitely-missing'});
  requests.at(-1).resolve(jsonResponse(pageData({count: 0, pages: 0, rows: [], summary: {count: 0, totalAmount: 0, sectors: {}}})));
  const view = await filtered;
  assert.equal(view.rows.length, 0);
  assert.equal(view.summary.count, 0);
  assert.deepEqual(controller.view().selected, [a.id, b.id, c.id]);
  assert.deepEqual(controller.selectedOrders().map(order => order.id), [a.id, b.id, c.id]);

  // Toggling a selected order off removes it from comparison.
  const afterRemove = controller.toggleSelection(a);
  assert.deepEqual(afterRemove.selected, [b.id, c.id]);
});

test('paging clamps to the committed range and carries the current query', async () => {
  const {fetchImpl, requests} = deferredFetch();
  const controller = new CatalogController({fetchImpl, debounceMs: 0});
  const initial = controller.apply({}, {source: 'startup'});
  requests.at(-1).resolve(jsonResponse(pageData())); // 55 orders -> 2 pages
  await initial;

  const p1 = controller.movePage(1);
  assert.match(requests.at(-1).url, /page=1/);
  requests.at(-1).resolve(jsonResponse(pageData({page: 1, pages: 2, rows: generateOrders(25).slice(0, 25)})));
  const view1 = await p1;
  assert.equal(view1.page, 1);

  // Moving beyond the last page clamps without a request.
  const clamped = await controller.movePage(5);
  assert.equal(clamped.page, 1);
  assert.equal(requests.length, 2);

  const back = controller.movePage(-1);
  assert.match(requests.at(-1).url, /page=0/);
  requests.at(-1).resolve(jsonResponse(pageData({page: 0, pages: 2})));
  await back;
  assert.equal(controller.committed.page, 0);
});

test('failed requests surface an error but do not replace committed state', async () => {
  let failNext = true;
  const fetchImpl = async () => {
    if (failNext) {
      failNext = false;
      throw new Error('network down');
    }
    return jsonResponse(pageData());
  };
  const errors = [];
  const controller = new CatalogController({fetchImpl, debounceMs: 0});
  controller.onError = error => errors.push(error.message);
  const failed = await controller.apply({sector: 'industry'});
  assert.equal(failed, null);
  assert.deepEqual(errors, ['network down']);
  assert.equal(controller.committed, null);

  const ok = await controller.apply({});
  assert.equal(ok.count, 54);
  assert.equal(errors.length, 1);
});
