import { QueueClient } from '@vercel/queue';
import { isPersonId, owner } from './people.js';

export const queue = new QueueClient({ region: 'iad1' });
export const topic = 'printlab-builds-v1';
// Every step and every wait gets its own key. Otherwise the queue drops a second repair as a duplicate.
export function enqueueBuild(id, phase, attempt, step, wait, account) {
  if (account !== owner && !isPersonId(account)) throw new Error('A build needs an account.');
  const own = account === owner ? [] : [account];
  return queue.send(topic, { id, phase, attempt, step, wait, ...(own.length && { account }) }, { idempotencyKey: [...own, id, phase, attempt, step, wait].join(':') });
}
