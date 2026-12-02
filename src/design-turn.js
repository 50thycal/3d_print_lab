import { readChatReply, readDimensionChecks, readModelId } from './spec.js';

function describeFailure({ label, target, actual, issue }) {
  return [label + ' — expected ' + target + (actual ? ', measured ' + actual : '') + '.', issue].join(' ');
}

export async function runDesignTurn(input, { generate, build, progress }) {
  let payload;
  let reply;
  let modelId;
  let generationIssue;
  const readReply = value => {
    try {
      const result = readChatReply(value);
      if (result.design && input.prototype) result.design = { ...result.design, concept: true, needsReview: true };
      return result;
    } catch (error) {
      throw Object.assign(error, { code: 'invalid_design_output' });
    }
  };
  try {
    payload = await generate(input);
    modelId = readModelId(payload.model);
    reply = readReply(payload);
    if (!reply.design) return { reply, modelId };
  } catch (error) {
    if (input.stage === 'discuss' || !['model_timeout', 'invalid_design_output'].includes(error.code)) throw error;
    generationIssue = String(error.message).slice(0, 300);
  }
  const checks = readDimensionChecks(payload?.checks ?? input.plannedChecks);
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

  const first = generationIssue ? { issues: [generationIssue] } : await inspect(reply.design);
  if (!first.issues.length) return { reply, modelId, candidate: first.candidate };
  const repair = { candidate: reply?.design ?? null, issues: first.issues, checks };
  progress(generationIssue ? 'Retrying with a focused CAD build…' : 'Asking the AI to fix the failed geometry checks…', modelId);
  let outcome;
  try {
    payload = await generate({ ...input, repair });
    modelId = readModelId(payload.model) ?? modelId;
    const revised = readReply(payload);
    outcome = await inspect(revised.design);
    if (!outcome.issues.length) return { reply: revised, modelId, candidate: outcome.candidate, repaired: true };
  } catch (error) {
    outcome = { issues: [...first.issues, 'Repair: ' + String(error.message || 'The request did not complete.').slice(0, 240)] };
  }

  reply = {
    reply: 'I couldn’t get the new model to pass its geometry checks. The preview still shows the previous model.',
    choices: ['Review the requested dimensions', 'Try another revision'],
  };
  return { reply, modelId, issues: [...new Set([...outcome.issues, ...first.issues])] };
}
