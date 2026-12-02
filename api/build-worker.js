import { compileCad } from '../subscription/cad.js';
import { privateStore } from '../subscription/private-store.js';
import { enqueueBuild, queue } from '../subscription/queue.js';
import { sandboxRequest } from '../subscription/sandbox.js';
import { processBuild } from '../subscription/workspace.js';

export default queue.handleNodeCallback(async (task, metadata) => {
  console.info(JSON.stringify({ event: 'printlab.background.stage', phase: task?.phase, delivery: metadata.deliveryCount }));
  await processBuild(task, { store: privateStore, enqueue: enqueueBuild, call: sandboxRequest, compile: compileCad, deliveries: metadata.deliveryCount });
}, { visibilityTimeoutSeconds: 310 });
