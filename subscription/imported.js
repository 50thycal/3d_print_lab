import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { readGuide, uploadOf } from '../src/import-spec.js';
import { shapeOnly } from '../src/parts.js';
import { printer } from '../src/bambu-file.js';
import { describePrinting, readPrinting } from './print-settings.js';

const scripts = ['build-cad.py', 'edit_model.py', 'model_file.py', 'render_views.py'];
// Only used when a file arrives, so a change to it does not make every model again.
const arrival = 'print_copy.py';
const font = 'fonts/DejaVuSans-Bold-Latin.ttf';
const source = name => readFile(join(process.cwd(), 'subscription', name));
const assetPath = (asset, extension) => `printlab/assets/${asset}.${extension}`;
export const uploadPath = (id, extension) => `printlab/uploads/${id}.${extension}`;

// The triangle library is one extra package next to CadQuery.
const install = `set -eu
umask 077
if [ ! -f "$1/triangles-ready" ]; then
  uv pip install --only-binary :all: --target "$1/packages" 'manifold3d==4.0.0'
  PYTHONPATH="$1/packages" python -c 'import manifold3d, numpy'
  touch "$1/triangles-ready"
fi
`;

export const missingUpload = file => ({ status: 422, payload: {
  code: 'missing_upload', error: `The original file${file ? ` “${file}”` : ''} isn’t in this workspace. Upload it again to open this model.`,
} });

async function bytesOf(store, path) {
  const found = await store.asset(path).catch(() => null);
  return found?.stream ? Buffer.from(await new Response(found.stream).arrayBuffer()) : null;
}

async function prepare(sandbox, root, folder) {
  const made = await sandbox.runCommand('mkdir', ['-p', folder]);
  if (made.exitCode !== 0) throw new Error('Could not prepare the CAD worker.');
  await sandbox.writeFiles(await Promise.all([...scripts, arrival].map(async name => ({ path: posix.join(folder, name), content: await source(name) }))));
  const ready = await sandbox.runCommand('flock', [posix.join(root, 'setup.lock'), 'bash', '-c', install, 'printlab', root]);
  if (ready.exitCode !== 0) throw new Error('Could not install the CAD worker.');
}

/** Put the repaired copy of an uploaded file where the CAD worker can read it. It stays there for the next build. */
async function placeUpload(sandbox, root, store, id) {
  const folder = posix.join(root, 'uploads', id);
  const base = posix.join(folder, 'base.npz');
  const there = await sandbox.runCommand('test', ['-f', posix.join(folder, 'ready')]);
  if (there.exitCode === 0) {
    await sandbox.runCommand('touch', [posix.join(folder, 'ready')]);
    return base;
  }
  const triangles = await bytesOf(store, uploadPath(id, 'npz'));
  if (!triangles) return null;
  const exact = await bytesOf(store, uploadPath(id, 'step'));
  await sandbox.runCommand('mkdir', ['-p', folder]);
  await sandbox.writeFiles([{ path: base, content: triangles }, ...(exact ? [{ path: posix.join(folder, 'base.step'), content: exact }] : [])]);
  await sandbox.runCommand('touch', [posix.join(folder, 'ready')]);
  return base;
}

export async function importedAsset(design) {
  const hash = createHash('sha256');
  for (const name of [...scripts, font]) hash.update(await source(name));
  return hash.update(JSON.stringify(shapeOnly(design))).digest('hex');
}

