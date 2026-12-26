import { compileCad } from '../subscription/cad.js';
import { workspaceStore } from '../subscription/workspace-store.js';
import { enqueueBuild, queue } from '../subscription/queue.js';
import { backgroundRequest } from '../subscription/sandbox.js';
import { processBuild } from '../subscription/workspace.js';

export default queue.handleNodeCallback(async (task, metadata) => {
  const details = { id: task?.id, phase: task?.phase, attempt: task?.attempt ?? 0, step: task?.step ?? 0, wait: task?.wait ?? 0, delivery: metadata.deliveryCount };
  console.info(JSON.stringify({ event: 'printlab.background.stage', ...details }));
  try {
    await processBuild(task, { store: workspaceStore, enqueue: enqueueBuild, call: (_action, input, progress, options) => backgroundRequest(input, progress, options), compile: compileCad, deliveries: metadata.deliveryCount });
  } catch (error) {
    console.warn(JSON.stringify({ event: 'printlab.background.retry', ...details, kind: error?.name, code: error?.code, status: error?.status }));
    throw error;
  }
}, { visibilityTimeoutSeconds: 310, retry: (_error, metadata) => metadata.deliveryCount >= 9 ? { acknowledge: true } : { afterSeconds: 30 } });
