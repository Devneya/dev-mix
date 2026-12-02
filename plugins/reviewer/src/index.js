// SPDX-License-Identifier: Apache-2.0
import { readConfig } from './config.js';
import { createReviewer } from './scheduler.js';
import { createUiModel, watchService } from './ui-model.js';
import { registerStatus } from './ui-status.js';
import { registerSettings } from './ui-settings.js';
import { registerMixCommand } from './mix-command.js';
import { registerMixScene } from './mix-scene.js';

export { Config } from './config.js';
export const name = 'devneya-reviewer';
export const inject = ['agents', 'llm'];

export function apply(ctx, config) {
  const reviewer = createReviewer(ctx, () => readConfig(config));
  ctx.provide('reviewer', {
    getSessionState: reviewer.getSessionState,
    subscribeState: reviewer.subscribeState,
  });
  // Headless DSH has no Chimney dependency, import, or required service. Resolve
  // optional front-door services only when this composition actually has them.
  const model = createUiModel(ctx, () => readConfig(config), { watchSwitches: true });
  const dispose = [() => reviewer.dispose(), () => model.dispose(),
    watchService(ctx, 'tuiSettingsSections', () => registerSettings(ctx)),
    watchService(ctx, 'tuiScenes', () => registerMixScene(ctx, model)),
    watchService(ctx, 'commands', () => registerMixCommand(ctx, model)),
    watchService(ctx, 'tuiStatus', () => registerStatus(ctx, reviewer, model))];
  ctx.effect(() => () => { for (const release of dispose.reverse()) release?.(); });
}
