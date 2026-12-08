import {selectOrders, summarizeOrders, queryKey, PAGE_SIZE} from '../market/catalog.js';

// Canonical scripted workload used by every Chromium stream sample and by the
// before/after comparison: the SAME control sequence and the SAME final query
// run against small and near-limit catalogs and against old/new releases.
//
// The sequence continuously mutates the three controls called out in the
// requirement: sector (行业), longest duration (最长工期) and sort (排序).
// It ends on a broad-ish query that still has several pages even for a 240-order
// catalog (94 matches / 4 pages) and hundreds of pages near the 12000 cap.
export const STREAM_STEPS = [
  {target: 'sector', kind: 'select', value: 'industry'},
  {target: 'maxDuration', kind: 'number', value: '12'},
  {target: 'sort', kind: 'select', value: 'duration'},
  {target: 'sector', kind: 'select', value: 'commerce'},
  {target: 'maxDuration', kind: 'number', value: '20'},
  {target: 'sort', kind: 'select', value: 'amount'},
  {target: 'sector', kind: 'select', value: 'industry'},
  {target: 'maxDuration', kind: 'number', value: '15'},
  {target: 'sort', kind: 'select', value: 'amount'},
  {target: 'sector', kind: 'select', value: ''},
];

export const STREAM_FINAL_QUERY = Object.freeze({
  sector: '',
  skill: '',
  text: '',
  sort: 'amount',
  maxDuration: '15',
  availableOnly: true,
});

const FORM_FIELDS = new Set(['sector', 'skill', 'text', 'maxDuration', 'sort', 'availableOnly']);

function round(value) {
  return Math.round(value * 100) / 100;
}

// Installed by the browser harness init script; kept here as the canonical
// recorder source so the workload timing has one definition.
export const inputRecorderInit = `
  (() => {
    window.marketInputs = [];
    const record = event => {
      const target = event.target;
      if (!target || !target.name || !${JSON.stringify([...FORM_FIELDS])}.includes(target.name)) return;
      window.marketInputs.push({
        target: target.name,
        value: target.type === 'checkbox' ? String(target.checked) : String(target.value ?? ''),
        at: performance.now(),
        type: event.type,
      });
      if (window.marketInputs.length > 512) window.marketInputs.shift();
    };
    document.addEventListener('input', record, true);
    document.addEventListener('change', record, true);
  })();
`;

async function readTimingEvidence(page, finalKey) {
  return page.evaluate(key => {
    const inputs = window.marketInputs ?? [];
    const lastInput = inputs.at(-1) ?? null;
    const controller = window.__market ?? null;
    const commits = controller?.history?.map(entry => ({
      seq: entry.seq,
      source: entry.source,
      key: entry.key,
      page: entry.page,
      pages: entry.pages,
      count: entry.count,
      startedAt: entry.startedAt,
      committedAt: entry.committedAt,
      latencyMs: entry.latencyMs,
    })) ?? [];
    const finalCommit = [...commits].reverse().find(entry => entry.key === key) ?? null;
    const filterStarts = performance.getEntriesByName('filter-start').map(entry => entry.startTime);
    const filterReady = performance.getEntriesByName('filter-ready').map(entry => entry.startTime);
    const lastLegacyFilter = filterReady.length
      ? {
          readyAt: filterReady.at(-1),
          durationMs: filterStarts.length ? filterReady.at(-1) - filterStarts.at(-1) : null,
        }
      : null;
    let lastLatencyMs = null;
    if (controller && finalCommit && controller.inputs.length) {
      const lastControllerInput = controller.inputs.at(-1);
      lastLatencyMs = Math.max(0, finalCommit.committedAt - lastControllerInput.at);
    } else if (lastLegacyFilter && lastInput) {
      lastLatencyMs = Math.max(0, lastLegacyFilter.readyAt - lastInput.at);
    }
    return {
      inputCount: inputs.length,
      lastInput: lastInput ? {target: lastInput.target, value: lastInput.value, at: lastInput.at} : null,
      commits,
      finalCommit,
      lastLegacyFilter,
      lastLatencyMs: lastLatencyMs === null ? null : Math.round(lastLatencyMs * 100) / 100,
    };
  }, finalKey);
}

