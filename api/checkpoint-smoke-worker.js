import { compileCad } from '../subscription/cad.js';
import { sandboxRequest } from '../subscription/sandbox.js';
import { processBuild } from '../subscription/workspace.js';
import { enqueue, queue, store } from '../subscription/checkpoint-smoke.js';
export default queue.handleNodeCallback(async (task,metadata) => {
  if(process.env.VERCEL_ENV!=='preview') return;
  await processBuild(task,{store,enqueue,call:sandboxRequest,compile:compileCad,deliveries:metadata.deliveryCount});
},{visibilityTimeoutSeconds:310,retry:()=>({afterSeconds:30})});
