import { readChatReply, readDimensionChecks, readModelId } from './spec.js';
import { declineIssue, describeOutcome, findProblems, newLoop, progressLabel, recordAttempt, repairIssues, loopLimits } from './build-loop.js';

// The browser has to stay open for these builds, so they get fewer rounds than background builds.
const browserLimits = { ...loopLimits, rounds: 6, patience: 3 };

export async function runDesignTurn(input, { generate, build, progress }) {
  const readReply = value => {
    try {
      const result = readChatReply(value);
      if (result.design && input.prototype) result.design = { ...result.design, concept: true, needsReview: true };
      return result;
    } catch (error) {
      throw Object.assign(error, { code: 'invalid_design_output' });
    }
  };
  let checks = readDimensionChecks(input.plannedChecks);
  let loop = newLoop();
  let best;
  let first;
  let modelId;
  let repair = null;
  let declined = 0;
  let said;
  let problems;
  while (true) {
    let attempted;
    let reply;
    let candidate;
    try {
      const payload = await generate(repair ? { ...input, repair } : input);
      modelId = readModelId(payload.model) ?? modelId;
      reply = readReply(payload);
      if (!reply.design && !repair) return { reply, modelId };
      if (!checks.length) checks = readDimensionChecks(payload.checks);
      if (!reply.design) {
        // Words instead of a repair: ask once more, then believe it.
        said = reply.reply;
        if (++declined >= loopLimits.declines && best) return finish('declined');
        problems = findProblems({ error: declineIssue(said) });
      } else {
        declined = 0;
        first ??= reply;
        attempted = reply.design;
        progress('Building and checking the 3D preview…', modelId);
        try {
          candidate = await build(reply.design, checks);
          attempted = candidate.attempted ?? candidate.design ?? reply.design;
          problems = findProblems({ failures: candidate.failures, rejected: payload.rejected, dimensions: candidate.dimensionReport });
        } catch (error) {
          problems = findProblems({ error: String(error.message || 'The geometry could not be built.').slice(0, 600) });
        }
      }
    } catch (error) {
      if (input.stage === 'discuss' || !['model_timeout', 'invalid_design_output'].includes(error.code)) {
        if (!best) throw error;
        if (error.code !== 'usage_limit') problems = best.problems;
        return finish(error.code === 'usage_limit' ? 'limit' : 'stalled');
      }
      problems = findProblems({ error: String(error.message).slice(0, 600) });
    }
    const verdict = recordAttempt(loop, problems, { hasModel: Boolean(candidate), limits: browserLimits });
    loop = verdict.loop;
    if (verdict.best) best = { candidate, reply, problems, attempted };
    if (!problems.length || verdict.stop) return finish(verdict.stop);
    loop = { ...loop, round: loop.round + 1 };
    repair = { candidate: attempted ?? repair?.candidate ?? null, issues: repairIssues(problems, loop), checks };
    progress(progressLabel(problems, loop.round).replace(/…?$/, '…'), modelId);
  }

  function finish(stop) {
    if (!best) {
      return {
        reply: {
          reply: 'I couldn’t get the new model to pass its geometry checks. The preview still shows the previous model.',
          choices: ['Review the requested dimensions', 'Try another revision'],
        }, modelId, issues: [...new Set(problems.map(problem => problem.text))],
      };
    }
    const outcome = describeOutcome({ reply: first.reply, problems: best.problems, loop, adjusted: best.candidate.adjustedLabels, stop, said: stop === 'declined' ? said : undefined });
    return {
      reply: { ...best.reply, reply: outcome.text },
      modelId, candidate: best.candidate, check: outcome.check, repaired: loop.round > 0,
    };
  }
}
