// SPDX-License-Identifier: Apache-2.0
import { selectRoute } from './config.js';
import { parseVerdict, reviewPrompt } from './prompts.js';

/** Stop waiting immediately even if an adapter fails to settle on cancellation. */
async function abortable(operation, signal) {
  signal?.throwIfAborted();
  if (!signal) return await operation();
  const cancelled = Promise.withResolvers();
  const onAbort = () => cancelled.reject(signal.reason ?? new Error('Review cancelled'));
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([Promise.resolve().then(operation), cancelled.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Capture the evidence and its next-event offset in one synchronous operation. */
export const captureReviewSnapshot = agent => ({
  seq: agent.session.seq, messages: [...agent.session.deriveMessages()],
});

/**
 * Auxiliary inference only: never enters AgentLoop or supplies toolHistory.
 * Every invocation returns an explicit outcome, including failed preparation.
 */
export async function runReview({ llm, agent, config, kind, cycle, signal, snapshot = captureReviewSnapshot(agent) }) {
  const notes = [];
  let route;
  let iterator;
  let ended = false;
  const result = value => ({ ...value, notes, ...route ? { route } : {} });
  try {
    if (!config.enabled) return result({ outcome: 'disabled' });
    signal?.throwIfAborted();
    route = selectRoute(agent.model.current(), config[kind]);
    if (!route) return result({ outcome: 'unconfigured', reason: 'no_active_route' });
    const info = await abortable(() => llm.resolveModelInfo(route.provider, route.model, signal), signal);
    if (route.reasoningEffort !== undefined
      && !info.reasoning?.efforts.some(effort => effort.id === route.reasoningEffort)) {
      notes.push(`Reasoning effort "${route.reasoningEffort}" is unsupported by ${route.provider}/${route.model}; using the adapter default.`);
      const { reasoningEffort: _unsupported, ...fallback } = route;
      route = fallback;
    }
    signal?.throwIfAborted();
    // Keep every derived message and its content intact, including tool calls
    // and results. The only addition is this request-local reviewer instruction.
    const messages = [...snapshot.messages, {
      role: 'user', content: [{ type: 'text', text: reviewPrompt(kind, cycle) }],
    }];
    iterator = llm.stream({ ...route, messages, tools: [], signal })[Symbol.asyncIterator]();
    const blocks = new Map();
    let finish;
    let unexpectedTool = false;
    while (true) {
      const next = await abortable(() => iterator.next(), signal);
      if (next.done) { ended = true; break; }
      const chunk = next.value;
      if (chunk.type === 'text-delta') {
        blocks.set(chunk.index, (blocks.get(chunk.index) ?? '') + chunk.text);
      } else if (chunk.type === 'block-end' && chunk.block.type === 'text') {
        // Adapters may emit a complete block as well as (or instead of) deltas.
        blocks.set(chunk.index, chunk.block.text);
      } else if (chunk.type === 'tool-call-delta'
        || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')
        || (chunk.type === 'block-end' && chunk.block.type === 'tool-call')) {
        unexpectedTool = true;
      } else if (chunk.type === 'finish') {
        finish = chunk.reason;
      }
    }
    signal?.throwIfAborted();
    if (unexpectedTool || finish?.kind === 'tool-calls') {
      return result({ outcome: 'incomplete', reason: 'unexpected_tool_call' });
    }
    if (!finish || !['stop', 'max-tokens'].includes(finish.kind)) {
      return result({ outcome: 'incomplete', reason: finish?.kind ?? 'missing_finish',
        ...finish?.kind === 'error' && finish.failure?.code ? { errorCode: String(finish.failure.code) } : {} });
    }
    const verdict = parseVerdict([...blocks].sort(([left], [right]) => left - right).map(([, text]) => text).join('\n'));
    if (finish.kind === 'max-tokens') {
      if (verdict.outcome !== 'findings') {
        return result({ outcome: 'incomplete', reason: 'output_exhausted' });
      }
      notes.push('Output exhausted; retaining the usable findings without claiming a complete review.');
    }
    return result(verdict);
  } catch (error) {
    return result({ outcome: 'incomplete', reason: signal?.aborted ? 'aborted' : 'provider_error',
      ...!signal?.aborted && error?.code ? { errorCode: String(error.code) } : {} });
  } finally {
    if (iterator && !ended) {
      // Do not let an uncooperative iterator hold turn-stopping open on abort.
      try { Promise.resolve(iterator.return?.()).catch(() => {}); } catch { /* already classified */ }
    }
  }
}
