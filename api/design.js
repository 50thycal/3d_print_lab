import { turnInstructions, chatSchema, designPrompt, finishChatTurn, readModelId } from '../src/spec.js';

import { readDesignInput } from '../src/design-input.js';

const requestModel = 'gpt-5.4-mini';

export async function createDesign(body, authorization, send = fetch) {
  const key = authorization?.match(/^Bearer (sk-[\w-]{12,300})$/)?.[1];
  if (!key) return [401, { error: 'Connect an OpenAI API key to generate a design here.' }];
  let input;
  try {
    input = readDesignInput({ ...body, advanced: false });
  } catch (error) {
    return [400, { error: error.message }];
  }
  const { images } = input;
  const content = [{ type: 'input_text', text: designPrompt(input) }];
  for (const image of images) content.push({ type: 'input_image', image_url: image, detail: 'high' });

  try {
    const result = await send('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(95_000),
      body: JSON.stringify({
        model: requestModel, instructions: turnInstructions(input), store: false,
        reasoning: { effort: 'low' }, max_output_tokens: 24000,
        input: [{ role: 'user', content }],
        text: { format: { type: 'json_schema', name: 'printlab_chat', strict: true, schema: chatSchema } },
      }),
    });
    if (result.status === 401 || result.status === 403) return [401, { error: 'OpenAI rejected this key or model access. Check the key in AI settings.' }];
    if (result.status === 429) return [429, { error: 'OpenAI reached an account usage or billing limit. Check API usage and billing.' }];
    if (result.status === 400 && images.length) return [422, { error: 'OpenAI could not read this request. Try different photos or generate from the description first.' }];
    if (!result.ok) return [502, { error: 'OpenAI could not complete the request. Try again in a moment.' }];
    const payload = await result.json();
    const message = payload.output?.flatMap(item => item.content ?? []).find(item => item.type === 'output_text');
    if (payload.status !== 'completed' || !message) {
      return [422, { error: 'The model could not complete that design. Try a simpler shape or add measurements.' }];
    }
    return [200, { ...finishChatTurn(JSON.parse(message.text), input), model: readModelId(payload.model) ?? requestModel }];
  } catch {
    return [502, { error: 'The AI response was unavailable or invalid. Try again with a shorter description.' }];
  }
}

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return response.status(405).json({ error: 'Use POST to build a design.' });
  }
  const [status, payload] = await createDesign(request.body, request.headers.authorization);
  if (status === 200) console.info(JSON.stringify({
    event: 'printlab.design.finished', provider: 'openai-api', status, requestedModel: requestModel, model: payload.model,
  }));
  return response.status(status).json(payload);
}
