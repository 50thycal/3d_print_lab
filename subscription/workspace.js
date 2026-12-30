import { readDesignInput } from '../src/design-input.js';
import { maxReferencePhotos, readDimensionChecks, readPlanComponents, readChatReply, readModelId, readRequirements, referencePhotos } from '../src/spec.js';
import { addUsage, declineIssue, describeOutcome, findProblems, newLoop, progressLabel, recordAttempt, repairIssues, loopLimits } from '../src/build-loop.js';
import { buildCadPreview } from '../src/cad-preview.js';
import { compactChat, readVersionDesign, saveVersion } from './version-store.js';
import { markRequirements } from '../src/marks.js';
import { userMessage } from '../src/chat-message.js';
import { chatFolder } from '../src/folders.js';
import { readModelColor } from '../src/model-color.js';
import { updateRecord } from './private-store.js';
import { firstTryIssue, isImported } from '../src/import-spec.js';
import { loadGuide } from './imported.js';
import { fitRequirements, nextFitTest, readBrief, readFitTest, readMeasures } from '../src/guided.js';
import { drawIdeas, forgetPhotos, guidedInput, keepPhotos, loadPhotos, loadPicture, printCost, withoutMissing } from './guided-steps.js';

export const isId = value => typeof value === 'string' && /^[\w-]{1,80}$/.test(value);
export const chatPath = id => 'printlab/chats/' + id + '.json';
const jobPath = id => 'printlab/jobs/' + id + '.json';
const photoPath = id => 'printlab/job-photos/' + id + '.json';
const stageWindow = 6 * 60_000;
const attemptOf = pending => pending?.attempt ?? 0;
const sameTask = (chat, id, attempt) => chat?.pending?.id === id && attemptOf(chat.pending) === attempt;
const expired = (chat, now) => chat?.pending && now - (chat.pending.started ?? chat.updated) >= stageWindow;

export function readWorkspaceChat(chat) {
  if (!isId(chat?.id) || !Number.isFinite(chat.updated) ||
      !Array.isArray(chat.messages) || !Array.isArray(chat.versions) ||
      !Number.isInteger(chat.selected) || chat.selected < -1 || chat.selected >= chat.versions.length ||
      chat.versions.some(version => !version?.design && typeof version?.ref !== 'string')) throw new Error('This chat could not be saved. Check its archive format or size.');
  return {
    id: chat.id, updated: chat.updated, messages: chat.messages, versions: chat.versions, selected: chat.selected,
    draft: typeof chat.draft === 'string' ? chat.draft.slice(0, 4000) : '',
    measurement: typeof chat.measurement === 'string' ? chat.measurement.slice(0, 500) : '',
    ...(typeof chat.title === 'string' && { title: chat.title.trim().slice(0, 80) }),
    ...(readModelColor(chat.modelColor) && { modelColor: readModelColor(chat.modelColor) }),
    prototype: chat.prototype === true, folder: chatFolder(chat),
    ...(readBrief(chat.brief) && { brief: readBrief(chat.brief) }),
  };
}

export async function saveChat(store, chat) {
  const compact = await compactChat(store, chat);
  return updateRecord(store, chatPath(chat.id), current =>
    current?.pending || current?.updated > chat.updated ? current : { ...compact, ...(current?.lastJob && { lastJob: current.lastJob }), ...(current?.buildError && { buildError: current.buildError }) });
}

/** Where the project stands with its test print, after what the user just decided. */
function fitStep(chat, version, { step, fit: answer } = {}) {
  const { approved, fit } = chat.brief ?? {};
  if (step === 'fit' && approved) return { fitting: {}, fresh: true, brief: { fit: undefined } };
  if (!version?.test || !fit) return {};
  if (step === 'full') return { fresh: true, brief: { fit: { ...fit, result: undefined, skipped: true } } };
  if (step !== 'fitted') return { fitting: fit, brief: { fit: { ...fit, result: undefined } } };
  const note = typeof answer?.note === 'string' ? answer.note : '';
  if (['tight', 'loose'].includes(answer?.pick)) {
    const next = nextFitTest(fit, answer.pick);
    return { fitting: next, brief: { fit: next } };
  }
  if (!fit.variants.some(item => item.number === answer?.pick)) throw new Error('Say which number of the test print fits.');
  return { fresh: true, brief: { fit: { ...fit, skipped: false, result: { number: answer.pick, note } } } };
}

