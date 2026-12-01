// Compiles a user program against CODAL: the prebuilt archives, or CODAL compiled here for the
// settings in the caller's codal.json. Completions run the same recipe up to a position.
//
// The recipes come from `codal/manifest.json`, generated from the native build's own command list,
// so this runs the flags the native toolchain runs.

import { createSession, readCompletions, readDiagnostics, sysroot } from 'microbit-clang-wasm';

import { CONFIG_HEADER, configure } from './config.js';
import { OPTIMISATIONS, SOURCE, completion, plan, precompiled } from './recipe.js';
import { flatten, unpackTar } from './tar.js';

// C++ only: the manifest carries one compile recipe, taken from a C++ translation unit, so a .c file
// would be compiled as C++ and fail on valid C. A C recipe means capturing one in the generator.
const UNSUPPORTED_SOURCE = /\.(c|s|S|asm)$/;

// At the root of the caller's files, as the native harness reads it from its own root.
const CODAL_JSON = 'codal.json';

// Where the payload holds CODAL's library sources.
const CODAL_LIBRARIES = 'codal/libraries/';

// Configurations CODAL was compiled for, kept besides the prebuilt one: about 8 MB of archives each.
const KEEP = 4;

// A C++ source or a header, parsed on its own as C++.
const COMPLETABLE = /\.(cc|cpp|cxx|h|hh|hpp|hxx)$/;

// The macros a program passes to CODAL's API, chiefly to messageBus.listen, and the error codes its
// functions return. The 14,000 others MicroBit.h brings in, nRF registers, CMSIS and CODAL's own
// settings, stay out of completion lists.
const USEFUL_MACRO = new RegExp(
  '^(?:(?:MICROBIT|DEVICE)_ID_|(?:MICROBIT|DEVICE)_(?:[A-Z0-9]+_)*(?:EVT|EVENT)_|MESSAGE_BUS_LISTENER_|MES_' +
    '|MICROBIT_(?:OK|INVALID_PARAMETER|NOT_SUPPORTED|CALIBRATION_IN_PROGRESS|CALIBRATION_REQUIRED|NO_RESOURCES|BUSY|CANCELLED|I2C_ERROR|SERIAL_IN_USE|NO_DATA)$)'
);

// Where the completion session lists CODAL's macros and precompiles MicroBit.h, outside the caller's files.
const MACROS_SOURCE = 'complete/macros.cpp';
const PCH_SOURCE = 'complete/microbit.h';
const PCH = 'complete/microbit.h.pch';

const INCLUDE_MICROBIT = /^#[ \t]*include[ \t]*["<]MicroBit\.h[">]/;
// A backslash or its trigraph ending a line, which joins the next line to a comment.
const CONTINUATION = /(?:\\|\?\?\/)[ \t]*(?:\r\n|\r|\n)/;

/**
 * @param {{ loadAsset: (name: string) => Promise<Uint8Array> | Uint8Array }} options
 */
