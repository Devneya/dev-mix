// SPDX-License-Identifier: Apache-2.0
import { readConfig } from './config.js';
import { createReviewer } from './scheduler.js';

export { Config } from './config.js';
export const name = 'devneya-reviewer';
export const inject = ['agents', 'llm'];

export function apply(ctx, config) {
  const reviewer = createReviewer(ctx, () => readConfig(config));
  ctx.provide('reviewer', {
    getSessionState: reviewer.getSessionState,
    subscribeState: reviewer.subscribeState,
  });
  ctx.effect(() => () => reviewer.dispose());
}