export async function startBuild(store, enqueue, body, legacyStore) {
  const chat = await compactChat(store, readWorkspaceChat(body.chat));
  const id = body.id;
  if (!isId(id)) throw new Error('Invalid build ID.');
  const version = chat.versions[chat.selected];
  let previous = body.input?.previous;
  if (version?.ref) {
    try { previous = await readVersionDesign(store, version.ref, legacyStore); }
    catch (error) {
      if (error.code !== 'missing_version') throw error;
      throw new Error('This chat has an unavailable model version selected. Choose another version or start a new project.');
    }
  }
  // The steps before a build use the same queue. What was decided in them comes from the saved project, not from the page.
  const step = body.step !== 'options' ? 'build' : chat.brief ? 'options' : 'measure';
  const fit = step === 'build' ? fitStep(chat, version, body) : {};
  if (fit.fresh) previous = null;
  if (fit.brief) chat.brief = readBrief({ ...chat.brief, ...fit.brief });
  const guided = step === 'build' && !chat.brief ? {} : await guidedInput(store, chat, step);
  const input = readDesignInput({ ...body.input, ruled: null, fitting: fit.fitting, ...guided, previous: step === 'build' ? previous : null, stage: step, advanced: true, repair: null, plan: null });
  const planner = body.planning && step === 'build' ? readDesignInput({
    ...input, model: body.planning.model, effort: body.planning.effort, stage: 'plan',
  }) : null;
  if (input.fitting) input.requirements = fitRequirements(input.fitting.variants?.length ?? 3);
  else if (input.marks) input.requirements = readRequirements(markRequirements(input.marks));
  const planning = planner && { model: planner.model, effort: planner.effort };
  // A test print is small enough to build without a plan. The plan waits for the full part.
  const firstPhase = planning && !input.fitting ? 'plan' : step;
  let photos = chat.brief?.photos ?? [];
  const path = jobPath(id);
  const existing = await store.read(path);
  if (existing && existing.data.chatId !== chat.id) throw new Error('This build belongs to a different chat.');
  if (!existing) {
    const { images, ...buildInput } = input;
    // Copies with a ruled grid on them. They are only for finding what to measure and go when that is done.
    if (step === 'measure' && images.length && Array.isArray(body.input.ruled)) await store.write(photoPath(id), { ruled: body.input.ruled });
    if (images.length && (step !== 'build' || chat.brief)) photos = [...new Set([...photos, ...await keepPhotos(store, chat.id, images)])].slice(-maxReferencePhotos);
    else if (images.length) {
      if (!await store.write(photoPath(id), { images })) {
        const photo = await store.read(photoPath(id), { immutable: true });
        if (!photo || JSON.stringify(referencePhotos(photo.data)) !== JSON.stringify(images)) {
          throw new Error('This build ID already has different photos.');
        }
      }
    }
    if (!await store.write(path, { chatId: chat.id, input: buildInput, hasPhoto: photos.length + images.length > 0, photoCount: photos.length || images.length, ...(photos.length && { photos }), planning, phase: firstPhase, ...(isImported(previous) && version?.asset && { before: version.asset }) })) {
      const raced = await store.read(path);
      if (raced?.data.chatId !== chat.id) throw new Error('This build belongs to a different chat.');
    }
  }
  const stored = await updateRecord(store, chatPath(chat.id), current => {
    if (current?.pending?.id === id || current?.lastJob === id) return current;
    if (current?.pending) throw new Error('This chat already has a build in progress.');
    if (current?.updated > chat.updated) throw new Error('This chat changed on another device. Reopen it and try again.');
    const messages = [...chat.messages, userMessage(input, id)];
    const brief = step === 'build' && !chat.brief ? null : readBrief({ ...chat.brief, goal: chat.brief?.goal ?? input.description, photos });
    return { ...chat, messages, ...(brief && { brief }), pending: { id, phase: firstPhase, planned: firstPhase === 'plan', ...(input.fitting && { testing: true }), ...(input.images.length && { photoReceipt: 'waiting', photoCount: input.images.length }), started: Date.now() } };
  });
  if (stored.lastJob !== id) await enqueue(id, existing?.data.phase ?? firstPhase, attemptOf(stored.pending), existing?.data.step ?? 0);
  return stored;
}

/** Take the photos out of a guided project. The project itself stays. */
export async function removePhotos(store, chatId) {
  if (!isId(chatId)) throw new Error('Invalid build ID.');
  const chat = await updateRecord(store, chatPath(chatId), current => {
    if (current?.pending) throw new Error('This chat already has a build in progress.');
    if (!current?.brief?.photos) return current;
    const { photos: _photos, ...brief } = current.brief;
    return { ...current, brief, updated: Math.max(Date.now(), current.updated + 1) };
  });
  await forgetPhotos(store, chatId);
  return chat;
}

export async function resumeBuild(store, enqueue, chatId, id) {
  if (!isId(chatId) || !isId(id)) throw new Error('Invalid build ID.');
  const chat = (await store.read(chatPath(chatId)))?.data;
  const job = (await store.read(jobPath(id)))?.data;
  if (chat?.pending?.id === id && job?.chatId === chatId && Object.hasOwn(stageNames, job.phase)) {
    await enqueue(id, job.phase, attemptOf(chat.pending), job.step ?? 0, job.wait ?? 0);
  }
  return chat ?? null;
}

function clearPending(chat, reason, now) {
  const { pending, ...saved } = chat;
  return { ...saved, lastJob: pending.id, buildError: reason, updated: Math.max(now, chat.updated + 1) };
}

