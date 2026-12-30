import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { Sandbox } from '@vercel/sandbox';
import { sandboxSuffix, workspaceStore } from './workspace-store.js';
import { shapeOnly } from '../src/parts.js';
import { isImported } from '../src/import-spec.js';
import { accountStore, accountSuffix } from './people.js';
import { codeRunner, makeCodeShapes, usesCode } from './design-code.js';
import { compileImported, importedAsset, printingOf } from './imported.js';

const install = `set -eu
umask 077
if [ ! -f "$1/ready" ]; then
  sudo -n dnf -q install -y libglvnd-glx libX11
  uv pip install --only-binary :all: --target "$1/packages" 'cadquery==2.7.0'
  PYTHONPATH="$1/packages" python -c 'import cadquery'
  touch "$1/ready"
fi
`;

/** The same design and compiler always give the same solid, so a finished build is never repeated. */
export async function finishedBuild(store, asset) {
  try {
    const found = await store?.asset(`printlab/assets/${asset}.preview.json`);
    if (!found?.stream) return null;
    const payload = await new Response(found.stream).json();
    // A build that dropped or moved something reports that itself. Repeat it instead of hiding it.
    if (payload.failures?.length || payload.adjusted?.length || !(payload.stl || payload.packed || payload.previewUnavailable)) return null;
    return { status: 200, payload: { ...payload, asset } };
  } catch {
    return null;
  }
}

/** The CAD worker of one account, with CadQuery ready in it. It keeps uploaded files between builds, so it is never shared. */
export async function openCad(account) {
  const sandbox = await Sandbox.getOrCreate({
    name: 'printlab-cadquery' + sandboxSuffix + accountSuffix(account), persistent: true, runtime: 'python3.13',
    resources: { vcpus: 2 }, timeout: 10 * 60_000, keepLastSnapshots: { count: 1 },
  });
  if (sandbox.expiresAt && sandbox.expiresAt.getTime() - Date.now() < 260_000) {
    await sandbox.extendTimeout(280_000).catch(() => {});
  }
  const root = posix.join(sandbox.cwd, '.printlab-cadquery');
  const setup = await sandbox.runCommand('mkdir', ['-p', root]);
  if (setup.exitCode !== 0) throw new Error('Could not prepare the CAD worker.');
  const ready = await sandbox.runCommand('flock', [posix.join(root, 'setup.lock'), 'bash', '-c', install, 'printlab', root]);
  if (ready.exitCode !== 0) throw new Error('Could not install the CAD worker.');
  return { sandbox, root };
}

