import { QueueClient } from '@vercel/queue';

export const queue = new QueueClient({ region: 'iad1' });
export const topic = 'printlab-builds-v1';
export const enqueueBuild = (id, phase) => queue.send(topic, { id, phase }, { idempotencyKey: id + ':' + phase });