export function createCodal({ loadAsset } = {}) {
  if (typeof loadAsset !== 'function') {
    throw new Error('createCodal needs a loadAsset(name) function to read this package\'s codal/ files');
  }

  // The promise, not its result: two callers arriving before the first finishes would otherwise
  // each build a session. Dropped again if it fails, so a failed asset read can be retried.
  let loaded = null;
  const load = () => (loaded ??= open(loadAsset).catch((error) => {
    loaded = null;
    throw error;
  }));

  // One session means one filesystem at fixed paths, so builds have to be serialised: a second one
  // starting mid-build would delete the first one's sources under it.
  let queue = Promise.resolve();

  const build = async (files, { onStep, signal, optimisation } = {}) => {
    signal?.throwIfAborted();
    if (optimisation !== undefined && !OPTIMISATIONS.includes(optimisation)) {
      throw new Error(`optimisation is one of ${OPTIMISATIONS.join(', ')}, not ${JSON.stringify(optimisation)}`);
    }
    const codal = await load();
    const { manifest, session } = codal;
    // Checked whether or not there are C++ sources: skipping a .c file that sits beside a .cpp one
    // would report a successful build of only half the program.
    const unsupported = Object.keys(files).filter((name) => UNSUPPORTED_SOURCE.test(name));
    if (unsupported.length) {
      throw new Error(`only C++ sources are supported for now, and these are not: ${unsupported.join(', ')}`);
    }
    const sources = Object.keys(files).filter((name) => SOURCE.test(name));
    if (sources.length === 0) throw new Error('no source file to compile; expected at least one .cpp');
    for (const name of Object.keys(files)) assertWorkspacePath(name);

    const { header, softdevice } = configure(codalJsonOf(files, codal), codal.targetJson, manifest.codal.target);
    const recipe = plan(manifest, Object.keys(files), { sysroot, softdevice, optimisation });
    signal?.throwIfAborted();
    for (const path of recipe.stale) await session.remove(path);
    for (const [name, content] of Object.entries(files)) {
      await session.writeFile(`${manifest.layout.project}/${name}`, content);
    }
    await session.writeFile(CONFIG_HEADER, header);

    const steps = [];
    const run = async (command, progress = null) => {
      // A whole build is one unbroken chain of microtasks, so an abort arriving as a message or a
      // timer is never delivered while it runs. This hands the event queue back between steps.
      if (signal) await new Promise((resolve) => setTimeout(resolve, 0));
      // Between steps only: a tool already running cannot be interrupted, so it finishes first.
      signal?.throwIfAborted();
      // A tool writing over an existing file in the toolchain's filesystem leaves the old one, exit 0.
      for (const path of command.outputs) await session.remove(path);
      const step = { ...(await invoke(session, command, manifest.layout.project)), codal: progress };
      steps.push(step);
      onStep?.(step);
      return step.exitCode === 0;
    };

    // CODAL first, so a log reads in order: the libraries, then the program built on them.
    let archives = codal.archivesFor(header);
    if (!archives) {
      codal.current = null;
      for (const [index, command] of recipe.codal.entries()) {
        if (!(await run(command, { done: index + 1, total: recipe.codal.length, file: command.file }))) return failure(steps);
      }
      archives = {};
      for (const { output } of manifest.library.archives) archives[output] = await session.readFile(output);
      codal.keep(header, archives);
    }
    // Null after any rebuild, finished or not, so the archives are rewritten: the session then holds
    // the kept copy rather than a second one.
    if (codal.current !== header) {
      for (const [path, bytes] of Object.entries(archives)) await session.writeFile(path, bytes);
      codal.current = header;
    }

    // Every source is compiled, so each file's errors are reported; only the link needs them all.
    let compiled = true;
    for (const command of recipe.compiles) compiled = (await run(command)) && compiled;
    if (!compiled) return failure(steps);

    let hex = null;
    for (const command of recipe.tail) {
      if (!(await run(command))) return failure(steps);
      if (command.captureStdout) hex = steps.at(-1).stdout;
    }

    const map = await session.readFile(recipe.map);
    return {
      ok: true,
      hex: new TextDecoder().decode(hex),
      // A copy, so a caller may transfer it to another thread.
      elf: await session.readFile(recipe.elf),
      map: map === null ? null : new TextDecoder().decode(map),
      ...report(steps),
    };
  };

  // Completions queue among themselves only: their session is not the builds'.
  let completing = Promise.resolve();

  const complete = async (files, { file, line, column, signal } = {}) => {
    // As for a build: a cancel sent while the request before this one ran arrives only now.
    if (signal) await new Promise((resolve) => setTimeout(resolve, 0));
    signal?.throwIfAborted();
    const codal = await load();
    const { manifest } = codal;
    for (const name of Object.keys(files)) assertWorkspacePath(name);
    if (!Object.hasOwn(files, file)) throw new Error(`${JSON.stringify(file)} is not among the files given`);
    if (!COMPLETABLE.test(file)) throw new Error(`only C++ sources and headers can be completed in, and ${file} is neither`);
    if (![line, column].every((at) => Number.isInteger(at) && at >= 1)) {
      throw new Error(`line and column count from 1, and ${line}:${column} is not a position`);
    }
    const { header, own } = configure(codalJsonOf(files, codal), codal.targetJson, manifest.codal.target);
    // Settings the caller wrote are their own macros, unlike the defaults used with no codal.json.
    const yours = files[CODAL_JSON] === undefined ? new Set() : own;

    const session = await codal.completionSession();
    const { project } = manifest.layout;
    await session.remove(project.split('/')[0]);
    for (const [name, content] of Object.entries(files)) await session.writeFile(`${project}/${name}`, content);
    await session.writeFile(CONFIG_HEADER, header);

    // Failures are kept too: the same settings would fail the same way on every keystroke.
    if (codal.learned?.header !== header) codal.learned = { header, names: await macroNames(session, manifest).catch((error) => error) };
    const { names } = codal.learned;
    if (names instanceof Error) throw names;
    // MicroBit.h precompiled the first time a request can use it: below its include.
    const include = openingInclude(files, file);
    const usable = include !== null && line > include;
    if (usable) codal.learned.precompiled ??= await precompile(session, manifest);
    const pch = usable && codal.learned.precompiled ? PCH : null;
    const { tool, args } = completion(manifest, Object.keys(files), { sysroot }, { line, column }, `${project}/${file}`, pch);
    const step = await invoke(session, { tool, args, captureStdout: true }, project);
    const completions = readCompletions(stripProject(new TextDecoder().decode(step.stdout), project))
      .filter((record) => record.kind !== 'candidate' || shown(record, names, yours));
    return { completions, stderr: step.stderr, precompiled: pch !== null };
  };

  return {
    async manifest() {
      return (await load()).manifest;
    },

    async sourcePrefixes() {
      return sourcePrefixes((await load()).manifest);
    },

    async source(path) {
      const bytes = path.startsWith(`/${CODAL_LIBRARIES}`) ? (await load()).payload[path.slice(1)] : undefined;
      if (!bytes) throw new Error(`CODAL has no source ${path}`);
      // A copy: the sessions share the payload's buffers, and a caller may transfer what it gets.
      return bytes.slice();
    },

    /**
     * @param {Record<string, string | Uint8Array>} files user sources and headers, workspace-relative
     * @param {{ onStep?: (step: object) => void, signal?: AbortSignal, optimisation?: string }} options
     */
    compile(files, options) {
      const result = queue.then(() => build(files, options));
      queue = result.then(() => {}, () => {}); // a failed build must not poison the queue
      return result;
    },

    /**
     * @param {Record<string, string | Uint8Array>} files the file to complete in, the headers it may
     *   include and codal.json, workspace-relative
     * @param {{ file: string, line: number, column: number, signal?: AbortSignal }} options
     */
    complete(files, options) {
      const result = completing.then(() => complete(files, options));
      completing = result.then(() => {}, () => {});
      return result;
    },
  };
}

