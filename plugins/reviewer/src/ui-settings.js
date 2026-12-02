// SPDX-License-Identifier: Apache-2.0
import { optional, SETTINGS_ID } from './ui-model.js';

export function registerSettings(ctx) {
  const sections = optional(ctx, 'tuiSettingsSections');
  if (!sections?.register) return () => {};
  return sections.register({
    ns: SETTINGS_ID,
    title: 'Mix / Reviewer',
    groups: [{ id: 'live', title: 'Live reviewer', mode: 'inline' }, { id: 'final', title: 'Final reviewer', mode: 'inline' }],
    fields: [
      { path: ['enabled'], label: 'Reviewer enabled', kind: 'boolean' },
      ...['live', 'final'].flatMap(role => [
        { path: [role, 'provider'], group: role, label: 'Provider', kind: 'text', placeholder: 'Inherit working',
          hint: 'Use a configured provider ID. /mix offers the model picker.' },
        { path: [role, 'model'], group: role, label: 'Model', kind: 'text', placeholder: 'Inherit working' },
        { path: [role, 'reasoningEffort'], group: role, label: 'Thinking effort', kind: 'text', placeholder: 'Inherit / adapter default',
          hint: 'Adapter-owned effort ID. /mix previews this route’s available efforts.' },
      ]),
    ],
  });
}
