// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Run the original Stage 2A test files without changing their assertions.
// Their profile keeps the official Chimney bundle for replay rendering but
// disables and explicitly checks the absence of all four TUI service rows.
const result = spawnSync(process.execPath, ['--test', 'test/config.test.js', 'test/runner.test.js',
  'test/scheduler.test.js', 'test/integration.test.js'], {
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  env: { ...process.env, REVIEWER_TEST_HEADLESS: '1' }, stdio: 'inherit',
});
process.exitCode = result.status ?? 1;
