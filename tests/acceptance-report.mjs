import {writeFileSync} from 'node:fs';

// Cleanup is part of qualification. Persist its failures separately so later
// saves cannot turn an otherwise successful scenario list green again.
export function saveAcceptanceReport(report, path, expectedCount) {
  report.cleanupFailures ??= [];
  report.passed = report.scenarios.length === expectedCount
    && report.scenarios.every(row => row.pass)
    && report.cleanupFailures.length === 0;
  writeFileSync(path, JSON.stringify(report, null, 2) + '\n');
  return report.passed;
}

export async function finishAcceptance(report, {path, expectedCount, ownedProcesses, removeFixture, redact = String}) {
  report.cleanupFailures ??= [];
  try {
    const owned = await ownedProcesses();
    if (owned.length) report.cleanupFailures.push({
      operation: 'owned-processes',
      message: 'Owned test processes remain; retaining their fixture for diagnosis',
      pids: owned,
    });
    else await removeFixture();
  } catch (error) {
    report.cleanupFailures.push({operation: 'fixture-cleanup', message: redact(error.message)});
  }
  return saveAcceptanceReport(report, path, expectedCount) ? 0 : 1;
}