export async function runStreamSequence(page, scenario, orders) {
  await page.evaluate(() => performance.mark('stream-start'));

  const hasController = await page.evaluate(() => Boolean(window.__market));
  const expected = selectOrders(orders, STREAM_FINAL_QUERY);
  const expectedIds = expected.map(order => order.id);
  const expectedTotal = summarizeOrders(expected).totalAmount;
  const finalKey = queryKey({
    ...STREAM_FINAL_QUERY,
    maxDuration: Number(STREAM_FINAL_QUERY.maxDuration),
  });
  const expectedPages = Math.ceil(expected.length / PAGE_SIZE);
  const gapMs = scenario.streamGapMs ?? 50;
  const requestedTurns = scenario.streamPageTurns ?? 3;

  // A selection made before the condition changes must survive every query and
  // still participate in comparison once the workload finishes.
  const initialIds = await page.locator('#results article')
    .evaluateAll(rows => rows.map(row => row.dataset.order));
  const selectedId = initialIds[0];
  if (!selectedId) throw new Error('stream workload needs an initial rendered order');
  const selectedTitle = await page.locator('[data-order="' + selectedId + '"] h2').textContent();
  await page.locator('[data-select="' + selectedId + '"]').click();
  await page.waitForFunction(() => document.getElementById('selection-count').textContent === '1');

  // Rapid continuous edits across sector / duration / sort.
  for (const step of STREAM_STEPS) {
    const control = page.locator('form [name="' + step.target + '"]');
    if (step.kind === 'select') {
      await control.selectOption(step.value);
    } else {
      await control.fill(step.value);
    }
    if (!hasController) {
      // Legacy release applies filters only through the explicit submit button;
      // drive the same inputs and the same apply gesture it requires.
      const readyBefore = await page.evaluate(
        () => performance.getEntriesByName('filter-ready').length,
      );
      await page.locator('#filter').click();
      await page.waitForFunction(
        count => performance.getEntriesByName('filter-ready').length > count,
        readyBefore,
        {timeout: 15000},
      );
    }
    if (gapMs > 0) await page.waitForTimeout(gapMs);
  }

  // The visible state must be exactly the LAST input's query, atomically
  // committed with its summary and pager.
  await page.waitForFunction(({count, ids, key, controllerPresent}) => {
    const grid = document.getElementById('results');
    if (grid.getAttribute('data-count') !== String(count)) return false;
    const rowIds = [...grid.querySelectorAll('article')].map(row => row.dataset.order);
    if (rowIds.join('|') !== ids.slice(0, 30).join('|')) return false;
    if (controllerPresent) {
      const committed = window.__market?.committed;
      if (!committed || committed.queryKey !== key) return false;
    }
    return true;
  }, {count: expected.length, ids: expectedIds, key: finalKey, controllerPresent: hasController},
  {timeout: 20000});

  const summaryText = await page.locator('#summary').textContent();
  const formattedTotal = new Intl.NumberFormat('zh-CN').format(expectedTotal);
  if (!summaryText.includes(formattedTotal)) {
    throw new Error('stream summary mismatch: "' + summaryText +
      '" does not contain expected total ¥' + formattedTotal);
  }

  const timing = await readTimingEvidence(page, finalKey);
  if (timing.lastLatencyMs === null || !(timing.lastLatencyMs >= 0)) {
    throw new Error('stream last-operation latency was not recorded');
  }

  // Paging after the rapid condition changes: each page label and row identity
  // must come from the same final valid filter.
  const pageTurns = [];
  let currentPage = 0;
  const turnLimit = Math.min(requestedTurns, Math.max(0, expectedPages - 1));
  for (let turn = 0; turn < turnLimit; turn++) {
    if (await page.locator('#next').isDisabled()) break;
    const targetPage = currentPage + 1;
    await page.locator('#next').click();
    await page.waitForFunction(({target, count, pages, ids}) => {
      const label = document.getElementById('page-number').textContent;
      if (label !== (target + 1) + ' / ' + pages) return false;
      const rowIds = [...document.querySelectorAll('#results article')].map(row => row.dataset.order);
      return rowIds.join('|') === ids.slice(target * 30, target * 30 + 30).join('|');
    }, {target: targetPage, count: expected.length, pages: expectedPages, ids: expectedIds},
    {timeout: 15000});
    currentPage = targetPage;
    const slice = expectedIds.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
    pageTurns.push({page: currentPage + 1, count: slice.length, firstId: slice[0]});
  }

  // The order chosen before the churn must still be comparable from its snapshot.
  const selectionCount = await page.locator('#selection-count').textContent();
  if (selectionCount !== '1') {
    throw new Error('selection did not survive stream conditions: count=' + selectionCount);
  }
  await page.locator('#compare').click();
  await page.waitForFunction(
    () => document.getElementById('panel').dataset.comparisonCount === '1',
    null,
    {timeout: 15000},
  );
  const comparisonRows = await page.locator('#panel table tr').count();
  if (comparisonRows !== 2) throw new Error('stream comparison expected header + 1 row');
  const panelText = await page.locator('#panel').textContent();
  if (!panelText.includes(selectedTitle)) {
    throw new Error('comparison lost the order selected before condition changes');
  }
  await page.locator('#close').click();
  await page.waitForFunction(() => document.getElementById('panel').hidden);

  await page.evaluate(() => performance.mark('stream-ready'));

  return {
    count: expected.length,
    ids: expectedIds.slice(0, PAGE_SIZE),
    finalQuery: {...STREAM_FINAL_QUERY},
    finalKey,
    expectedPages,
    selectedId,
    selectedTitle,
    controller: hasController,
    lastLatencyMs: timing.lastLatencyMs,
    inputCount: timing.inputCount,
    lastInput: timing.lastInput,
    commits: timing.commits,
    finalCommit: timing.finalCommit
      ? {seq: timing.finalCommit.seq, source: timing.finalCommit.source, latencyMs: timing.finalCommit.latencyMs}
      : null,
    legacyFilter: timing.lastLegacyFilter,
    pageTurns,
    comparison: {selectionCount: Number(selectionCount), tableRows: comparisonRows, selectedTitle},
  };
}