// tolerant: build everything that can be built, report all failures and draw pictures of the result.
// A model that needs longer than one pass answers 202. Ask again to go on, or with lastPass to take what there is.
export async function compileCad(design, selected, { account, tolerant = false, lastPass = false, previous, view } = {}) {
  const store = accountStore(workspaceStore, account);
  if (isImported(design)) {
    if (!store) return { status: 503, payload: { error: 'Uploaded models need the PrintLab workspace, which is unavailable here.' } };
    const saved = selected == null && !tolerant && await finishedBuild(store, await importedAsset(design));
    const result = saved || await compileImported(design, selected, { openCad: () => openCad(account), task: randomUUID(), store, tolerant, previous });
    if (result.status !== 200 || selected != null) return result;
    return { ...result, payload: { ...result.payload, printing: await printingOf(store, design) } };
  }
  const hasText = design.operations.some(operation => operation.kind === 'text' || operation.members?.some(member => member.kind === 'text'));
  const [compiler, renderer, font] = await Promise.all([
    readFile(join(process.cwd(), 'subscription/build-cad.py')),
    readFile(join(process.cwd(), 'subscription/render_views.py')),
    hasText ? readFile(join(process.cwd(), 'subscription/fonts/DejaVuSans-Bold-Latin.ttf')) : null,
  ]);
  // A sketch is drawn from one side only, so it is kept apart from the same shape as a finished model.
  if (view) tolerant = true;
  const mode = view ? 'sketch:' + view.map(Number).join() : tolerant ? 'tolerant' : '';
  const assetHash = createHash('sha256').update(compiler).update(JSON.stringify(view ? { view, design } : shapeOnly(design)));
  if (font) assetHash.update(font);
  if (usesCode(design)) assetHash.update(await codeRunner());
  const asset = assetHash.digest('hex');
  if (selected == null && !tolerant) {
    const saved = await finishedBuild(store, asset);
    if (saved) return saved;
  }
  const code = usesCode(design) ? await makeCodeShapes(design, { store }) : { design, files: [] };
  // Preparing that machine for the first time takes a while. The shapes are kept, so the next pass goes on from here.
  if (code.prepared && selected == null && !lastPass) return { status: 202, payload: { code: 'unfinished' } };
  const { sandbox, root } = await openCad(account);
  const task = posix.join(root, randomUUID());
  const setup = await sandbox.runCommand('mkdir', ['-p', task]);
  if (setup.exitCode !== 0) throw new Error('Could not prepare the CAD worker.');
  const script = posix.join(task, 'build-cad.py');
  const input = posix.join(task, 'design.json');
  const output = posix.join(task, 'result.json');
  const fontPath = posix.join(task, 'DejaVuSans-Bold-Latin.ttf');
  try {
    await sandbox.writeFiles([
      { path: script, content: compiler },
      { path: posix.join(task, 'render_views.py'), content: renderer },
      { path: input, content: Buffer.from(JSON.stringify(code.design)) },
      ...code.files.map(({ name, content }) => ({ path: posix.join(task, name), content })),
      ...(font ? [{ path: fontPath, content: font }] : []),
    ]);
    const whole = selected == null;
    const progress = posix.join(root, 'progress', asset + (tolerant ? '-tolerant' : ''));
    if (whole) await sandbox.runCommand('bash', ['-c', 'mkdir -p "$1" && find "$1" -type f -mtime +0 -delete', 'printlab', posix.dirname(progress)]);
    const compile = () => sandbox.runCommand({
      cmd: 'flock', args: ['-w', '30', whole ? progress + '.lock' : input, 'timeout', whole ? '215' : '145', 'python', script, input, output, selected === null || selected === undefined ? '' : String(selected), ...(mode ? [mode] : [])],
      env: { PYTHONPATH: posix.join(root, 'packages'), PRINTLAB_SHAPES: task, ...(font && { PRINTLAB_CAD_FONT: fontPath }), ...(whole && { PRINTLAB_PROGRESS: progress }), ...(lastPass && { PRINTLAB_LAST_PASS: '1' }) },
    });
    let run = await compile();
    // A shape that brings the program down leaves its number behind. The next run draws the rest without it.
    if (whole && tolerant && ![0, 124].includes(run.exitCode)) {
      console.warn(JSON.stringify({ event: 'printlab.cad.crashed', exit: run.exitCode, why: String(await run.stderr?.().catch(() => '') ?? '').trim().split('\n').at(-1).slice(0, 200) }));
      run = await compile();
    }
    if (run.exitCode === 124) {
      // The next pass knows what this one was stopped on and leaves it out.
      if (whole && !lastPass) return { status: 202, payload: { code: 'unfinished' } };
      return { status: 422, payload: { error: whole ? 'The model takes too long to build. Use fewer, simpler shapes for its most detailed parts.' : 'This feature takes too long to highlight.', code: 'compile_timeout' } };
    }
    if (run.exitCode !== 0) throw new Error('The CAD worker could not build this design.');
    const result = await sandbox.readFileToBuffer({ path: output });
    const parsed = JSON.parse(result.toString('utf8'));
    if (parsed.status !== 200 || !whole) return parsed;
    // The parts file keeps parts and colors apart. The Bambu Studio file is made from it.
    for (const [extension, type] of [['step', 'model/step'], ['stl', 'model/stl'], ...(design.parts ? [['mesh', 'application/octet-stream']] : [])]) {
      const bytes = await sandbox.readFileToBuffer({ path: posix.join(task, 'result.' + extension) });
      if (!bytes) throw new Error('CAD export could not be read.');
      if (store) await store.writeAsset(`printlab/assets/${asset}.${extension}`, bytes, type);
      else if (extension === 'step' && bytes.length < 1_000_000) parsed.payload.step = bytes.toString('base64');
    }
    if (store) {
      parsed.payload.asset = asset;
      await store.writeAsset(`printlab/assets/${asset}.preview.json`,
        Buffer.from(JSON.stringify(parsed.payload)), 'application/json');
    }
    if (tolerant) {
      const picture = await sandbox.readFileToBuffer({ path: posix.join(task, 'result.png') }).catch(() => null);
      if (picture) {
        parsed.payload.render = 'data:image/png;base64,' + picture.toString('base64');
        // Keep the picture next to the model, so the user can see what was compared with the request.
        if (parsed.payload.asset) await store.writeAsset(`printlab/assets/${parsed.payload.asset}.png`, picture, 'image/png').then(() => { parsed.payload.pictured = true; }).catch(() => {});
      }
    }
    return parsed;
  } finally {
    await sandbox.runCommand('rm', ['-rf', task]).catch(() => {});
  }
}
