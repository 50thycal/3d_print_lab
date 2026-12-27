// Decides whether a build is finished, needs another round, or has stopped getting better.
// Shared by the background worker and the browser so both behave the same way.

export const loopLimits = {
  rounds: 12, // Repairs after the first build.
  patience: 4, // Rounds in a row without a better model.
  reviews: 4, // Picture checks, each a separate AI turn.
  minutes: 45, // No new round starts after this.
  declines: 2, // Repairs in a row that answered in words. The second one is believed.
};

export const newLoop = (now = Date.now()) => ({ round: 0, reviews: 0, tries: {}, sinceBest: 0, started: now });

const reasons = {
  misplaced: 'It kept missing the surface.',
  empty_solid: 'It would have removed the whole part.',
  shape: 'The shape would not form.',
  loose: 'It would not attach to the body.',
  time: 'The build ran out of time before it.',
  slow: 'It took too long to build.',
  color: 'Its color would not show.',
};

/** Everything known to be wrong with one attempt, with a weight for comparing attempts. */
export function findProblems({ error, failures = [], rejected = [], dimensions = [], review = [] }) {
  return [
    ...(error ? [{ key: 'The model', weight: 1000, text: error, reason: error }] : []),
    ...failures.map(({ label, code, error: text }) => ({ key: label, weight: 10, text, reason: reasons[code] ?? reasons.shape })),
    ...rejected.map(({ label, error: text }) => ({ key: label, weight: 10, text: `“${label}” was left out of the model. ${text}`, reason: 'Its measurements could not be used.' })),
    ...dimensions.filter(row => row.issue).map(row => ({
      key: row.label, weight: 5, text: `${row.label}: expected ${row.target}, measured ${row.actual ?? 'nothing'}. ${row.issue}`, reason: `Expected ${row.target}, measured ${row.actual ?? 'nothing'}.`,
    })),
    ...review.filter(item => !['met', 'unseen'].includes(item.status)).map(({ requirement, status, evidence, fix }) => ({
      key: requirement, weight: status === 'partly' ? 2 : 4, seen: true, reason: evidence || 'It does not match the request yet.',
      text: `Requested: ${requirement}. The finished model shows it as ${status}. ${evidence}${fix ? ' Suggested fix: ' + fix : ''}`,
    })),
  ];
}

const scoreOf = problems => problems.reduce((sum, problem) => sum + problem.weight, 0);

/** Record one attempt. Returns the updated loop, whether it is the best so far, and any reason to stop. */
export function recordAttempt(loop, problems, { hasModel = true, now = Date.now(), limits = loopLimits } = {}) {
  const score = scoreOf(problems);
  const best = hasModel && (loop.bestScore === undefined || score < loop.bestScore);
  const tries = {};
  for (const { key } of problems) tries[key] = (loop.tries[key] ?? 0) + 1;
  const next = { ...loop, tries: { ...loop.tries, ...tries }, sinceBest: best ? 0 : loop.sinceBest + 1, ...(best && { bestScore: score }) };
  const stop = !problems.length ? null
    : next.sinceBest >= limits.patience ? 'stalled'
      : next.round >= limits.rounds ? 'rounds'
        : now - loop.started > limits.minutes * 60_000 ? 'time' : null;
  return { loop: next, best, stop };
}

/** What the next repair is told, with a push to a new approach when a detail keeps failing. */
export function repairIssues(problems, loop) {
  return problems.slice(0, 24).map(({ key, text }) => {
    const tries = loop.tries[key] ?? 1;
    const push = tries < 2 ? '' : ` This has failed ${tries} times. Do not adjust the same numbers again. Remove it and build it a different way.`;
    return text.slice(0, 890 - push.length) + push;
  });
}

