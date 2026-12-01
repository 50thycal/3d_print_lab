import { sandboxRequest } from '../subscription/sandbox.js';
import { handleSubscription } from '../subscription/access.js';

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  const secret = process.env.PRINTLAB_OWNER_CODE;
  let streaming = false;
  const send = event => response.write(JSON.stringify(event) + '\n');
  const onProgress = request.headers.accept === 'application/x-ndjson' ? phase => {
    if (!streaming) {
      streaming = true;
      response.status(200);
      response.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    }
    send({ phase });
  } : undefined;
  const result = await handleSubscription(request, {
    secret: secret?.length >= 24 ? secret : undefined, call: sandboxRequest, onProgress,
  });
  if (streaming) {
    send({ result });
    return response.end();
  }
  if (result.setCookie) response.setHeader('Set-Cookie', result.setCookie);
  return response.status(result.status).json(result.payload);
}
