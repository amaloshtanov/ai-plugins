import catalog from "./catalog.json" with { type: "json" };

import { basename, extname } from "node:path";

const { filenames: BASENAME_EXTENSIONS, languageIds: EXT_TO_LANG, servers: BUILTIN_SERVERS } = catalog;

function effectiveExtension(filePath) {
  const name = basename(filePath);
  return Object.hasOwn(BASENAME_EXTENSIONS, name) ? BASENAME_EXTENSIONS[name] : extname(filePath);
}

export { effectiveExtension, EXT_TO_LANG, BUILTIN_SERVERS };
