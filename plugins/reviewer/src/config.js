// SPDX-License-Identifier: Apache-2.0
import z from '@deepseek-ai/schemastery';

const route = () => z.object({
  provider: z.string(),
  model: z.string(),
  // Effort IDs belong to the adapter; do not impose a cross-provider enum.
  reasoningEffort: z.string(),
}).volatile();

export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  live: route(),
  final: route(),
});

/** Read the loader's stable volatile references at the start of each call. */
export function readConfig(config) {
  return {
    enabled: config.enabled.get(),
    live: config.live.get(),
    final: config.final.get(),
  };
}

/** Inherit the working route; a different route uses its own default effort. */
export function selectRoute(working, override = {}) {
  const provider = override.provider ?? working?.provider;
  const model = override.model ?? working?.model;
  if (!provider || !model) return undefined;
  const sameRoute = provider === working?.provider && model === working?.model;
  const reasoningEffort = override.reasoningEffort ?? (sameRoute ? working?.reasoningEffort : undefined);
  return { provider, model, ...reasoningEffort === undefined ? {} : { reasoningEffort } };
}