export async function stopBuild(store, chatId, id) {
  if (!isId(chatId) || !isId(id)) throw new Error('Invalid build ID.');
  const stopped = 'Build stopped. Your draft is ready to retry.';
  const record = await store.read(jobPath(id)).catch(() => null);
  if (record?.data.chatId === chatId && record.data.best) {
    const chat = await deliver(store, id, record, { stop: 'stopped' });
    if (chat) return chat;
  }
  const saved = await updateRecord(store, chatPath(chatId), chat => chat?.pending?.id === id
    ? clearPending(chat, stopped, Date.now()) : chat);
  if (saved?.lastJob === id && saved.buildError === stopped) await store.remove?.(photoPath(id)).catch(() => {});
  return saved;
}

export async function recoverBuild(store, enqueue, chat, now = Date.now()) {
  if (!expired(chat, now)) return chat;
  const id = chat.pending.id;
  const record = await store.read(jobPath(id)).catch(error => {
    console.warn(JSON.stringify({ event: 'printlab.background.unreadable_checkpoint', id, code: error?.code, kind: error?.name }));
    return null;
  });
  const job = record?.data;
  const canResume = job?.chatId === chat.id && Object.hasOwn(stageNames, job.phase);
  const step = job?.step ?? 0;
  // Each step may restart once. A long build has many steps, so one early stall must not use up the only retry.
  const attempt = attemptOf(chat.pending) + 1;
  const spent = chat.pending.restartedStep === step;
  if (canResume && spent && job.best) {
    const delivered = await deliver(store, id, record, { stop: 'stalled' });
    if (delivered) return delivered;
  }
  const updated = await updateRecord(store, chatPath(chat.id), current => {
    if (!sameTask(current, id, attemptOf(chat.pending)) || !expired(current, now)) return current;
    if (!canResume || spent) return clearPending(current, 'The background build stalled. Your draft is ready to retry.', now);
    const { photoReceipt, planned, round, testing } = current.pending;
    return { ...current, pending: { id, phase: job.phase, planned, round, ...(testing && { testing }), photoReceipt: job.photoReceipt ?? photoReceipt, photoCount: job.photoCount, attempt, restartedStep: step, started: now, label: 'Restarting the stalled build' } };
  });
  if (updated?.pending?.id === id && attemptOf(updated.pending) === attempt && updated.pending.started === now) {
    try {
      await enqueue(id, updated.pending.phase, attempt, step, job.wait ?? 0);
    } catch (error) {
      await updateRecord(store, chatPath(chat.id), current =>
        sameTask(current, id, attempt) && current.pending.label === updated.pending.label
          ? { ...current, pending: { ...chat.pending, started: now - stageWindow } } : current);
      throw error;
    }
  }
  return updated;
}

const stageNames = {
  measure: 'Looking at what has to fit', options: 'Thinking up ideas', sketch: 'Drawing the ideas',
  plan: 'Planning', build: 'Designing', compile: 'Checking the 3D solid', review: 'Comparing the model with your request',
  repair: 'Fixing details', recompile: 'Checking the revision',
};
const message = error => String(error?.message || 'The request did not complete.').slice(0, 600);
// Four waits of about 200 seconds. The worker gives up on a turn by itself before this.
const maxWaits = 4;
// Passes of about three minutes for one model. The last one takes whatever is built by then.
const maxPasses = 8;
const buildFamily = phase => phase === 'build' || phase === 'repair';

function buildMessages(input, result) {
  const turn = userMessage(input);
  const response = { role: 'assistant', text: result.reply.reply, choices: result.reply.choices };
  if (result.model) response.model = result.model;
  if (result.planningModel) response.planningModel = result.planningModel;
  if (result.photoReceipt) {
    response.photoReceipt = result.photoReceipt;
    if (input.photoCount > 1) response.photoCount = input.photoCount;
  }
  if (result.issues?.length) response.issues = result.issues;
  if (result.check) response.check = result.check;
  return [turn, response];
}

function asError(result) {
  return Object.assign(new Error(result.payload?.error || 'The build did not complete.'), { code: result.payload?.code, status: result.status });
}

