"use strict";

if (require("node:path").basename(process.argv[1] ?? "") === "tsserver.js") {
  const { withSetupReferences } = require("./compatibility");
  const proxy = require("@volar/typescript/lib/node/proxyLanguageService");
  const create = proxy.createProxyLanguageService;
  proxy.createProxyLanguageService = service => create(withSetupReferences(service));
}
