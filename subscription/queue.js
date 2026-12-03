import { QueueClient } from '@vercel/queue';

export const queue = new QueueClient({ region: 'iad1' });
export const topic = 'printlab-builds-v1';
export const enqueueBuild = (id, phase, attempt = 0) => queue.send(topic, { id, phase, attempt }, { idempotencyKey: id + ':' + phase + (attempt ? ':' + attempt : '') });