/** Save the outcome to the chat and close the job. The task check fences late or repeated deliveries. */
async function finishBuild(store, id, record, attempt, { reply, candidate, issues, check, model, photoReceipt, shown, brief, test }) {
  const job = record.data;
  const chatKey = chatPath(job.chatId);
  const matches = chat => attempt === undefined ? chat?.pending?.id === id : sameTask(chat, id, attempt);
  const initial = (await store.read(chatKey))?.data;
  if (!matches(initial)) return null;
  const compact = await compactChat(store, initial);
  const versionRecord = candidate && await saveVersion(store, {
    design: candidate.design, dimensionReport: candidate.dimensionReport, asset: candidate.asset,
  });
  const saved = await updateRecord(store, chatKey, chat => {
    if (!matches(chat)) return chat;
    const output = { ...chat, versions: [...compact.versions], updated: Math.max(Date.now(), chat.updated + 1), lastJob: id, draft: issues?.length ? chat.draft || job.input.description : '' };
    delete output.pending;
    if (brief) output.brief = readBrief({ ...chat.brief, ...brief });
    const [turn, response] = buildMessages({ ...job.input, photoCount: job.photoCount ?? (job.hasPhoto || job.input.image ? 1 : 0) }, { reply, issues, check, model: readModelId(model ?? job.model), planningModel: job.planningModel, photoReceipt });
    Object.assign(response, shown);
    if (candidate) {
      const selected = output.versions[output.selected];
      if (selected?.ref === versionRecord.ref) {
        output.versions[output.selected] = { ...selected, ...versionRecord, ...(test && { test }) };
      } else {
        // A full part does not go back to the test print it came from.
        output.versions.push({ ...versionRecord, ...(test && { test }), parent: selected?.test && !test ? -1 : output.selected });
        output.selected = output.versions.length - 1;
      }
      response.version = output.selected;
      if (candidate.previewUnavailable) response.text += '\n\nThe saved model exceeds the browser preview budget.';
      if (candidate.omittedLabels?.length) response.text += '\n\nOptional details omitted: ' + candidate.omittedLabels.join(', ') + '.';
    }
    output.messages = chat.messages.some(message => message?.buildId === id)
      ? [...chat.messages, response] : [...chat.messages, turn, response];
    return output;
  });
  // Photos and rejected CAD stay in the job only while it is active.
  await store.write(jobPath(id), { chatId: job.chatId, phase: 'finished' }, record.etag);
  if (job.hasPhoto && !job.photos) await store.remove?.(photoPath(id)).catch(() => {});
  return saved;
}

/** Hand over the best model this job has made, and say plainly what is still wrong with it. */
async function deliver(store, id, record, { stop, attempt, model, photoReceipt = record.data.photoReceipt } = {}) {
  const { best, loop, usage, summary, added, said, fitTest } = record.data;
  const outcome = describeOutcome({ reply: summary ?? best.reply.reply, problems: best.problems, loop, review: best.review, unasked: best.unasked, added, adjusted: best.adjusted, stop, said, usage, picture: best.pictured && best.candidate.asset });
  return finishBuild(store, id, record, attempt, {
    reply: { ...best.reply, reply: outcome.text, choices: best.problems.length ? ['Keep working on what is missing', 'Leave those details out'] : best.reply.choices },
    ...((best.cost || fitTest) && { shown: { ...(best.cost && { print: best.cost }), ...(fitTest && { fit: fitTest }) } }), ...(fitTest && { brief: { fit: fitTest }, test: true }),
    // The picture check runs on the planning model. The label names the one that built the shape.
    candidate: best.candidate, check: { ...outcome.check, ...(best.kept && { kept: best.kept }) }, model: record.data.model ?? model, photoReceipt,
  });
}

