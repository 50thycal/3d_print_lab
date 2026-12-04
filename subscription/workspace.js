import { readDesignInput } from '../src/design-input.js';
import { readDimensionChecks, readPlanComponents, readChatReply, readModelId, referencePhotos } from '../src/spec.js';
import { buildCadPreview } from '../src/cad-preview.js';
import { compactChat, readVersionDesign, saveVersion } from './version-store.js';
import { userMessage } from '../src/chat-message.js';
import { chatFolder } from '../src/folders.js';
import { readModelColor } from '../src/model-color.js';
import { updateRecord } from './private-store.js';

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
  };
}

export async function saveChat(store, chat) {
  const compact = await compactChat(store, chat);
  return updateRecord(store, chatPath(chat.id), current =>
    current?.pending || current?.updated > chat.updated ? current : { ...compact, ...(current?.lastJob && { lastJob: current.lastJob }), ...(current?.buildError && { buildError: current.buildError }) });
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
  const input = readDesignInput({ ...body.input, previous, stage: 'build', advanced: true, repair: null, plan: null });
  const planner = body.planning ? readDesignInput({
    ...input, model: body.planning.model, effort: body.planning.effort, stage: 'plan',
  }) : null;
  const planning = planner && { model: planner.model, effort: planner.effort };
  const path = jobPath(id);
  const existing = await store.read(path);
  if (existing && existing.data.chatId !== chat.id) throw new Error('This build belongs to a different chat.');
  if (!existing) {
    const { images, ...buildInput } = input;
    if (images.length) {
      if (!await store.write(photoPath(id), { images })) {
        const photo = await store.read(photoPath(id), { immutable: true });
        if (!photo || JSON.stringify(referencePhotos(photo.data)) !== JSON.stringify(images)) {
          throw new Error('This build ID already has different photos.');
        }
      }
    }
    if (!await store.write(path, { chatId: chat.id, input: buildInput, hasPhoto: images.length > 0, photoCount: images.length, planning, phase: planning ? 'plan' : 'build' })) {
      const raced = await store.read(path);
      if (raced?.data.chatId !== chat.id) throw new Error('This build belongs to a different chat.');
    }
  }
  const stored = await updateRecord(store, chatPath(chat.id), current => {
    if (current?.pending?.id === id || current?.lastJob === id) return current;
    if (current?.pending) throw new Error('This chat already has a build in progress.');
    if (current?.updated > chat.updated) throw new Error('This chat changed on another device. Reopen it and try again.');
    const messages = [...chat.messages, userMessage(input, id)];
    return { ...chat, messages, pending: { id, phase: planning ? 'plan' : 'build', planned: Boolean(planning), ...(input.images.length && { photoReceipt: 'waiting', photoCount: input.images.length }), started: Date.now() } };
  });
  if (stored.lastJob !== id) await enqueue(id, existing?.data.phase ?? (planning ? 'plan' : 'build'), attemptOf(stored.pending));
  return stored;
}

export async function resumeBuild(store, enqueue, chatId, id) {
  if (!isId(chatId) || !isId(id)) throw new Error('Invalid build ID.');
  const chat = (await store.read(chatPath(chatId)))?.data;
  const job = (await store.read(jobPath(id)))?.data;
  if (chat?.pending?.id === id && job?.chatId === chatId && Object.hasOwn(stageNames, job.phase)) {
    await enqueue(id, job.phase, attemptOf(chat.pending));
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
  const saved = await updateRecord(store, chatPath(chatId), chat => chat?.pending?.id === id
    ? clearPending(chat, stopped, Date.now()) : chat);
  if (saved?.lastJob === id && saved.buildError === stopped) await store.remove?.(photoPath(id)).catch(() => {});
  return saved;
}

export async function recoverBuild(store, enqueue, chat, now = Date.now()) {
  if (!expired(chat, now)) return chat;
  const id = chat.pending.id;
  const job = (await store.read(jobPath(id)).catch(error => {
    console.warn(JSON.stringify({ event: 'printlab.background.unreadable_checkpoint', id, code: error?.code, kind: error?.name }));
    return null;
  }))?.data;
  const canResume = job?.chatId === chat.id && Object.hasOwn(stageNames, job.phase);
  const updated = await updateRecord(store, chatPath(chat.id), current => {
    if (!sameTask(current, id, attemptOf(chat.pending)) || !expired(current, now)) return current;
    if (!canResume || attemptOf(current.pending)) {
      return clearPending(current, 'The background build stalled. Your draft is ready to retry.', now);
    }
    return { ...current, pending: { id, phase: job.phase, planned: current.pending.planned, photoReceipt: job.photoReceipt ?? current.pending.photoReceipt, photoCount: job.photoCount, attempt: 1, started: now, label: 'Restarting the stalled build' } };
  });
  if (updated?.pending?.id === id && attemptOf(updated.pending) === 1 && updated.pending.started === now) {
    try {
      await enqueue(id, updated.pending.phase, 1);
    } catch (error) {
      await updateRecord(store, chatPath(chat.id), current =>
        sameTask(current, id, 1) && current.pending.label === updated.pending.label
          ? { ...current, pending: { ...chat.pending, started: now - stageWindow } } : current);
      throw error;
    }
  }
  return updated;
}

const stageNames = { plan: 'Planning', build: 'Designing', compile: 'Checking the 3D solid', repair: 'Repairing the design', recompile: 'Checking the revision' };
const recoveryCodes = ['model_timeout', 'invalid_design_output'];
const message = error => String(error?.message || 'The request did not complete.').slice(0, 300);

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
  return [turn, response];
}

