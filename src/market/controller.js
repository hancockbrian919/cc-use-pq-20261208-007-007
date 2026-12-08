import {normalizeQuery, queryKey, PAGE_SIZE} from './catalog.js';

// Async catalog coordinator for the page.
//
// Every condition change opens a new monotonic generation and aborts the
// previous in-flight request. A response is committed only when its generation
// is still the latest, so cancelled or slow work can never write back a result
// for a superseded filter. Rows, summary and pager for one committed view come
// from a single server query (the full catalog is filtered server-side with the
// shared catalog rules); selection snapshots live here and survive query changes.
export class CatalogController {
  constructor(options = {}) {
    this.pageSize = options.pageSize ?? PAGE_SIZE;
    this.endpoint = options.endpoint ?? '/api/catalog';
    this.debounceMs = options.debounceMs ?? 90;
    this.now = options.now ?? (() => performance.now());
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));

    this.query = normalizeQuery();
    this.page = 0;
    this.generation = 0;
    this.inFlight = null;
    this.debounceTimer = null;
    this.pendingValues = null;

    this.selection = new Map(); // id -> order snapshot chosen for comparison
    this.knownOrders = new Map(); // id -> order from every committed page
    this.detailId = null;

    this.committed = null;
    this.history = []; // committed operation evidence (performance timeline)
    this.inputs = []; // raw control interactions for last-input latency

    this.onCommit = null;
    this.onPending = null;
    this.onError = null;
  }

  recordInput(target, value) {
    const entry = {target, value: String(value), at: this.now()};
    this.inputs.push(entry);
    if (this.inputs.length > 256) this.inputs.shift();
    return entry;
  }

  // Coalesce rapid live edits (typing / quick selector changes) into one query.
  schedule(values) {
    this.pendingValues = {...(this.pendingValues ?? {}), ...values};
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      const pending = this.pendingValues;
      this.pendingValues = null;
      if (pending) void this.apply(pending, {source: 'live'});
    }, this.debounceMs);
    // The timer is unref'd where a Node test supplies one; browsers ignore this.
    if (typeof this.debounceTimer?.unref === 'function') this.debounceTimer.unref();
  }

  cancelScheduled() {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingValues = null;
  }

  // Apply immediately (form submit / initial load), superseding live debouncing.
  async apply(values = {}, {source = 'apply'} = {}) {
    this.cancelScheduled();
    const query = normalizeQuery({...this.query, ...values});
    this.query = query;
    this.page = 0;
    return this.#run({query, page: 0, source});
  }

  async movePage(delta) {
    const base = this.committed;
    if (!base) return null;
    const target = Math.min(Math.max(0, base.page + delta), Math.max(0, base.pages - 1));
    if (target === base.page) return base; // clamped at either end
    return this.#run({query: this.query, page: target, source: 'page'});
  }

  toggleSelection(order) {
    if (!order || typeof order.id !== 'string') throw new Error('订单不存在');
    if (this.selection.has(order.id)) {
      this.selection.delete(order.id);
    } else {
      if (!order.available) throw new Error('订单已关闭或不存在');
      if (this.selection.size >= 3) throw new Error('最多同时比选三个订单');
      this.selection.set(order.id, order);
      this.knownOrders.set(order.id, order);
    }
    return this.view();
  }

  getOrder(id) {
    return this.knownOrders.get(id) ?? this.selection.get(id) ?? null;
  }

  selectedOrders() {
    return [...this.selection.values()];
  }

  openDetail(id) {
    const order = this.getOrder(id);
    if (!order) throw new Error('订单不存在');
    this.detailId = id;
    return order;
  }

  closeDetail() {
    this.detailId = null;
  }

  view() {
    const selected = [...this.selection.keys()];
    const selectedOrders = [...this.selection.values()];
    if (!this.committed) {
      return {
        rows: [], summary: {count: 0, totalAmount: 0, sectors: {}},
        page: 0, pages: 0, seq: 0, queryKey: queryKey(this.query),
        selected, selectedOrders, status: 'loading',
      };
    }
    return {...this.committed, selected, selectedOrders};
  }

  #queryParams(query, page) {
    const params = new URLSearchParams();
    params.set('sector', query.sector);
    params.set('skill', query.skill);
    params.set('text', query.text);
    params.set('sort', query.sort);
    params.set('maxDuration', Number.isFinite(query.maxDuration) ? String(query.maxDuration) : '');
    params.set('availableOnly', String(query.availableOnly));
    params.set('page', String(page));
    params.set('pageSize', String(this.pageSize));
    return params;
  }

  async #run({query, page, source}) {
    const seq = ++this.generation;
    if (this.inFlight) {
      this.inFlight.abort.abort();
      this.inFlight = null;
    }
    const abort = new AbortController();
    this.inFlight = {seq, abort};
    const startedAt = this.now();
    const key = queryKey(query);
    this.onPending?.({seq, source, key, page, query});

    let data;
    try {
      const response = await this.fetchImpl(
        this.endpoint + '?' + this.#queryParams(query, page).toString(),
        {signal: abort.signal},
      );
      if (!response.ok) throw new Error('请求失败 ' + response.status);
      data = await response.json();
    } catch (error) {
      if (error?.name === 'AbortError' || seq !== this.generation) return null;
      this.onError?.(error, {seq, source});
      return null;
    }

    // A newer operation (or its abort) won the race: never commit this result.
    if (seq !== this.generation) return null;
    if (!data || !Array.isArray(data.rows) || !data.summary ||
        !Number.isInteger(data.page) || !Number.isInteger(data.pages) ||
        !Number.isInteger(data.count)) {
      this.onError?.(new Error('目录响应无效'), {seq, source});
      return null;
    }

    const committedAt = this.now();
    const evidence = {
      seq,
      source,
      key,
      page: data.page,
      requestedPage: data.requestedPage ?? page,
      pages: data.pages,
      count: data.count,
      totalAmount: data.summary.totalAmount,
      startedAt,
      committedAt,
      latencyMs: committedAt - startedAt,
    };
    const view = {
      rows: data.rows,
      summary: data.summary,
      count: data.count,
      page: data.page,
      pages: data.pages,
      seq,
      queryKey: key,
      evidence,
      status: 'ready',
    };
    this.committed = view;
    this.page = data.page;
    for (const order of view.rows) this.knownOrders.set(order.id, order);
    this.history.push(evidence);
    if (this.history.length > 100) this.history.shift();
    if (this.inFlight?.seq === seq) this.inFlight = null;
    this.onCommit?.(view);
    return view;
  }
}