export async function processBuild({ id, phase, attempt = 0, step = 0, wait = 0 } = {}, { store, enqueue, call, compile, deliveries = 1, now = Date.now }) {
  if (!isId(id) || !Object.hasOwn(stageNames, phase)) return;
  const path = jobPath(id);
  const record = await store.read(path);
  if (!record) return;
  const job = record.data;
  const chatKey = chatPath(job.chatId);
  if (!sameTask((await store.read(chatKey))?.data, id, attempt)) return;
  if (job.phase !== phase || (job.step ?? 0) !== step) {
    if (Object.hasOwn(stageNames, job.phase)) await enqueue(id, job.phase, attempt, job.step ?? 0, job.wait ?? 0);
    return;
  }
  // A repeated delivery of an earlier wait would only watch the same turn twice.
  if (wait < (job.wait ?? 0)) return;

  let photoReceipt = job.photoReceipt ?? (job.hasPhoto ? 'waiting' : undefined);
  const report = async (label, model, stage = phase, { progressOnly = false, components = job.components, round } = {}) => updateRecord(store, chatKey, chat => {
    if (!sameTask(chat, id, attempt) || progressOnly && chat.pending.phase !== phase) return chat;
    const pending = chat.pending;
    const sameStage = stage === pending.phase && (round === undefined || round === pending.round);
    const modelId = model ?? (sameStage ? pending.model : undefined);
    // A long turn is alive as long as it is being watched, so refresh its clock about once a minute.
    const fresh = sameStage && pending.started && now() - pending.started < 60_000;
    if (fresh && pending.label === label && pending.model === modelId && pending.photoReceipt === photoReceipt && JSON.stringify(pending.components) === JSON.stringify(components)) return chat;
    return { ...chat, pending: { ...pending, phase: stage, label, model: modelId, photoReceipt, components: components ?? pending.components, round: round ?? pending.round, started: fresh ? pending.started : now() } };
  });
  const stageLabel = phase === 'repair' && job.label ? job.label : stageNames[phase];
  await report(stageLabel);
  let activity = Promise.resolve();
  let model;
  let currentLabel = stageLabel;
  const progress = (event, name) => {
    if (event === 'model') model = readModelId(name);
    const label = phase === 'repair' || phase === 'review' ? undefined
      : { reasoning: 'Reasoning through the design', replying: 'Preparing the CAD response', queued: 'Waiting for another build to finish' }[event];
    if (event === 'photoReceived' && job.hasPhoto && phase !== 'review') photoReceipt = phase === 'plan' ? 'planning' : 'building';
    else if (event !== 'model' && !label) return;
    if (label) currentLabel = label;
    activity = activity.then(() => report(currentLabel, model, phase, { progressOnly: true })).catch(() => {});
  };

  const log = (status, detail = {}) => console.info(JSON.stringify({
    event: 'printlab.background.finished', id, phase, status, model: readModelId(model ?? job.model), round: job.loop?.round, ...detail,
  }));
  const next = async (nextPhase, fields) => {
    if (!sameTask((await store.read(chatKey))?.data, id, attempt)) return;
    const updated = { ...job, ...fields, photoReceipt, phase: nextPhase, step: step + 1, wait: 0 };
    if (phase === 'plan') delete updated.planning;
    if (updated.input && !updated.input.fitting) delete updated.fitTest;
    if (nextPhase !== 'review') delete updated.render;
    // Persist the stage result before publishing the next step. Redelivery can republish it.
    if (!await store.write(path, updated, record.etag)) {
      throw Object.assign(new Error('The build checkpoint could not be saved.'), { code: 'checkpoint_conflict' });
    }
    await report(nextPhase === 'repair' && updated.label ? updated.label : stageNames[nextPhase], undefined, nextPhase, { components: updated.components, round: updated.loop?.round }).catch(error => {
      console.warn(JSON.stringify({ event: 'printlab.background.progress_failed', id, phase: nextPhase, kind: error?.name }));
    });
    await enqueue(id, nextPhase, attempt, step + 1, 0);
    log('advanced', { nextPhase });
  };
  const keepWaiting = async () => {
    await store.write(path, { ...job, photoReceipt, wait: wait + 1 }, record.etag);
    await enqueue(id, phase, attempt, step, wait + 1);
    log('waiting', { wait: wait + 1 });
  };
  const finish = async outcome => {
    if (await finishBuild(store, id, record, attempt, { model, photoReceipt, ...outcome })) log(outcome.issues?.length ? 'failed' : 'completed');
  };
  const fail = issues => finish({
    reply: { reply: ['measure', 'options', 'sketch'].includes(phase) ? 'I couldn’t come up with pictures this time. Your request is saved and ready to try again.' : job.input.previous
      ? 'I couldn’t finish this revision. Your previous model is still available.'
      : 'I couldn’t finish this build. Your request is saved and ready to retry.', choices: ['Try a focused detail pass', 'Review the requested changes'] },
    issues,
  });
  // End with the best model so far. Only a build that never formed a solid ends without one.
  const conclude = async (state, stop, issues) => {
    const merged = { ...job, ...state };
    if (!merged.best) return fail(issues);
    if (await deliver(store, id, { ...record, data: merged }, { stop, attempt, model, photoReceipt })) log(stop ? 'stopped' : 'completed', { stop, problems: merged.best.problems.length });
  };
  const usageAfter = result => addUsage(job.usage, result.payload?.usage);
  const logTurn = result => console.info(JSON.stringify({
    event: 'printlab.background.generated', id, phase, status: result.status, code: result.payload?.code, round: job.loop?.round,
    model: readModelId(result.payload?.model ?? model), usage: result.payload?.usage,
  }));

  if (deliveries > 8) return conclude({}, 'stalled', ['The background worker could not finish after retrying. Try building again.']);

  const withPhoto = async input => {
    if (job.photos) {
      // Photos of a guided project stay with it. One that was removed since is simply no longer there.
      const kept = await loadPhotos(store, job.photos);
      return kept.length ? { ...input, images: kept } : input;
    }
    if (!job.hasPhoto) return input;
    const { data } = await store.read(photoPath(id), { immutable: true }) ?? {};
    const images = data ? referencePhotos(data) : [];
    if (!images.length || (job.photoCount && images.length !== job.photoCount)) {
      photoReceipt = 'unavailable';
      throw Object.assign(new Error('A reference photo is unavailable. Attach the photos again to retry.'), { code: 'photo_unavailable' });
    }
    return { ...input, images };
  };
  // The ticket survives this function, so a long answer is picked up by the next delivery.
  // The AI cannot know a file it did not design, so it gets measurements and a ruled picture of the model as it is.
  const withGuide = async input => {
    const base = input.built?.design ?? input.repair?.candidate ?? input.previous;
    if (!isImported(base)) return input;
    const asset = (phase === 'review' ? null : job.current) ?? job.before;
    const guide = await loadGuide(store, asset) ?? (job.input.previous && await loadGuide(store, (await compile(job.input.previous, null, {})).payload.asset));
    return guide ? { ...input, guide } : input;
  };
  // The picture somebody said yes to goes along with every step after it.
  const withIdea = async input => {
    const approvedPicture = input.approved && await loadPicture(store, input.approved.asset);
    return approvedPicture ? { ...input, approvedPicture } : input;
  };
  const generate = async input => {
    const result = await call('generate', await withIdea(await withGuide(await withPhoto(input))), progress, { ticket: `${id}-${attempt}-${step}` });
    if (result.status === 409 || result.status === 503) throw asError(result);
    if (result.status === 202) {
      if (wait + 1 < maxWaits) return null;
      return { status: 504, payload: { code: 'model_timeout', error: 'ChatGPT took too long over this step.' } };
    }
    logTurn(result);
    return result;
  };

  if (phase === 'measure') {
    const { ruled } = (await store.read(photoPath(id), { immutable: true }))?.data ?? {};
    const result = await generate({ ...job.input, ...(ruled && { ruled }) });
    if (!result) return keepWaiting();
    const usage = usageAfter(result);
    await store.remove?.(photoPath(id)).catch(() => {});
    const measures = result.status === 200 ? readMeasures(result.payload.measures, job.photoCount) : [];
    if (result.status !== 200 && result.payload?.code === 'usage_limit') return fail([message(asError(result))]);
    if (!measures.length) return next('options', { usage, input: { ...job.input, stage: 'options', measures: [] } });
    return finish({ reply: { reply: result.payload.reply || 'I need a few sizes before I draw anything.', choices: [] }, shown: { measuring: true }, brief: { measures } });
  }

  if (phase === 'options') {
    const kept = job.kept ?? [];
    const showKept = usage => finish({ usage, reply: { reply: withoutMissing(job.said, job.missing), choices: [] }, shown: { options: kept } });
    const result = await generate(job.input);
    if (!result) return keepWaiting();
    if (result.status !== 200) {
      if (kept.length) return showKept(usageAfter(result));
      if (job.retried || !['model_timeout', 'invalid_design_output', 'model_failed'].includes(result.payload?.code)) return fail([message(asError(result))]);
      return next('options', { retried: true, usage: usageAfter(result) });
    }
    const { reply, faults } = result.payload;
    const options = result.payload.options.filter(({ title }) => !kept.some(idea => idea.title === title)).slice(0, 3 - kept.length);
    const usage = usageAfter(result);
    if (!options.length && kept.length) return showKept(usage);
    if (!options.length && !faults.length) return finish({ reply: { reply, choices: [] } });
    if (!options.length && !job.retried) return next('options', { retried: true, usage, input: { ...job.input, sketchFaults: faults } });
    return next('sketch', { said: reply, sketches: options, unread: faults, usage, model: readModelId(result.payload.model) ?? model });
  }

  if (phase === 'sketch') {
    const { options: drawn, faults: undrawn } = await drawIdeas(store, job.sketches, compile);
    const faults = [...(job.unread ?? []), ...undrawn];
    const options = [...(job.kept ?? []), ...drawn];
    console.info(JSON.stringify({ event: 'printlab.background.sketches', id, drawn: drawn.length, kept: job.kept?.length ?? 0, faults: faults.map(fault => fault.issue.slice(0, 160)) }));
    // The good ones are kept, and only the missing ones are asked for once more.
    if (faults.length && !job.retried) return next('options', {
      retried: true, sketches: null, unread: null, kept: options, missing: faults.map(fault => fault.title),
      input: { ...job.input, sketchFaults: faults, ...(options.length && { drawnIdeas: options.map(({ title, how }) => ({ title, how })) }) },
    });
    if (!options.length) return fail(['The ideas could not be drawn this time. Try again, or describe the part in a different way.']);
    return finish({ reply: { reply: withoutMissing(job.said, faults.map(fault => fault.title)), choices: [] }, shown: { options } });
  }

  if (phase === 'plan') {
    let planned;
    try { planned = await generate({ ...job.input, ...job.planning, stage: 'plan' }); }
    catch (error) { if (error.code === 'photo_unavailable') return fail([message(error)]); throw error; }
    if (!planned) return keepWaiting();
    if (planned.status !== 200 && planned.payload?.code !== 'model_timeout') return fail([message(asError(planned))]);
    const plan = planned.payload.plan;
    return next('build', {
      components: readPlanComponents(planned.payload.components), planningModel: readModelId(planned.payload.model ?? model),
      checks: readDimensionChecks(planned.payload.checks), usage: usageAfter(planned),
      input: { ...job.input, ...(plan && { plan }), requirements: readRequirements([...markRequirements(job.input.marks), ...(planned.payload.requirements ?? [])]) },
    });
  }

  const loop = job.loop ?? newLoop(now());
  const patience = { ...loopLimits, ...(!job.best && { patience: 3 }) };
  /** Record what is wrong, then repair it or stop. */
  const continueWith = async (problems, state, { candidate, attempted, hasModel }) => {
    const verdict = recordAttempt(loop, problems, { hasModel, now: now(), limits: patience });
    // A model that already passed every geometry check stays the fallback while its details are being improved.
    const best = job.reviewed?.best ?? (verdict.best && candidate ? { ...candidate, problems } : job.best);
    const merged = { ...state, loop: verdict.loop, best };
    if (verdict.stop) return conclude(merged, verdict.stop, problems.map(problem => problem.text));
    const round = verdict.loop.round + 1;
    // Go back to the best attempt when the latest edit clearly made things worse.
    const worse = !verdict.best && best?.attempted && problems.reduce((sum, item) => sum + item.weight, 0) > verdict.loop.bestScore + 20;
    const target = worse ? best.attempted : attempted;
    const targets = worse ? best.problems : problems;
    return next('repair', {
      ...merged, ...(isImported(attempted) && { current: (worse ? best : candidate)?.candidate.asset ?? job.current }), loop: { ...verdict.loop, round }, label: progressLabel(targets, round),
      input: { ...job.input, escalate: verdict.loop.sinceBest >= 2 || problems.some(problem => verdict.loop.tries[problem.key] >= 3), repair: { candidate: target ?? null, issues: repairIssues(targets, verdict.loop), checks: state.checks ?? job.checks ?? [] } },
    });
  };

  if (buildFamily(phase)) {
    const repairing = job.input.repair?.candidate;
    let result;
    try { result = await generate(repairing?.engine === 'cadquery' ? { ...job.input, previous: null } : job.input); }
    catch (error) { if (error.code === 'photo_unavailable') return conclude({}, 'stalled', [message(error)]); throw error; }
    if (!result) return keepWaiting();
    const usage = usageAfter(result);
    model = readModelId(result.payload?.model) ?? model;
    let reply;
    let problem;
    let declined = 0;
    const { fitting } = job.input;
    let fitTest = job.fitTest ?? readFitTest(fitting);
    if (result.status !== 200) {
      const error = asError(result);
      if (error.code === 'usage_limit') return conclude({ usage }, 'limit', [message(error)]);
      if (!['model_timeout', 'invalid_design_output', 'model_failed'].includes(error.code)) return conclude({ usage }, 'stalled', [message(error)]);
      problem = message(error);
    } else {
      try { reply = readChatReply(result.payload); }
      catch (error) { problem = message(error); }
      if (reply?.design && job.input.prototype) reply.design = { ...reply.design, concept: true, needsReview: true };
      if (reply && !reply.design && fitting && !job.input.previous && !job.best && !repairing) {
        // Nothing here has to fit to a tenth of a millimeter, so the full part comes straight away.
        const { fitting: _fitting, requirements: _requirements, repair: _repair, ...full } = job.input;
        return next(job.planning ? 'plan' : 'build', { usage, model, loop: undefined, input: { ...full, repair: null, requirements: readRequirements(markRequirements(full.marks)) } });
      }
      if (reply?.design && fitting) {
        // Checking the sizes is what the test is for, so there is nothing to confirm before printing it.
        reply.design = { ...reply.design, needsReview: false, assumptions: [] };
        fitTest ??= readFitTest(result.payload.fitTest);
        if (!fitTest) problem = 'fitTest is missing or does not list the variants in order, from the tightest to the loosest, numbered from 1.';
      }
      if (reply && !reply.design) {
        // A question back is a fine answer to the request.
        const unsure = isImported(job.input.previous) && !job.best && !repairing && job.components?.length > 0;
        if (unsure ? loop.declined : phase === 'build') return finish({ reply });
        // During a repair, words mean the builder sees no way to do it. Ask the stronger model once more, then believe it.
        declined = (loop.declined ?? 0) + 1;
        if (job.best && declined >= loopLimits.declines) return conclude({ usage, said: reply.reply }, 'declined');
        problem = unsure ? firstTryIssue(reply.reply) : declineIssue(reply.reply);
      } else if (reply && reply.design.engine !== 'cadquery') problem = 'The builder returned a design without CAD operations.';
    }
    if (problem) {
      // Nothing new was built. Try again from the same place with less to read.
      const timedOut = result.payload?.code === 'model_timeout';
      const verdict = recordAttempt(loop, [{ key: 'The AI response', weight: 0 }], { hasModel: false, now: now(), limits: patience });
      if (verdict.stop) return conclude({ usage, loop: verdict.loop }, verdict.stop, [problem]);
      const round = verdict.loop.round + 1;
      const earlier = (job.input.repair?.issues ?? []).filter(issue => !issue.startsWith('Last response: '));
      return next('repair', {
        usage, model, loop: { ...verdict.loop, round, declined }, label: `Round ${round + 1} · trying again`,
        input: { ...job.input, ...(declined && { escalate: true }), ...(timedOut && job.input.previous && { effort: null, conversation: (job.input.conversation ?? []).slice(-4) }),
          repair: { candidate: repairing ?? null, issues: [declined ? problem : 'Last response: ' + problem, ...earlier].slice(0, 24), checks: job.checks ?? [] } },
      });
    }
    return next(phase === 'repair' ? 'recompile' : 'compile', {
      ...(fitTest && { fitTest }), reply, model, loop: { ...loop, declined: 0 }, usage, summary: phase === 'build' || !job.summary ? reply.reply : job.summary,
      rejected: result.payload.rejected ?? [], checks: job.checks?.length ? job.checks : readDimensionChecks(result.payload.checks),
    });
  }

  if (phase === 'review') {
    const { design } = job.best.candidate;
    const { repair: _repair, previous: _previous, ...brief } = job.input;
    let result;
    try { result = await generate({ ...brief, ...job.planning, model: null, effort: null, stage: 'review', render: job.render, built: { dimensions: job.dimensions, views: job.views, change: job.change, partDimensions: job.partDimensions, design } }); }
    catch (error) { if (error.code !== 'photo_unavailable') throw error; }
    if (result === null) return keepWaiting();
    // The solid is already complete. A picture check that cannot run is not a reason to withhold it.
    if (result?.status !== 200) return conclude({ usage: result && usageAfter(result) }, result?.payload?.code === 'usage_limit' ? 'limit' : undefined);
    // What the photo shows and nobody listed is either asked for and built, or offered to the user.
    // Only the first check adds to the list, so later attempts are held to the same measure.
    const unlisted = result.payload.unlisted ?? [];
    const wanted = loop.reviews ? [] : unlisted.filter(item => item.wanted);
    const review = [...(result.payload.review ?? []), ...wanted.map(({ detail, where }) => ({ requirement: detail, status: 'missing', evidence: 'It is in your photo and not in the model.', fix: where && `Position: ${where}` }))];
    const problems = findProblems({ review, rejected: job.rejected });
    const reviewed = { ...job.best, review, problems, unasked: unlisted.filter(item => !wanted.includes(item)) };
    const requirements = readRequirements([...(job.input.requirements ?? []), ...wanted.map(item => item.detail)]);
    const state = { usage: usageAfter(result), loop: { ...loop, reviews: loop.reviews + 1 }, ...(wanted.length && { added: wanted.length }) };
    if (!problems.length) return conclude({ ...state, best: reviewed });
    // Compare reviewed models with each other. The first review sets the mark to beat.
    const earlier = job.reviewed;
    const score = problems.reduce((sum, item) => sum + item.weight, 0);
    const better = !earlier || score < earlier.score;
    const stay = better ? 0 : (earlier.since ?? 0) + 1;
    const leading = better ? { best: reviewed, score, since: 0 } : { ...earlier, since: stay };
    const stop = state.loop.reviews >= loopLimits.reviews ? 'rounds' : stay >= 2 ? 'stalled'
      : loop.round >= loopLimits.rounds ? 'rounds' : now() - loop.started > loopLimits.minutes * 60_000 ? 'time' : null;
    const tries = { ...loop.tries };
    for (const { key } of problems) tries[key] = (tries[key] ?? 0) + 1;
    if (stop) return conclude({ ...state, best: leading.best }, stop);
    const round = loop.round + 1;
    const nextLoop = { ...state.loop, tries, round, sinceBest: 0, bestScore: undefined };
    return next('repair', {
      ...state, ...(isImported(job.best.attempted) && { current: job.best.candidate.asset }), reviewed: leading, best: leading.best, loop: nextLoop, label: progressLabel(problems, round),
      input: { ...job.input, requirements, escalate: stay > 0, repair: { candidate: job.best.attempted, issues: repairIssues(problems, nextLoop), checks: job.checks ?? [] } },
    });
  }

  const compiled = await compile(job.reply.design, null, { tolerant: true, lastPass: wait + 1 >= maxPasses, ...(isImported(job.input.previous) && { previous: job.input.previous }) });
  if (compiled.status === 503) throw asError(compiled);
  if (compiled.status === 202) {
    const { done, total } = compiled.payload;
    await report(done ? `Building the details · ${done} of ${total}` : 'Building the details').catch(() => {});
    return keepWaiting();
  }
  const { failures = [], adjusted = [] } = compiled.payload;
  console.info(JSON.stringify({ event: 'printlab.background.cad', id, phase, round: loop.round, status: compiled.status, code: compiled.payload.code, failures: failures.map(failure => failure.code), adjusted: adjusted.length, reducedPreview: compiled.payload.reducedPreview }));
  if (compiled.status !== 200) {
    const problems = findProblems({ error: message(asError(compiled)), rejected: job.rejected });
    return continueWith(problems, {}, { attempted: job.reply.design, hasModel: false });
  }
  const built = await buildCadPreview(job.reply.design, job.checks ?? [], async () => compiled.payload);
  const problems = findProblems({ failures, rejected: job.rejected, dimensions: built.dimensionReport });
  const candidate = {
    reply: job.reply, attempted: built.attempted, pictured: compiled.payload.pictured === true, adjusted: adjusted.map(({ index }) => job.reply.design.operations[index].label),
    ...(compiled.payload.imported && { kept: compiled.payload.keptSurface }),
    ...(printCost(built.design, compiled.payload) && { cost: printCost(built.design, compiled.payload) }),
    candidate: { design: built.design, dimensionReport: built.dimensionReport, asset: built.asset, previewUnavailable: built.previewUnavailable, omittedLabels: built.omittedLabels },
  };
  if (problems.length) return continueWith(problems, {}, { candidate, attempted: built.attempted, hasModel: true });
  const best = { ...candidate, problems: [] };
  if (!compiled.payload.render) return conclude({ best });
  return next('review', { best, render: compiled.payload.render, views: compiled.payload.views ?? [], change: compiled.payload.change, dimensions: built.dimensions, partDimensions: built.parts?.length > 1 ? built.parts.map(part => part.dimensions) : undefined });
}
