import { compileCad } from '../subscription/cad.js';
import { privateStore } from '../subscription/private-store.js';
import { enqueueBuild, queue } from '../subscription/queue.js';
import { sandboxRequest } from '../subscription/sandbox.js';
import { processBuild } from '../subscription/workspace.js';

export default queue.handleNodeCallback(async (task, metadata) => {
  const details = { id: task?.id, phase: task?.phase, attempt: task?.attempt ?? 0, delivery: metadata.deliveryCount };
  console.info(JSON.stringify({ event: 'printlab.background.stage', ...details }));
  try {
    await processBuild(task, { store: privateStore, enqueue: enqueueBuild, call: sandboxRequest, compile: compileCad, deliveries: metadata.deliveryCount });
  } catch (error) {
    console.warn(JSON.stringify({ event: 'printlab.background.retry', ...details, kind: error?.name, code: error?.code, status: error?.status }));
    throw error;
  }
}, { visibilityTimeoutSeconds: 310, retry: () => ({ afterSeconds: 30 }) });
