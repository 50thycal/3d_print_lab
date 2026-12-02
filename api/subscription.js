import { compileCad } from '../subscription/cad.js';
import { sandboxRequest } from '../subscription/sandbox.js';
import { handleSubscription } from '../subscription/access.js';
import { readModelId } from '../src/spec.js';

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  const secret = process.env.PRINTLAB_OWNER_CODE;
  const started = Date.now();
  let streaming = false;
  const send = event => response.write(JSON.stringify(event) + '\n');
  const wantsProgress = request.headers.accept === 'application/x-ndjson';
  const logModel = readModelId(request.body?.input?.model);
  let reportedModel = null;
  const log = (event, detail) => console.info(JSON.stringify({
    event: 'printlab.design.' + event, provider: 'codex', requestedModel: logModel, stage: ['discuss', 'plan', 'build'].includes(request.body?.input?.stage) ? request.body.input.stage : undefined, ...detail,
  }));
  const onProgress = (phase, model) => {
    if (phase === 'model' && model && model !== reportedModel) {
      reportedModel = model;
      log('model', { model });
    }
    if (!wantsProgress) return;
    if (!streaming) {
      streaming = true;
      response.status(200);
      response.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    }
    send({ phase, model });
  };
  const result = await handleSubscription(request, {
    secret: secret?.length >= 24 ? secret : undefined, call: sandboxRequest, compile: compileCad, onProgress,
  });
  if (request.method === 'POST' && request.body?.action === 'generate' && (result.status === 200 || reportedModel)) {
    log('finished', {
      status: result.status, model: readModelId(result.payload?.model) ?? reportedModel, durationMs: Date.now() - started,
      code: ['model_timeout', 'usage_limit', 'model_failed', 'invalid_design_output'].includes(result.payload?.code) ? result.payload.code : undefined,
    });
  }
  if (streaming) {
    send({ result });
    return response.end();
  }
  if (result.setCookie) response.setHeader('Set-Cookie', result.setCookie);
  return response.status(result.status).json(result.payload);
}
