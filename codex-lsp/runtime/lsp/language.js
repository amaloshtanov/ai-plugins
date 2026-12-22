import { EXT_TO_LANG } from "../catalog.js";

const SYMBOL_KIND_MAP = {
  1: "File",
  2: "Module",
  3: "Namespace",
  4: "Package",
  5: "Class",
  6: "Method",
  7: "Property",
  8: "Field",
  9: "Constructor",
  10: "Enum",
  11: "Interface",
  12: "Function",
  13: "Variable",
  14: "Constant",
  15: "String",
  16: "Number",
  17: "Boolean",
  18: "Array",
  19: "Object",
  20: "Key",
  21: "Null",
  22: "EnumMember",
  23: "Struct",
  24: "Event",
  25: "Operator",
  26: "TypeParameter"
};

const SEVERITY_MAP = {
  1: "error",
  2: "warning",
  3: "information",
  4: "hint"
};

function getLanguageId(ext) {
  return EXT_TO_LANG[ext] ?? "plaintext";
}

export { getLanguageId, SYMBOL_KIND_MAP, SEVERITY_MAP };
