import { handleMissingDependencyError } from "./utils.js";
import { LspServerLookupError } from "../lsp/errors.js";

import { lspRequestContext } from "../context.js";

function missingDependencyResult(error, details) {
  const message = handleMissingDependencyError(error);
  if (!message)
    return null;
  return {
    content: [{ type: "text", text: message }],
    details: {
      ...details,
      error: message,
      errorKind: "missing_dependency",
      ...availabilityDetails(error)
    }
  };
}

function availabilityDetails(error) {
  const availability = missingDependencyAvailability(error);
  return availability === null ? {} : { availability };
}

function missingDependencyAvailability(error) {
  if (!(error instanceof LspServerLookupError) || error.lookup === undefined)
    return null;
  const context = lspRequestContext();
  switch (error.lookup.status) {
    case "not_configured":
      return {
        kind: "not_configured",
        extension: error.lookup.extension,
        availableServers: [...error.lookup.availableServers],
        projectConfigPaths: error.lookup.projectConfigPaths,
        userConfigPath: context.userConfigPath,
      };
    case "not_installed":
      return {
        kind: "not_installed",
        serverId: error.lookup.server.id,
        command: [...error.lookup.server.command],
        extensions: [...error.lookup.server.extensions],
        installHint: error.lookup.installHint,
      };
    default: {
      const exhaustive = error.lookup;
      return exhaustive;
    }
  }
}

export { missingDependencyResult };
