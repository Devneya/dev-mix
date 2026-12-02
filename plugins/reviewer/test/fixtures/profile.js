// SPDX-License-Identifier: Apache-2.0
import { mkdir, writeFile, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';

const require = createRequire(import.meta.url);
export const pluginRoot = fileURLToPath(new URL('../..', import.meta.url));

// Test composition only. Disable unrelated integrations and the interactive
// frontend while retaining the official engine, persistence, Settings and
// Chimney extension services. No installed bundle is edited.
const disabled = `
tool-plugin-manager plugin-manager hmr deepseek-llm-api-extensions
session-log-deepseek typert-loader typert-gateway remote-access session-title
session-title-llm user-questions plugin-package-inventory-deepseek
agent-default-model jobs llm-retry deepseek-account attachment-local
session-query-sqlite working-directory tool-working-directory storage
storage-json storage-domain session-projection-cache otel session-telemetry-otel
subprocess sandbox sandbox-policy bash-sandbox pwsh-sandbox approval permission
shell-env tool-bash tool-pwsh tool-jobs fs-observation-policy tool-fs
tool-fs-search agent-instructions skill skill-filesystem tool-skill
command-feedback goal goal-round-driver command-goal plan-mode token-meter
compaction-basic command-compact subagent agent-team tool-agent-team
subagent-spawn-in-process subagent-fork-in-process tool-subagent-control
tool-subagent tool-subagent-fork ptc-runtime workflow-ptc tool-workflow
timeout-policy spill-local spill-policy session-checkpoint-policy
tool-result-pruner image-offload tool-todo tool-goal repeat-tool-reminder
web web-search-deepseek web-deepseek-api web-fetch-http tool-web mcp-resources
tool-executor-ptc fs-sandbox llm-deepseek llm-deepseek-account tool-ralph
tool-subagent-list-agents dsh-tui-storage dsh-tui-storage-json
dsh-tui-storage-domain dsh-tui-workspace dsh-tui-code-runtime
dsh-tui-subagent-model-selection-settings dsh-tui-workspaces dsh-tui-command-trees
dsh-tui-panels dsh-tui-agent-presets dsh-tui-agent-preset-registry
dsh-tui-cordis-host-runner dsh-tui-webserver dsh-tui-auth dsh-tui working-activity
`.trim().split(/\s+/);

export const expectedVersions = {
  '@deepseek-ai/dsh': '0.2.2-rc.5',
  '@deepseek-ai/dsh-base': '0.2.2-rc.5',
  '@deepseek-harness-tui/dsh-tui': '0.20.2',
  '@earendil-works/pi-ai': '1.7.0',
};

export function installedVersions() {
  return Object.fromEntries(Object.keys(expectedVersions).map(name => {
    if (name === '@earendil-works/pi-ai') {
      return [name, require(join(dirname(fileURLToPath(import.meta.resolve(name))), '..', 'package.json')).version];
    }
    return [name, require(require.resolve(`${name}/package.json`)).version];
  }));
}

export async function makeProfile(root, baseURL, config) {
  const dir = join(root, 'dsh', 'profiles', 'reviewer-test');
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-harness-tui/dsh-tui', '@devneya/dsh-reviewer'];
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'reviewer-integration-profile', private: true,
    dsh: { profile: { bundles } },
    dependencies: Object.fromEntries(bundles.map(name => [name, name === '@devneya/dsh-reviewer' ? `file:${pluginRoot}` : expectedVersions[name]])),
  }));
  for (const name of bundles) {
    const target = name === '@devneya/dsh-reviewer' ? pluginRoot : dirname(require.resolve(`${name}/package.json`));
    const link = join(dir, 'node_modules', name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(target, link, 'dir');
  }
  // Fixture model capacity comes from the installed upstream catalog. The
  // plugin itself never invents or passes an output cap.
  const capacity = getBuiltinModels('openai').find(model => model.id === 'gpt-4.1');
  const models = ['review-main', 'review-live', 'review-final', 'review-plain'].map(id => ({
    id, contextWindow: capacity.contextWindow, maxTokens: capacity.maxTokens, input: ['text'],
    reasoningEfforts: id === 'review-plain' ? false : { off: null, low: 'low', max: 'high' },
  }));
  const providers = Object.fromEntries(['fixture-working', 'fixture-live', 'fixture-final'].map(provider => [provider, {
    api: 'openai-completions', apiKeyEnv: 'REVIEWER_FIXTURE_KEY', baseURL,
    headers: { 'x-reviewer-fixture-route': provider },
    models,
  }]));
  await writeFile(join(dir, 'cordis.patch.yml'), JSON.stringify([
    ...disabled.map(id => ({ id, disabled: true })),
    ...process.env.REVIEWER_TEST_HEADLESS === '1' ? ['dsh-tui-extensions', 'dsh-tui-scenes',
      'dsh-tui-settings-sections', 'dsh-tui-plugin-host'].map(id => ({ id, disabled: true })) : [],
    { id: 'llm-pi-ai', config: { providers } },
    { id: 'devneya-reviewer', config: config ?? { enabled: true } },
  ], null, 2));
  return resolve(dir);
}
