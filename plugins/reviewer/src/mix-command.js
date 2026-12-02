// SPDX-License-Identifier: Apache-2.0
import { errorText, optional, roleText, routeText, SCENE_ID } from './ui-model.js';

export function registerMixCommand(ctx, model) {
  const commands = optional(ctx, 'commands');
  if (!commands?.register) return () => {};
  return commands.register({
    name: 'mix',
    description: 'Configure Working, Live reviewer and Final reviewer models',
    input: { hint: '[on | off | status]' },
    async handler({ agent, rawInput }) {
      try {
        model.activate(agent.session.id);
        const action = rawInput.trim().toLowerCase();
        if (action === 'on' || action === 'off') {
          await model.write({ enabled: action === 'on' });
          return { kind: 'success', text: `Reviewer ${action}.` };
        }
        if (action === 'status') {
          const config = model.config();
          const working = agent.model.current();
          return { kind: 'success', text: [
            `Reviewer: ${config.enabled ? 'enabled' : 'disabled'}`,
            `Working: ${routeText(working)}`,
            `Live reviewer: ${roleText(config.live, working)}`,
            `Final reviewer: ${roleText(config.final, working)}`,
          ].join('\n') };
        }
        if (action) return { kind: 'error', text: 'Usage: /mix [on | off | status]' };
        if (!optional(ctx, 'tuiScenes')?.open(SCENE_ID)) return { kind: 'error', text: 'The Mix screen requires Chimney.' };
        return { kind: 'success' };
      } catch (error) {
        return { kind: 'error', text: errorText(error) };
      }
    },
  });
}
