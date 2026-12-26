import { QueueClient } from '@vercel/queue';

export const queue = new QueueClient({ region: 'iad1' });
export const topic = 'printlab-builds-v1';
// Every step and every wait gets its own key. Otherwise the queue drops a second repair as a duplicate.
export const enqueueBuild = (id, phase, attempt = 0, step = 0, wait = 0) => queue.send(topic, { id, phase, attempt, step, wait }, { idempotencyKey: [id, phase, attempt, step, wait].join(':') });
