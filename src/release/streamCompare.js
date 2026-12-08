import {promises as fs} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {launchBrowser, executeSample} from '../lab/browser.js';
import {validateScenarios} from '../lab/scenarios.js';
import {readBuild} from '../build/artifacts.js';
import {percentile} from './budgets.js';

function round(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

function sampleMetrics(measurement) {
  const phaseBlocking = Object.fromEntries(
    Object.entries(measurement.longTasks).map(([phase, group]) => [phase, group.blockingMs]),
  );
  const maxTask = Math.max(0, ...Object.values(measurement.longTasks).map(group => group.maxMs));
  return {
    buildId: measurement.buildId,
    variant: measurement.variant,
    startupMs: round(measurement.durations.startup),
    startupTransferBytes: measurement.navigation.transferBytes +
      measurement.grouped.startup.transferBytes,
    totalBlockingMs: round(Object.values(measurement.longTasks)
      .reduce((sum, group) => sum + group.blockingMs, 0)),
    streamBlockingMs: round(phaseBlocking.stream ?? 0),
    filterBlockingMs: round(phaseBlocking.filter ?? 0),
    maxLongTaskMs: round(maxTask),
    streamMs: measurement.durations.stream === undefined ? null : round(measurement.durations.stream),
    streamLastMs: measurement.observed?.stream?.lastLatencyMs ?? null,
    streamController: measurement.observed?.stream?.controller ?? null,
    resultCount: measurement.observed?.stream?.count ??
      measurement.observed?.filtered?.count ?? measurement.observed?.initial?.count ?? null,
  };
}

function summarizeMetrics(metrics) {
  const numeric = key => metrics
    .map(item => item[key])
    .filter(value => typeof value === 'number' && Number.isFinite(value));
  const p90 = key => {
    const values = numeric(key);
    return values.length ? round(percentile(values, 0.9)) : null;
  };
  const max = key => {
    const values = numeric(key);
    return values.length ? round(Math.max(...values)) : null;
  };
  return {
    samples: metrics.length,
    startupTransferBytesP90: p90('startupTransferBytes'),
    startupMsP90: p90('startupMs'),
    totalBlockingMsP90: p90('totalBlockingMs'),
    streamBlockingMsP90: p90('streamBlockingMs'),
    maxLongTaskMsMax: max('maxLongTaskMs'),
    streamMsP90: p90('streamMs'),
    streamLastMsP90: p90('streamLastMs'),
    streamLastMsMax: max('streamLastMs'),
    streamControllerAll: metrics.every(item => item.streamController === true),
  };
}

export function formatStreamComparison(report) {
  const lines = [
    'Continuous-input Chromium comparison (same scripted inputs, fixed CPU/viewport per scenario)',
    '',
    'Baseline  ' + report.baseline.variant + ' ' + report.baseline.id.slice(0, 12) + ' @ ' + report.baseline.root,
    'Candidate ' + report.candidate.variant + ' ' + report.candidate.id.slice(0, 12) + ' @ ' + report.candidate.root,
    '',
  ];
  for (const scenario of report.scenarios) {
    const b = scenario.baseline;
    const c = scenario.candidate;
    lines.push('Scenario ' + scenario.name + ' (' + scenario.orderCount + ' orders, CPU x' +
      scenario.cpuRate + ', viewport ' + scenario.viewport.width + 'x' + scenario.viewport.height + ')');
    lines.push('  metric                         baseline -> candidate (p90 / max)');
    const rows = [
      ['first-screen transfer bytes', 'startupTransferBytesP90', ''],
      ['startup ms', 'startupMsP90', ''],
      ['total blocking ms', 'totalBlockingMsP90', ''],
      ['stream-phase blocking ms', 'streamBlockingMsP90', ''],
      ['max long task ms', 'maxLongTaskMsMax', ''],
      ['stream sequence ms', 'streamMsP90', ''],
      ['last-op to visible ms (p90)', 'streamLastMsP90', ''],
      ['last-op to visible ms (max)', 'streamLastMsMax', ''],
    ];
    for (const [label, key] of rows) {
      lines.push('  ' + label.padEnd(32) + String(b[key]).padStart(10) + ' -> ' + String(c[key]).padStart(10));
    }
    if (scenario.p90Delta.streamLastMsP90 !== undefined &&
        scenario.p90Delta.streamLastMsP90 !== null) {
      lines.push('  delta last-op p90: ' + scenario.p90Delta.streamLastMsP90 + ' ms; ' +
        'delta transfer p90: ' + scenario.p90Delta.startupTransferBytesP90 + ' bytes; ' +
        'delta blocking p90: ' + scenario.p90Delta.totalBlockingMsP90 + ' ms');
    } else {
      lines.push('  delta transfer p90: ' + scenario.p90Delta.startupTransferBytesP90 +
        ' bytes; delta blocking p90: ' + scenario.p90Delta.totalBlockingMsP90 + ' ms');
    }
    lines.push('  candidate controller builds: ' + c.streamControllerAll);
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

export async function compareStreamBuilds({baselineRoot, candidateRoot, scenarios, output}) {
  scenarios = validateScenarios(scenarios);
  const [baselineManifest, candidateManifest] = await Promise.all([
    readBuild(baselineRoot),
    readBuild(candidateRoot),
  ]);
  const browser = await launchBrowser();
  const runs = [];
  try {
    for (const scenario of scenarios) {
      for (let sample = 1; sample <= scenario.samples; sample++) {
        // Interleave the two releases per sample so host load is comparable.
        const baseline = await executeSample(browser, baselineRoot, scenario, sample);
        const candidate = await executeSample(browser, candidateRoot, scenario, sample);
        runs.push({
          scenario: scenario.name,
          sample,
          baseline: sampleMetrics(baseline),
          candidate: sampleMetrics(candidate),
        });
      }
    }
  } finally {
    await browser.close();
  }
  const summaries = scenarios.map(scenario => {
    const rows = runs.filter(run => run.scenario === scenario.name);
    const baseline = summarizeMetrics(rows.map(row => row.baseline));
    const candidate = summarizeMetrics(rows.map(row => row.candidate));
    const p90Delta = {};
    for (const key of Object.keys(candidate)) {
      if (typeof candidate[key] === 'number' && typeof baseline[key] === 'number') {
        p90Delta[key] = round(candidate[key] - baseline[key]);
      }
    }
    return {
      name: scenario.name,
      orderCount: scenario.orderCount,
      cpuRate: scenario.cpuRate,
      viewport: scenario.viewport,
      actions: scenario.actions,
      baseline,
      candidate,
      p90Delta,
    };
  });
  const report = {
    schema: 1,
    createdAt: new Date().toISOString(),
    baseline: {root: path.resolve(baselineRoot), id: baselineManifest.id, variant: baselineManifest.variant},
    candidate: {root: path.resolve(candidateRoot), id: candidateManifest.id, variant: candidateManifest.variant},
    scenarios: summaries,
    runs,
  };
  const destination = path.join(output, randomUUID());
  await fs.mkdir(destination, {recursive: true});
  await fs.writeFile(path.join(destination, 'comparison.json'), JSON.stringify(report, null, 2) + '\n');
  await fs.writeFile(path.join(destination, 'summary.txt'), formatStreamComparison(report));
  return {report, location: destination};
}