function asError(result) {
  return Object.assign(new Error(result.payload?.error || 'The build did not complete.'), { code: result.payload?.code, status: result.status });
}

export async function processBuild({ id, phase, attempt = 0 } = {}, { store, enqueue, call, compile, deliveries = 1 }) {
  if (!isId(id) || !Object.hasOwn(stageNames, phase)) return;
  const path = jobPath(id);
  const record = await store.read(path);
  if (!record) return;
  const job = record.data;
  const chatKey = chatPath(job.chatId);
  if (!sameTask((await store.read(chatKey))?.data, id, attempt)) return;
  if (job.phase !== phase) {
    if (Object.hasOwn(stageNames, job.phase)) await enqueue(id, job.phase, attempt);
    return;
  }

  let photoReceipt = job.photoReceipt ?? (job.hasPhoto ? 'waiting' : undefined);
  const report = async (label, model, stage = phase, progressOnly = false, components = job.components) => updateRecord(store, chatKey, chat => {
    if (!sameTask(chat, id, attempt) || progressOnly && chat.pending.phase !== phase) return chat;
    const pending = chat.pending;
    const sameStage = stage === pending.phase;
    const modelId = model ?? (sameStage ? pending.model : undefined);
    if (sameStage && pending.started && pending.label === label && pending.model === modelId && pending.photoReceipt === photoReceipt && JSON.stringify(pending.components) === JSON.stringify(components)) return chat;
    return { ...chat, pending: { ...pending, phase: stage, label, model: modelId, photoReceipt, components: components ?? pending.components, started: sameStage ? pending.started ?? Date.now() : Date.now() } };
  });
  await report(stageNames[phase]);
  let activity = Promise.resolve();
  let model;
  let currentLabel = stageNames[phase];
  const progress = (event, name) => {
    if (event === 'model') model = readModelId(name);
    const label = { reasoning: 'Reasoning through the design', replying: 'Preparing the CAD response' }[event];
    if (event === 'photoReceived' && job.hasPhoto) photoReceipt = phase === 'plan' ? 'planning' : 'building';
    else if (event !== 'model' && !label) return;
    if (label) currentLabel = label;
    activity = activity.then(() => report(currentLabel, model, phase, true)).catch(() => {});
  };

  const log = (status, detail = {}) => console.info(JSON.stringify({
    event: 'printlab.background.finished', id, phase, status, model: readModelId(model ?? job.model), ...detail,
  }));
  const next = async (nextPhase, fields) => {
    if (!sameTask((await store.read(chatKey))?.data, id, attempt)) return;
    const updated = { ...job, ...fields, photoReceipt, phase: nextPhase };
    if (phase === 'plan') delete updated.planning;
    // Persist the stage result before publishing the next step. Redelivery can republish it.
    if (!await store.write(path, updated, record.etag)) {
      throw Object.assign(new Error('The build checkpoint could not be saved.'), { code: 'checkpoint_conflict' });
    }
    await report(stageNames[nextPhase], undefined, nextPhase, false, updated.components).catch(error => {
      console.warn(JSON.stringify({ event: 'printlab.background.progress_failed', id, phase: nextPhase, kind: error?.name }));
    });
    await enqueue(id, nextPhase, attempt);
    log('advanced', { nextPhase });
  };
  const finish = async ({ reply, candidate, issues }) => {
    const initial = (await store.read(chatKey))?.data;
    if (!sameTask(initial, id, attempt)) return;
    const compact = await compactChat(store, initial);
    const versionRecord = candidate && await saveVersion(store, {
      design: candidate.design, dimensionReport: candidate.dimensionReport, asset: candidate.asset,
    });
    await updateRecord(store, chatKey, chat => {
      if (!sameTask(chat, id, attempt)) return chat;
      const output = { ...chat, versions: [...compact.versions], updated: Math.max(Date.now(), chat.updated + 1), lastJob: id, draft: issues?.length ? chat.draft || job.input.description : '' };
      delete output.pending;
      const [turn, response] = buildMessages({ ...job.input, photoCount: job.photoCount ?? (job.hasPhoto || job.input.image ? 1 : 0) }, { reply, issues, model: readModelId(model ?? job.model), planningModel: job.planningModel, photoReceipt });
      if (candidate) {
        const selected = output.versions[output.selected];
        if (selected?.ref === versionRecord.ref) {
          output.versions[output.selected] = { ...selected, ...versionRecord };
        } else {
          output.versions.push({ ...versionRecord, parent: output.selected });
          output.selected = output.versions.length - 1;
        }
        response.version = output.selected;
        if (candidate.previewUnavailable) response.text += '\n\nThe saved model exceeds the browser preview budget.';
        if (phase === 'recompile') response.text += '\n\nPrintLab corrected the geometry after the first check.';
        if (candidate.omittedLabels?.length) response.text += '\n\nOptional details omitted: ' + candidate.omittedLabels.join(', ') + '.';
      }
      output.messages = chat.messages.some(message => message?.buildId === id)
        ? [...chat.messages, response] : [...chat.messages, turn, response];
      return output;
    });
    // Photos and rejected CAD stay in the job only while it is active.
    await store.write(path, { chatId: job.chatId, phase: 'finished' }, record.etag);
    if (job.hasPhoto) await store.remove?.(photoPath(id)).catch(() => {});
    log(issues?.length ? 'failed' : 'completed');
  };
  const fail = issues => finish({
    reply: { reply: job.input.previous
      ? 'I couldn’t finish this revision. Your previous model is still available.'
      : 'I couldn’t finish this build. Your request is saved and ready to retry.', choices: ['Try a focused detail pass', 'Review the requested changes'] },
    issues,
  });

  if (deliveries > 8) return fail(['The background worker could not finish after retrying. Try building again.']);

  const withPhoto = async input => {
    if (!job.hasPhoto) return input;
    const { data } = await store.read(photoPath(id), { immutable: true }) ?? {};
    const images = data ? referencePhotos(data) : [];
    if (!images.length || (job.photoCount && images.length !== job.photoCount)) {
      photoReceipt = 'unavailable';
      throw Object.assign(new Error('A reference photo is unavailable. Attach the photos again and retry.'), { code: 'photo_unavailable' });
    }
    return { ...input, images };
  };
  if (phase === 'plan') {
    let planning;
    try { planning = await withPhoto({ ...job.input, ...job.planning, stage: 'plan' }); }
    catch (error) { if (error.code === 'photo_unavailable') return fail([message(error)]); throw error; }
    const planned = await call('generate', planning, progress);
    if (planned.status === 409 || planned.status === 503) throw asError(planned);
    if (planned.status !== 200 && planned.payload?.code !== 'model_timeout') return fail([message(asError(planned))]);
    const plan = planned.payload.plan;
    return next('build', { components: readPlanComponents(planned.payload.components), planningModel: readModelId(planned.payload.model ?? model), checks: readDimensionChecks(planned.payload.checks), input: { ...job.input, ...(plan && { plan }) } });
  }

  if (phase === 'build' || phase === 'repair') {
    try {
      const input = job.input.repair?.candidate?.engine === 'cadquery'
        ? { ...job.input, previous: null }
        : job.input;
      const result = await call('generate', await withPhoto(input), progress);
      console.info(JSON.stringify({
        event: 'printlab.background.generated', id, phase, status: result.status, code: result.payload?.code,
        model: readModelId(result.payload?.model ?? model),
      }));
      if (result.status !== 200) throw asError(result);
      model = readModelId(result.payload.model) ?? model;
      let reply;
      try { reply = readChatReply(result.payload); }
      catch (error) { throw Object.assign(error, { code: 'invalid_design_output' }); }
      if (!reply.design) {
        if (phase === 'repair') return fail([...job.input.repair.issues, reply.reply]);
        return finish({ reply });
      }
      if (job.input.prototype) reply.design = { ...reply.design, concept: true, needsReview: true };
      if (reply.design.engine !== 'cadquery') throw Object.assign(new Error('The builder returned a design without CAD operations.'), { code: 'invalid_design_output' });
      return next(phase === 'repair' ? 'recompile' : 'compile', { reply, model, checks: job.checks?.length ? job.checks : readDimensionChecks(result.payload.checks) });
    } catch (error) {
      if (error.status === 409 || error.status === 503 || !error.status && !error.code) throw error;
      const issues = [message(error)];
      if (phase === 'build' && recoveryCodes.includes(error.code)) {
        const retry = error.code === 'model_timeout' && job.input.previous
          ? { effort: null, conversation: (job.input.conversation ?? []).slice(-4) } : {};
        return next('repair', { input: { ...job.input, ...retry, repair: { candidate: null, issues, checks: job.checks ?? [] } }, model });
      }
      return fail(issues);
    }
  }

  const compiled = await compile(job.reply.design, null);
  if (compiled.status === 503) throw asError(compiled);
  console.info(JSON.stringify({ event: 'printlab.background.cad', id, phase, status: compiled.status, code: compiled.payload.code, reducedPreview: compiled.payload.reducedPreview }));
  let issues;
  if (compiled.status === 200) {
    const candidate = await buildCadPreview(job.reply.design, job.checks, async () => compiled.payload);
    issues = (candidate.dimensionReport ?? []).filter(row => row.issue).map(row => `${row.label}: expected ${row.target}, measured ${row.actual}. ${row.issue}`.slice(0, 300));
    if (!issues.length) return finish({ reply: job.reply, candidate });
  } else issues = [message(asError(compiled))];
  if (phase === 'recompile') return fail(issues);
  return next('repair', { input: { ...job.input, repair: { candidate: job.reply.design, issues: issues.slice(0, 12), checks: job.checks } } });
}
