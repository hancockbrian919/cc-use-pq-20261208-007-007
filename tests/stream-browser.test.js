import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {auditMarket} from '../src/release/audit.js';
import {readReport, verifyReport} from '../src/release/replay.js';
import {formatReport} from '../src/release/report.js';
import {generateOrders, selectOrders} from '../src/market/catalog.js';
import {STREAM_FINAL_QUERY} from '../src/lab/stream.js';

const fixtureUrl = new URL('../fixtures/large-stream.json', import.meta.url);
const config = JSON.parse(await fs.readFile(fixtureUrl, 'utf8'));

let directory;
let report;
let filename;

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stream-release-test-'));
  const audited = await auditMarket({
    scenarios: config.scenarios,
    budgets: config.budgets,
    variants: ['split'],
    output: directory,
  });
  report = audited.report;
  filename = path.join(audited.location, 'report.json');
});

after(async () => {
  await fs.rm(directory, {recursive: true, force: true});
});

function measurementsFor(name) {
  return report.evidence[0].measurements.filter(item => item.scenario === name);
}

test('large-stream fixture passes its budgets and the report survives replay verification', async () => {
  if (!report.passed) {
    assert.fail('stream audit did not pass budgets:\n' + formatReport(report));
  }
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].build.variant, 'split');

  const parsed = await readReport(filename);
  assert.deepEqual(parsed, report);
  assert.deepEqual(verifyReport(parsed), report.results);

  const names = config.scenarios.map(scenario => scenario.name);
  for (const name of names) {
    const summary = report.results[0].scenarios.find(item => item.scenario.name === name);
    assert.ok(summary, 'missing scenario summary ' + name);
    for (const check of summary.checks) {
      assert.ok(check.passed, name + ' budget ' + check.metric + ' = ' + check.actual +
        ' / ' + check.limit);
    }
  }
});

test('continuous input and paging are correct on small and near-limit catalogs in real Chromium', () => {
  for (const [name, orderCount] of [['stream-small', 240], ['stream-near-limit', 12000]]) {
    const measurements = measurementsFor(name);
    assert.equal(measurements.length, config.scenarios.find(s => s.name === name).samples);
    const expected = selectOrders(generateOrders(orderCount), STREAM_FINAL_QUERY);
    for (const measurement of measurements) {
      const stream = measurement.observed.stream;
      assert.ok(stream, name + ' missing stream evidence');
      assert.equal(stream.controller, true);
      assert.equal(stream.count, expected.length, name + ' final count');
      assert.deepEqual(stream.ids, expected.slice(0, 30).map(order => order.id),
        name + ' final visible identities');
      assert.equal(stream.expectedPages, Math.ceil(expected.length / 30));
      assert.equal(stream.pageTurns.length, 3, name + ' three verified page turns');
      for (const turn of stream.pageTurns) {
        const slice = expected.slice((turn.page - 1) * 30, turn.page * 30);
        assert.equal(turn.firstId, slice[0].id, name + ' page ' + turn.page + ' first identity');
        assert.equal(turn.count, slice.length);
      }
      assert.ok(stream.lastLatencyMs > 0 && stream.lastLatencyMs <= config.budgets.streamLastMs,
        name + ' last-operation latency ' + stream.lastLatencyMs);
      assert.equal(stream.comparison.selectionCount, 1);
      assert.equal(stream.comparison.tableRows, 2);
      assert.ok(stream.comparison.selectedTitle.length > 0);

      // The workload runs through the real mark/long-task/resource pipeline.
      assert.equal(measurement.durations.stream > 0, true);
      const totalBlocking = Object.values(measurement.longTasks)
        .reduce((sum, phase) => sum + phase.blockingMs, 0);
      assert.ok(totalBlocking <= config.budgets.blockingMs,
        name + ' blocking ' + totalBlocking + ' exceeds budget');
      assert.equal(measurement.history.every(item => item.status === 200 || item.status === 204), true);
    }
  }
});

test('ten-thousand-order first browse stays inside the 700000-byte transfer budget via paged API', () => {
  const [measurement] = measurementsFor('first-screen-10k');
  assert.ok(measurement, 'missing 10k measurement');
  const startupTransfer = measurement.navigation.transferBytes +
    measurement.grouped.startup.transferBytes;
  assert.ok(startupTransfer <= config.budgets.startupTransferBytes,
    '10k first-screen transfer ' + startupTransfer + ' > 700000');
  assert.ok(startupTransfer < 100000, 'paged first screen should be a small page payload, got ' + startupTransfer);
  assert.ok(measurement.history.some(item => item.path === '/api/catalog' && item.status === 200));
  // The improved page never downloads the whole catalog to start working.
  assert.equal(measurement.history.some(item => item.path === '/api/orders'), false);
  const filtered = measurement.observed.filtered;
  const expected = selectOrders(generateOrders(10000), {});
  assert.equal(filtered.count, expected.length);
  assert.deepEqual(filtered.ids, expected.slice(0, 30).map(order => order.id));
});
