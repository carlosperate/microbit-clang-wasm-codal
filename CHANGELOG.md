# Changelog

## 0.305.0-alpha.7 - 2026/12/01

- The prebuilt CODAL libraries rename their sources `/codal/libraries/...` in their debug
  information, instead of the folder CI built them in.
  This is so that a debugger session can find each CODAL file by that within that.
- `sourcePrefixes()` returns `codal` as that one prefix, a string instead of a list.
- Added `source(path)`, one of CODAL's files from the payload, for a debugger to show.
- The manifest drops `codal.builtAt`.

## 0.305.0-alpha.6 - 2026/11/19

- `compile()` also returns `elf`: the linked program the hex was made from, with its debug
  information, for a debugger. `null` when a step fails.
- An `optimisation` option compiles your own files at another level, `-O0` to step through them
  line by line. CODAL stays as it was built.
- Added `sourcePrefixes()`, the folders an ELF's debug information names its sources under, so a
  debugger can map them back to your files and to CODAL's sources in the package.
- The manifest records where CI's native build had its harness, as `codal.builtAt`.

## 0.305.0-alpha.5 - 2026/11/16

- `complete()` precompiles `MicroBit.h` once per set of `codal.json` settings and loads it instead
  of parsing it on every request.
  `uBit.` autocompletion is about 4x or 5x faster than before.
  The first request after a load or a change of settings is slower, only once.

## 0.305.0-alpha.4 - 2026/10/06

- Added `complete()`, which lists what can go at a position in a file for an editor's completions:
  the members after `uBit.`, anything in scope and a call's overloads, with types, parameters,
  defaults and CODAL's documentation, by the same recipe and `codal.json` as a build and with no
  CODAL compiled. Of CODAL's macros only those a program passes to it or gets back are listed, and
  the deep-sleep members every component inherits are left out. It runs in a
  filesystem of its own, so it never waits for a build or changes one.
- Less memory: the shipped CODAL archives are no longer copied when the package loads.
- Each build step removes the files it is about to write, so no stale file can be linked, whichever
  step writes it.
- The manifest drops `codal.pin`, which repeated `codal.target.branch`.

## 0.305.0-alpha.3 - 2026/10/02

- Added support for custom `codal.json` files. Pass one with your files and its `config` settings
  take effect: CODAL is recompiled and kept in memory for the next build with the same settings.
- The settings header is made by the rule of CODAL's own CMake, byte for byte for any ordinary
  `codal.json`, numbers kept as written, and `DEVICE_BLE` choosing the SoftDevice and its linker
  script.
- A `codal.json` the build cannot follow is refused before anything compiles: invalid JSON,
  a different CODAL version in `target`, `application`, `output_folder`, a `config` that is not an
  object, or `SOFTDEVICE_PRESENT` without `DEVICE_BLE` set to 1.
- Each of CODAL's steps says which file it built and how many of CODAL's files are done, for a
  build log and a progress display.
- Tested in CI against native builds of the BLE and `DEVICE_BLE=0` settings: the same header, the
  same commands and the same hex.

## 0.305.0-alpha.2 - 2026/10/01

- `compile` also returns `diagnostics`: every error and warning read into a record, with file, line,
  column, the warning option, the notes and the include chain, for an editor to show each one at
  its line. Each step carries its own output read the same way.
- A linker error names your file too: `(main.cpp:7)` rather than the package's internal path.
- Every source is compiled even after one fails, so two broken files report both files' errors.
  Only the link waits for all of them.
- Built with `microbit-clang-wasm` 21.11.0-alpha.2, which brings the diagnostics reader.

## 0.305.0-alpha.1 - 2026/09/10

First release: builds a BBC micro:bit C++ program to a hex, in a browser or in Node, with nothing
else installed.

- Ships CODAL v0.3.5 prebuilt, in the configuration `microbit-v2-samples` uses by default, with the
  complete source and header trees so any header a program includes is there.
- The build recipe is taken from CODAL's own CMake build rather than written by hand, so the
  compiler flags are the ones the supported toolchain uses.
- `compile(files)` returns the hex, the link map and the compiler's output. Errors name the file by
  the path you gave, with the line and column.
- `onStep` reports each tool as it finishes and an `AbortSignal` stops a build between steps, so a
  host can show progress and cancel.
- C++ only for now, and `codal.json` is fixed. Changing the configuration means compiling CODAL from
  source, which comes later.
- Alpha while the packaging settles, so it is published under the `next` tag on npm and not under
  `latest`.
