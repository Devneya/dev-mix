// SPDX-License-Identifier: Apache-2.0
import { setImmediate } from 'node:timers/promises';

export const tick = () => setImmediate();
export const text = value => ({ type: 'text', text: value });
export const human = value => ({ id: 'human', role: 'user', content: [text(value)], source: { kind: 'user' } });
export const findings = 'VERDICT: FINDINGS\nThe tool returned 42; it does not support claiming 99.';
export const modelInfo = { reasoning: { efforts: ['off', 'low', 'max'].map(id => ({ id })) } };

export function controlledLlm() {
  const calls = [];
  return {
    calls,
    async resolveModelInfo() { return modelInfo; },
    async *stream(options) {
      const done = Promise.withResolvers();
      calls.push({ options, done });
      const result = await done.promise;
      if (result.throw) throw new Error('Provider failed');
      if (result.chunks) { yield* result.chunks; return; }
      if (result.text !== undefined) yield { type: 'text-delta', index: 0, text: result.text };
      yield { type: 'finish', reason: { kind: result.finish ?? 'stop' } };
    },
  };
}

export function fakeContext(llm = controlledLlm()) {
  const listeners = new Map();
  const agents = [];
  return {
    llm, agents: { list: () => [...agents] },
    on(name, fn) {
      let group = listeners.get(name);
      if (!group) listeners.set(name, group = new Set());
      group.add(fn);
      return () => group.delete(fn);
    },
    emit(name, ...args) {
      for (const fn of listeners.get(name) ?? []) fn(...args);
    },
    async serial(name, ...args) {
      for (const fn of listeners.get(name) ?? []) await fn(...args);
    },
    agent(id = 'session-1', header = {}) {
      let publishing = false;
      const messages = [];
      const events = [];
      const inbox = { nextStep: [], nextTurn: [] };
      const session = {
        id, header: { id, ...header }, seq: 0, messages, events,
        deriveMessages: () => [...messages],
        append: (type, data, intent) => {
          if (publishing) throw new Error('Reentrant Session.append');
          const event = { type, data, seq: session.seq++, ...intent };
          events.push(event);
          if (type === 'user/message') messages.push(data);
          else if (['assistant/message', 'tool/result', 'system/message', 'developer/message'].includes(type)) messages.push(data.message);
          publishing = true;
          try { this.emit('session/event', session, event); } finally { publishing = false; }
          return event;
        },
      };
      const agent = {
        id, session, inbox, status: 'running', steered: [],
        model: { current: () => ({ provider: 'working', model: 'main', reasoningEffort: 'max' }) },
        steer: message => {
          if (publishing) throw new Error('Reentrant steering');
          agent.steered.push(message);
          inbox.nextStep.push(message);
          session.append('agent/inbox/spliced', { target: 'next-step', start: inbox.nextStep.length - 1, inserted: [message] });
        },
      };
      agents.push(agent);
      this.emit('agent/created', { agent });
      return agent;
    },
  };
}

export function startUser(agent, turn = 1) {
  agent.session.append('turn/start', { turn });
  agent.session.append('user/message', human(`User task ${turn}`), { surfaceOp: 'append' });
}

export function toolResult(agent, value = 'TOOL_EVIDENCE:42') {
  agent.session.append('tool/result', { message: { role: 'tool', content: [text(value)] } }, { surfaceOp: 'append' });
}

export function candidate(agent, value = 'The answer is 99.') {
  agent.session.append('assistant/message', { message: { role: 'assistant', content: [text(value)] } }, { surfaceOp: 'append' });
}