// Clang names sources under its cwd, the session's root; tools/prefix-maps.mjs maps the native build to match.
function sourcePrefixes({ layout }) {
  return { project: `/${layout.project}/`, codal: `/${CODAL_LIBRARIES}` };
}

function codalJsonOf(files, codal) {
  const given = files[CODAL_JSON];
  return given === undefined ? codal.defaultJson : textOf(given);
}

const textOf = (content) => (typeof content === 'string' ? content : new TextDecoder().decode(content));

// Every macro CODAL defines under this configuration, by the user recipe's own flags, so its `-D`s
// and the configuration header are among them. A user's own `#define` is not.
async function macroNames(session, manifest) {
  await session.writeFile(MACROS_SOURCE, '#include "MicroBit.h"\n');
  const { tool, args } = completion(manifest, [], { sysroot }, null, MACROS_SOURCE);
  const { exitCode, stdout, stderr } = await invoke(session, { tool, args, captureStdout: true }, manifest.layout.project);
  if (exitCode !== 0) throw new Error(`CODAL's headers did not preprocess with these settings, so nothing can be completed:\n${stderr}`);
  return new Set(Array.from(new TextDecoder().decode(stdout).matchAll(/^#define ([A-Za-z_]\w*)/gm), (match) => match[1]));
}

// The line of the file's opening `#include "MicroBit.h"`, after nothing but blank lines and comments,
// or null where the precompiled header might not be exact: anything else first, a line continuation
// there, or a caller's own MicroBit.h, which the include could find instead.
function openingInclude(files, file) {
  if (Object.keys(files).some((name) => name.split('/').pop() === 'MicroBit.h')) return null;
  const text = textOf(files[file]);
  let at = 0;
  // Forward only, each comment taken once, as the preprocessor reads them.
  for (;;) {
    while (at < text.length && /\s/.test(text[at])) at++;
    if (text.startsWith('//', at)) {
      const end = text.indexOf('\n', at);
      at = end === -1 ? text.length : end;
    } else if (text.startsWith('/*', at)) {
      const end = text.indexOf('*/', at + 2);
      if (end === -1) return null;
      at = end + 2;
    } else break;
  }
  const before = text.slice(0, at);
  if (CONTINUATION.test(before) || !INCLUDE_MICROBIT.test(text.slice(at))) return null;
  return before.split(/\r\n|\r|\n/).length;
}

// False when MicroBit.h does not precompile with these settings, so each request parses it instead.
async function precompile(session, manifest) {
  await session.writeFile(PCH_SOURCE, '#include "MicroBit.h"\n');
  const { exitCode } = await invoke(session, precompiled(manifest, { sysroot }, PCH_SOURCE, PCH), manifest.layout.project);
  if (exitCode !== 0) return false;
  // Kept while these settings last, so at its own size: written, it sits in a buffer grown by doubling.
  await session.writeFile(PCH, await session.readFile(PCH));
  return true;
}

// Of CODAL's macros only the useful ones, the caller's own settings and anything typed, as a macro
// never is: a member of a header that leaves out MicroBit.h may share a macro's name. And not the
// deep-sleep plumbing every component inherits from CodalComponent, nine members a program never calls.
function shown({ name, chunks }, macros, yours) {
  const typed = chunks.some((chunk) => chunk.kind === 'informative');
  if (macros.has(name) && !typed && !yours.has(name)) return USEFUL_MACRO.test(name);
  return !(name.startsWith('deepSleep') && chunks.some((chunk) => chunk.kind === 'informative' && chunk.text.includes('CodalComponent')));
}

// A name says where the file goes under the project folder, so `..` could put it outside and `.` or
// an empty segment give one file two names. Rejecting here says which file is wrong.
function assertWorkspacePath(name) {
  const bad =
    name.startsWith('/') ? 'is absolute'
    : name.includes('\\') ? 'uses backslashes'
    : name.split('/').some((part) => part === '' || part === '.' || part === '..') ? 'has an empty or relative segment'
    : null;
  if (bad) throw new Error(`file name ${JSON.stringify(name)} ${bad}; give a path relative to the workspace`);
}

// One session for the life of the package: it holds the unpacked sysroot and the CODAL payload, so
// only the first build pays for putting a filesystem together. The session's archives are those of
// the configuration in `current`, the prebuilt one to start with.
async function open(loadAsset) {
  const manifest = JSON.parse(new TextDecoder().decode(await loadAsset('codal/manifest.json')));
  const session = createSession();
  const tree = unpackTar(await loadAsset('codal/payload.tar'));
  await session.writeTree(tree);
  // The session keeps these very buffers, and a tool replaces a file's buffer rather than writing into it.
  const payload = flatten(tree);
  const text = (path) => new TextDecoder().decode(payload[path]);

  const prebuilt = { header: text(CONFIG_HEADER), archives: {} };
  for (const { output } of manifest.library.archives) prebuilt.archives[output] = payload[output];
  const built = new Map();
  let second = null;

  return {
    manifest,
    session,
    payload,
    // Over the same payload buffers, so a second filesystem costs little more than its folders.
    completionSession() {
      return (second ??= (async () => {
        const completion = createSession();
        await completion.writeTree(tree);
        return completion;
      })());
    },
    // For the configuration header last completed in: CODAL's macro names, whether MicroBit.h precompiled.
    learned: null,
    defaultJson: text('codal/codal.json'),
    targetJson: text(`codal/libraries/${manifest.codal.target.name}/target-locked.json`),
    current: prebuilt.header,
    archivesFor(header) {
      if (header === prebuilt.header) return prebuilt.archives;
      const archives = built.get(header);
      if (archives) {
        built.delete(header); // to the back, as the most recently used
        built.set(header, archives);
      }
      return archives ?? null;
    },
    keep(header, archives) {
      built.set(header, archives);
      if (built.size > KEEP) built.delete(built.keys().next().value);
    },
  };
}

// Only the capturing step keeps its stdout; the others would hold a copy of the hex for nothing.
// Diagnostics name files as the caller did, so the virtual project prefix comes off them before
// they are read, one step at a time, since an include chain carries over only within one run.
async function invoke(session, { source = null, tool, args, captureStdout }, project) {
  const chunks = [];
  const decoder = new TextDecoder();
  let stderr = '';

  const exitCode = await session.run([tool, ...args], {
    stdout: captureStdout ? (bytes) => bytes && chunks.push(Uint8Array.from(bytes)) : null,
    stderr: (bytes) => bytes && (stderr += decoder.decode(bytes, { stream: true })),
  });
  stderr = stripProject(stderr + decoder.decode(), project);
  return { source, tool, args, exitCode, stderr, stdout: captureStdout ? join(chunks) : null, diagnostics: readDiagnostics(stderr) };
}

// Only where a path starts is the prefix ours: a caller whose own file sits under `project/source/`
// gets it twice in the virtual path, and removing both would name a file they do not have. The
// linker's `>>>` lines also give it absolute, in parentheses: `(/project/source/main.cpp:7)`.
function stripProject(text, project) {
  const escaped = project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .replace(new RegExp(`(^|\\s)${escaped}/`, 'gm'), '$1')
    .replace(new RegExp(`^(>>> .*?\\()/${escaped}/`, 'gm'), '$1');
}

function report(steps) {
  return {
    output: steps.map((step) => step.stderr).join(''),
    diagnostics: steps.flatMap((step) => step.diagnostics.filter((record) => record.severity !== null)),
    steps,
  };
}

function failure(steps) {
  return { ok: false, hex: null, elf: null, map: null, ...report(steps) };
}

function join(chunks) {
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
