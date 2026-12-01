// Names CODAL's sources `/codal/libraries/...` in the native build, as this package's own builds do.
// codal-core's `./inc` gets its own map, last since Clang applies the last that matches.
// Usage: maps="$(node tools/prefix-maps.mjs <harness>)", then CFLAGS, CXXFLAGS and ASMFLAGS="$maps".

import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Every spelling of the folder: on macOS a build names sources by the /tmp form of a /private/tmp one. */
export function roots(folder) {
  const root = path.resolve(folder);
  return [...new Set([root, root.replace(/^\/private\/tmp\//, '/tmp/'), root.replace(/^\/tmp\//, '/private/tmp/')])];
}

export function prefixMaps(harness) {
  const spellings = roots(harness);
  return [
    ...spellings.map((at) => `-fdebug-prefix-map=${at}=/codal`),
    ...spellings.map((at) => `-fdebug-prefix-map=${at}/libraries/codal-core/./inc=/codal/libraries/codal-core/inc`),
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('usage: prefix-maps.mjs <harness checkout>');
  console.log(prefixMaps(process.argv[2]).join(' '));
}
