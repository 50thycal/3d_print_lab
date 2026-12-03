import { QueueClient } from '@vercel/queue';
import { privateStore } from './private-store.js';
export const name='ec5ec5a108ae03656b90';
const prefix='printlab-diagnostics/'+name+'/';
export const store={
  read: path => privateStore.read(prefix+path),
  write: (path,data,etag) => privateStore.write(prefix+path,data,etag),
};
export const queue = new QueueClient({region:'iad1'});
export const enqueue = (id,phase,attempt=0) => queue.send('printlab-checkpoint-smoke',{id,phase,attempt},{idempotencyKey:id+':'+phase+':'+attempt});
