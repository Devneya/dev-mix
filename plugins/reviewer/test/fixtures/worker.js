// SPDX-License-Identifier: Apache-2.0
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runProfile } from '@deepseek-ai/dsh/profile-boot';
import { loadProfileDirectory } from '@deepseek-ai/dsh-app-boot';
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { makeProfile, pluginRoot, installedVersions } from './profile.js';
import { translator, projector, reviewerRows, renderBubbles } from './chimney.js';

const options = JSON.parse(process.argv[2]);
const { root, phase, sessionId } = options;
const send = value => process.send?.(value);
const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]);
let ctx;
try {
  const dir = phase === 'live' ? await makeProfile(root, options.baseURL, options.config) : join(root, 'dsh/profiles/reviewer-test');
  const profile = loadProfileDirectory('reviewer-test', dir, join(pluginRoot, 'package.json'));
  if (profile.skippedBundles.length) throw new Error(JSON.stringify(profile.skippedBundles));
  ({ ctx } = await runProfile({ environment, profile: 'reviewer-test', patchFiles: [], args: [],
    resolvedProfile: { profile, installAnchor: join(pluginRoot, 'package.json') } }));
  const reviewer = ctx.get('reviewer');
  if (!reviewer) throw new Error('The reviewer bundle did not activate');
  if (process.env.REVIEWER_TEST_HEADLESS === '1') {
    for (const name of ['tuiStatus', 'tuiScenes', 'tuiSettingsSections', 'tuiPluginHost']) {
      if (ctx.get(name, false)) throw new Error(`Headless regression fixture unexpectedly mounted ${name}`);
    }
  }
  const toolGate = Promise.withResolvers();
  const metadataGate = Promise.withResolvers();
  if (options.mode === 'metadata-batch-race') {
    const resolveModelInfo = ctx.llm.resolveModelInfo.bind(ctx.llm);
    let held = false;
    ctx.llm.resolveModelInfo = async (...args) => {
      if (args[1] === 'review-live' && !held) { held = true; await metadataGate.promise; }
      return resolveModelInfo(...args);
    };
  }
  let agent;
  let handle;
  process.on('message', message => {
    if (message.type === 'release-metadata') metadataGate.resolve();
    if (message.type === 'release-tool') toolGate.resolve();
    if (message.type === 'cancel') agent?.cancel({ kind: 'user' });
    if (message.type === 'dispose-agent') void handle?.dispose();
    if (message.type === 'human-steer' || message.type === 'human-followup') {
      const input = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'HUMAN_STEER: use my updated requirement before final delivery.' }], source: { kind: 'user' } };
      if (message.type === 'human-steer') agent.steer(input);
      else agent.followup(input);
      send({ type: 'input-queued' });
    }
    if (message.type === 'settings') {
      void ctx.settings.update('devneya-reviewer', message.values).then(() => send({ type: 'settings-updated' }), error => send({ type: 'failure', error: String(error) }));
    }
  });
  ctx.tools.register(defineTool({
    name: 'review_fixture_read', description: 'Return fixed read-only integration evidence.',
    parameters: { label: { type: 'string', required: true }, gate: { type: 'boolean' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    isConcurrencySafe: () => true,
    async execute(args) {
      if (args.gate) await toolGate.promise;
      return `TOOL_EVIDENCE:${args.label}:42`;
    },
  }));
  const liveTranslator = translator();
  const projection = projector();
  const errors = [];
  const stopHooks = [];
  ctx.on('session/event', (session, event) => {
    if (agent && session !== agent.session) return;
    projection.apply(liveTranslator.translateEvent(event), { replay: false });
    send({ type: 'event', eventType: event.type, seq: event.seq });
    if (options.mode === 'metadata-batch-race' && event.type === 'assistant/message' && event.data.step === 2
      && event.data.message.content.some(block => block.type === 'tool-call')) send({ type: 'metadata-new-call' });
  });
  ctx.on('agent/assistant-stream', ({ frame }) => {
    projection.apply(liveTranslator.translateFrame(frame), { replay: false });
  });
  ctx.on('agent/error', ({ error }) => errors.push(String(error)));
  ctx.on('agent/turn-stopping', ({ turn }) => { stopHooks.push(turn); });
  const route = { provider: 'fixture-working', model: 'review-main', reasoningEffort: 'max' };
  handle = phase === 'live'
    ? await ctx.agents.create({ sessionId: `reviewer-test-${randomUUID()}`, meta: { cwd: root, ...options.origin ? { origin: options.origin } : {} }, agentOptions: route })
    : await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: route });
  agent = handle.agent;
  let state;
  const states = [];
  reviewer.subscribeState(agent.id, next => {
    state = next;
    states.push(next);
    send({ type: 'state', state: next });
  });
  let retainedService = true;
  if (options.settings) {
    await ctx.settings.update('devneya-reviewer', options.settings);
    retainedService = reviewer === ctx.get('reviewer');
  }
  if (options.selection) agent.model.select(options.selection);
  if (phase === 'live') {
    for (let turn = 0; turn < (options.turns ?? 1); turn++) {
      agent.followup({ id: randomUUID(), role: 'user',
        content: [{ type: 'text', text: 'USER_TASK: read the actual evidence and give a supported answer.' }],
        source: options.goal ? { kind: 'goal', goalId: 'fixture-goal', revision: 1, round: 1 } : { kind: 'user' } });
      await agent.whenIdle();
    }
  }
  await agent.whenIdle();
  const events = [...agent.session.snapshotEvents()];
  const replay = projector();
  replay.apply(translator().translateReplay(events), { replay: true });
  const rows = reviewerRows(phase === 'live' ? projection.state.rows : replay.state.rows);
  const rendered = rows.length ? await renderBubbles(rows) : { text: '', errors: '' };
  const result = {
    phase, sessionId: String(agent.id), status: agent.status, state, states, errors, stopHooks,
    rows, replayRows: reviewerRows(replay.state.rows), rendered,
    pending: { nextStep: agent.inbox.nextStep, nextTurn: agent.inbox.nextTurn },
    events, messages: agent.session.deriveMessages(),
    settings: ctx.settings.describe().find(descriptor => descriptor.ns === 'devneya-reviewer'),
    retainedService, versions: installedVersions(),
    profileBundles: profile.layers.map(layer => layer.packageName),
  };
  await handle.dispose();
  result.stateAfterDispose = reviewer.getSessionState(agent.id) ?? null;
  result.profilePatch = await readFile(join(dir, 'cordis.patch.yml'), 'utf8');
  result.sessionFiles = await readdir(join(root, 'dsh', 'sessions'), { recursive: true });
  send({ type: 'result', result });
  await ctx.fiber.dispose();
  process.disconnect();
} catch (error) {
  send({ type: 'failure', error: String(error.stack ?? error) });
  await ctx?.fiber.dispose();
  process.exitCode = 1;
  process.disconnect?.();
}
