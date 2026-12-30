import { compileCad } from '../subscription/cad.js';
import { workspaceStore } from '../subscription/workspace-store.js';
import { enqueueBuild, queue } from '../subscription/queue.js';
import { backgroundRequest } from '../subscription/sandbox.js';
import { processBuild } from '../subscription/workspace.js';
import { accountStore, owner } from '../subscription/people.js';

export default queue.handleNodeCallback(async (task, metadata) => {
  const details = { id: task?.id, phase: task?.phase, attempt: task?.attempt ?? 0, step: task?.step ?? 0, wait: task?.wait ?? 0, delivery: metadata.deliveryCount };
  console.info(JSON.stringify({ event: 'printlab.background.stage', ...details }));
  try {
    // Whose build this is decides whose library, ChatGPT sign-in and CAD worker it uses. A task without a name on it is the owner's.
    const account = task?.account ?? owner;
    await processBuild(task, {
      store: accountStore(workspaceStore, account), enqueue: (id, phase, attempt = 0, step = 0, wait = 0) => enqueueBuild(id, phase, attempt, step, wait, account),
      call: (_action, input, progress, options) => backgroundRequest(input, progress, { ...options, account }),
      compile: (design, selected, options) => compileCad(design, selected, { ...options, account }), deliveries: metadata.deliveryCount,
    });
  } catch (error) {
    console.warn(JSON.stringify({ event: 'printlab.background.retry', ...details, kind: error?.name, code: error?.code, status: error?.status }));
    throw error;
  }
}, { visibilityTimeoutSeconds: 310, retry: (_error, metadata) => metadata.deliveryCount >= 9 ? { acknowledge: true } : { afterSeconds: 30 } });
