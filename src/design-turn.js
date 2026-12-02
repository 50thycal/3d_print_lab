import { readChatReply, readDimensionChecks, readModelId } from './spec.js';

function describeFailure({ label, target, actual, issue }) {
  return [label + ' — expected ' + target + (actual ? ', measured ' + actual : '') + '.', issue].join(' ');
}

export async function runDesignTurn(input, { generate, build, progress }) {
  let payload = await generate(input);
  let reply = readChatReply(payload);
  let modelId = readModelId(payload.model);
  if (!reply.design) return { reply, modelId };

  const checks = readDimensionChecks(payload.checks);
  const inspect = async design => {
    if (!design) return { issues: ['The repair returned no geometry.'] };
    progress('Building and checking the 3D preview…', modelId);
    try {
      const candidate = await build(design, checks);
      const issues = (candidate.dimensionReport ?? []).filter(row => row.issue).map(describeFailure);
      return { candidate, issues };
    } catch (error) {
      return { issues: [String(error.message || 'The geometry could not be built.').slice(0, 300)] };
    }
  };

  const first = await inspect(reply.design);
  if (!first.issues.length) return { reply, modelId, candidate: first.candidate };
  const repair = { candidate: reply.design, issues: first.issues, checks };
  progress('Asking the AI to fix the failed geometry checks…', modelId);
  let outcome;
  try {
    payload = await generate({ ...input, repair });
    modelId = readModelId(payload.model) ?? modelId;
    const revised = readChatReply(payload);
    outcome = await inspect(revised.design);
    if (!revised.design) outcome.issues.unshift(...first.issues);
    if (!outcome.issues.length) return { reply: revised, modelId, candidate: outcome.candidate, repaired: true };
  } catch (error) {
    outcome = { issues: [...first.issues, 'Repair: ' + String(error.message || 'The request did not complete.').slice(0, 240)] };
  }

  reply = {
    reply: 'I couldn’t get the new model to pass its geometry checks. The preview still shows the previous model.',
    choices: ['Review the requested dimensions', 'Try another revision'],
  };
  return { reply, modelId, issues: outcome.issues };
}