/** Build a design that starts from an uploaded file. Same answers as compileCad. */
export async function compileImported(design, selected, { openCad, task, store, tolerant = false, previous } = {}) {
  const [upload] = design.operations;
  const asset = await importedAsset(design);
  const { sandbox, root } = await openCad();
  const folder = posix.join(root, task);
  try {
    await prepare(sandbox, root, folder);
    const base = await placeUpload(sandbox, root, store, upload.source);
    if (!base) return missingUpload(upload.file);
    const at = name => posix.join(folder, name);
    await sandbox.writeFiles([
      { path: at('design.json'), content: Buffer.from(JSON.stringify(design)) }, { path: at('lettering.ttf'), content: await source(font) },
      ...(previous ? [{ path: at('previous.json'), content: Buffer.from(JSON.stringify(previous)) }] : []),
    ]);
    const run = await sandbox.runCommand({
      cmd: 'timeout', args: ['215', 'python', at('edit_model.py'), 'build', at('design.json'), folder, selected == null ? '' : String(selected), tolerant ? 'tolerant' : '', previous ? at('previous.json') : ''],
      env: { PYTHONPATH: posix.join(root, 'packages'), PRINTLAB_SOURCE: base, PRINTLAB_CAD_FONT: at('lettering.ttf') },
    });
    if (run.exitCode === 124) return { status: 422, payload: { error: 'This change takes too long on a model this detailed. Use fewer, simpler shapes.', code: 'compile_timeout' } };
    if (run.exitCode === 137) return { status: 422, payload: { error: 'This model is too detailed for this change. Try a lighter version of the file.', code: 'invalid_geometry' } };
    if (run.exitCode !== 0) throw new Error('The CAD worker could not change this model.');
    const result = JSON.parse((await sandbox.readFileToBuffer({ path: at('result.json') })).toString('utf8'));
    if (result.status !== 200 || selected != null) return result;
    const files = [['result.stl', 'stl', 'model/stl'], ['guide.png', 'guide.png', 'image/png'], ['facts.json', 'facts.json', 'application/json'],
      ...(result.payload.exact ? [['result.step', 'step', 'model/step']] : []),
      ...(result.payload.parts ? [['result.mesh', 'mesh', 'application/octet-stream']] : [])];
    for (const [name, extension, type] of files) {
      const bytes = await sandbox.readFileToBuffer({ path: at(name) });
      if (!bytes) throw new Error('CAD export could not be read.');
      await store.writeAsset(assetPath(asset, extension), bytes, type);
    }
    result.payload.asset = asset;
    await store.writeAsset(assetPath(asset, 'preview.json'), Buffer.from(JSON.stringify(result.payload)), 'application/json');
    if (tolerant) {
      const picture = await sandbox.readFileToBuffer({ path: at('result.png') }).catch(() => null);
      if (picture) {
        result.payload.render = 'data:image/png;base64,' + picture.toString('base64');
        await store.writeAsset(assetPath(asset, 'png'), picture, 'image/png').then(() => { result.payload.pictured = true; }).catch(() => {});
      }
    }
    return result;
  } finally {
    await sandbox.runCommand('rm', ['-rf', folder]).catch(() => {});
  }
}

/** What the AI is shown of a model it did not design: measurements and a ruled picture. */
export async function loadGuide(store, asset) {
  if (!asset || !store?.asset) return null;
  const [picture, facts] = await Promise.all(['guide.png', 'facts.json'].map(extension => bytesOf(store, assetPath(asset, extension))));
  if (!picture || !facts) return null;
  return readGuide({ picture: 'data:image/png;base64,' + picture.toString('base64'), facts: JSON.parse(facts.toString('utf8')).landmarks });
}

/** What the browser is told about an upload. The print settings stay here. */
const facts = ({ print, ...data }) => ({ ...data, ...(print && { printing: describePrinting(print) }) });

/** The print settings and shapes an upload came with, or null. */
export async function uploadedProject(store, id) {
  const { print, colors } = (await store.read(uploadPath(id, 'json')).catch(() => null))?.data ?? {};
  return print ? { print, colors, shapes: () => bytesOf(store, uploadPath(id, 'shapes')) } : null;
}

/** How a model that starts from an upload is printed: 'same' as the file, with its 'settings', or as PrintLab sees fit. */
export async function printingOf(store, design) {
  const upload = uploadOf(design);
  const found = upload && await uploadedProject(store, upload.source);
  if (!found) return null;
  return upload.unchanged && found.print.items ? 'same' : 'settings';
}

