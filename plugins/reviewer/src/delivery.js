// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

export const REVIEWER_ID = 'devneya-reviewer';

export function isReviewerMessage(message) {
  return message.source?.kind === 'agent-message' && message.source.senderSessionId === REVIEWER_ID;
}

/** Chimney 0.20.2 recognizes this source and these two separate text blocks. */
export function reviewerRelay(text) {
  return {
    id: randomUUID(), role: 'user',
    content: [
      { type: 'text', text: 'Team message from Reviewer:' },
      { type: 'text', text },
    ],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: REVIEWER_ID },
  };
}

export function deliverLive(agent, text) {
  agent.steer(reviewerRelay(`Live review:\n${text}`));
}

export function deliverCorrection(agent, text) {
  agent.steer(reviewerRelay(`Final review · cycle 1 of 2:\n${text}\n\nFix or rebut these findings using the shared evidence. One focused recheck remains.`));
}

export function deliverUnresolved(agent, text) {
  // This durable surface append leaves the inbox empty. steer/inject here
  // would wake an unwanted third main response on the supported DSH release.
  agent.session.append('user/message', reviewerRelay(`Unresolved reviewer disagreement · final cycle 2 of 2:\n${text}`), { surfaceOp: 'append' });
}