/** The builder answered a repair in words. The next try hears what it said, and may stand by it. */
export const declineIssue = said => `Last response: it held no geometry and said: “${said.trim().replace(/\s+/g, ' ').slice(0, 420)}” Look at each issue again. If the shape, a part or a color can be changed to settle it, return those edits, also when they settle only some of the issues. If no change to the design can, set design to null and say in reply, in plain words for the user and under 40 words, what cannot be done and why.`;

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

export function progressLabel(problems, round) {
  const names = [...new Set(problems.map(problem => problem.key))];
  return `Round ${round + 1} · fixing ${names.length === 1 ? shortName(names[0]) : plural(names.length, 'detail')}`;
}

/** A label that fits one line on a phone. Requirements arrive as whole sentences. */
export function shortName(text, max = 34) {
  const name = text.replace(/[.\s]+$/, '').replace(/^(The|A|An) (?=[a-z])/, '');
  if (name.length <= max) return name;
  return name.slice(0, max + 1).replace(/[\s,;:]+\S*$/, '').replace(/[\s,;:]+(the|a|an|and|of|with|to|in|on|at|is|are)$/, '').slice(0, max) + '…';
}

/** What the user reads, and the record kept one tap behind it. With something missing, that comes first. */
export function describeOutcome({ reply = '', problems = [], loop, review, unasked = [], added = 0, adjusted = [], stop, said, usage, picture }) {
  const missing = problems.filter((problem, index) => problems.findIndex(other => other.key === problem.key) === index)
    .map(({ key, reason }) => ({ label: key.slice(0, 160), reason: String(reason).slice(0, 260) }));
  const ending = {
    limit: 'Your ChatGPT plan reached its limit, so I stopped there.',
    stopped: 'You stopped the build there.',
    time: 'That was the most I could do in 45 minutes.',
    declined: 'I stopped because I found no way to do it in the model.',
  }[stop] ?? (missing.length ? 'I stopped because more tries weren’t making it better.' : '');
  const short = missing.map(item => item.label.replace(/[.\s]+$/, '')).filter(label => label.length <= 40);
  const subject = missing.length > 2 || short.length < missing.length
    ? missing.length === 1 ? 'One thing isn’t right yet' : `${missing.length} things aren’t right yet`
    : short.length === 1 ? `“${short[0]}” isn’t right yet` : `“${short.join('” and “')}” aren’t right yet`;
  // Material, finish and the like cannot be seen in the model. They are the user's to set, so they are named and never repaired.
  const unseen = (review ?? []).filter(item => item.status === 'unseen').map(({ requirement, evidence }) => ({ requirement, evidence }));
  const forPrinting = unseen.length ? `Not something the model can hold, so still to set when you print: ${unseen.map(item => item.requirement.replace(/[.\s]+$/, '')).join('; ').slice(0, 400)}.` : '';
  return {
    text: missing.length ? [`${subject}. ${ending} Everything else is in the model.`, forPrinting].filter(Boolean).join('\n\n') : [reply, added && `I also added ${plural(added, 'detail')} from your photo that the model didn’t have.`, ending, forPrinting].filter(Boolean).join('\n\n'),
    check: {
      rounds: loop.round + 1, pictured: Boolean(review?.length), ...(picture && { picture }),
      items: (review ?? []).map(({ requirement, status, evidence }) => ({ requirement, status, evidence })),
      missing, ...(missing.length && said && { why: said.trim().slice(0, 600) }), ...(unasked.length && { unasked: unasked.slice(0, 12).map(({ detail, where }) => ({ detail, where })) }), ...(missing.length && reply && { about: reply.slice(0, 2000) }), adjusted: adjusted.slice(0, 20), ...(stop && { stop }), ...(usage && { usage }),
    },
  };
}

export const addUsage = (total, turn) => !turn ? total : {
  turns: (total?.turns ?? 0) + 1,
  ...Object.fromEntries(['input', 'cached', 'output', 'reasoning'].map(key => [key, (total?.[key] ?? 0) + (turn[key] ?? 0)])),
};