/** Read and repair an uploaded file once. Later calls for the same file answer from the saved result. */
export async function inspectUpload({ id, name, parts }, { openCad, task, store }) {
  const saved = await store.read(uploadPath(id, 'json')).catch(() => null);
  // A project that was uploaded before its print settings were kept is read once more when it is sent again.
  const complete = saved?.data && (saved.data.format !== '3mf' || 'print' in saved.data);
  if (complete) return { status: 200, payload: facts(saved.data) };
  if (!parts) return { status: 404, payload: { code: 'missing_upload', error: 'Upload the file first.' } };
  const { sandbox, root } = await openCad();
  const folder = posix.join(root, task);
  try {
    await prepare(sandbox, root, folder);
    const pieces = [];
    for (let part = 0; part < parts; part++) {
      const bytes = await bytesOf(store, uploadPath(id, 'part-' + part));
      if (!bytes) return { status: 409, payload: { code: 'incomplete_upload', error: 'Part of the file did not arrive. Try again.' } };
      const path = posix.join(folder, 'part-' + String(part).padStart(4, '0'));
      await sandbox.writeFiles([{ path, content: bytes }]);
      pieces.push(path);
    }
    const upload = posix.join(folder, 'upload.bin');
    const whole = await sandbox.runCommand('bash', ['-c', 'cat "${@:2}" > "$1" && rm "${@:2}" && sha256sum "$1"', 'printlab', upload, ...pieces]);
    if (whole.exitCode !== 0 || !(await whole.stdout()).startsWith(id)) return { status: 409, payload: { code: 'incomplete_upload', error: 'The file did not arrive in one piece. Try again.' } };
    const run = await sandbox.runCommand({
      cmd: 'timeout', args: ['200', 'python', posix.join(folder, 'edit_model.py'), 'inspect', upload, name, folder], env: { PYTHONPATH: posix.join(root, 'packages') },
    });
    if ([124, 137].includes(run.exitCode)) return { status: 422, payload: { code: 'unreadable_model', error: 'This model is too detailed to open. Look for a lighter version of it.' } };
    if (run.exitCode !== 0) throw new Error('The CAD worker could not read this file.');
    const result = JSON.parse((await sandbox.readFileToBuffer({ path: posix.join(folder, 'result.json') })).toString('utf8'));
    if (result.status === 200) {
      await store.writeAsset(uploadPath(id, 'npz'), await sandbox.readFileToBuffer({ path: posix.join(folder, 'base.npz') }), 'application/octet-stream');
      if (result.payload.exact) await store.writeAsset(uploadPath(id, 'step'), await sandbox.readFileToBuffer({ path: posix.join(folder, 'base.step') }), 'model/step');
      if (result.payload.format === '3mf') {
        result.payload.print = null;
        // Without this the model still opens. It is then printed with PrintLab's own settings.
        const copied = await sandbox.runCommand({ cmd: 'timeout', args: ['80', 'python', posix.join(folder, arrival), upload, folder], env: { PYTHONPATH: posix.join(root, 'packages') } });
        const raw = copied.exitCode === 0 && await sandbox.readFileToBuffer({ path: posix.join(folder, 'print.json') }).catch(() => null);
        const print = raw && readPrinting(JSON.parse(raw.toString('utf8')), printer);
        if (print?.items) await store.writeAsset(uploadPath(id, 'shapes'), await sandbox.readFileToBuffer({ path: posix.join(folder, 'shapes.zip') }), 'application/zip');
        if (print) result.payload.print = print;
      }
      await store.write(uploadPath(id, 'json'), result.payload, saved?.etag);
    }
    // The original is only needed to make the repaired copy.
    if (result.status === 200 || result.payload.code === 'unreadable_model') {
      for (let part = 0; part < parts; part++) await store.remove?.(uploadPath(id, 'part-' + part)).catch(() => {});
    }
    return result.status === 200 ? { ...result, payload: facts(result.payload) } : result;
  } finally {
    await sandbox.runCommand('rm', ['-rf', folder]).catch(() => {});
  }
}
