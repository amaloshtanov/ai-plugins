#!/usr/bin/env node
"use strict";

const { createConnection, createServer } = require("@volar/language-server/node");
const { initialize } = require("@vue/language-server");
const ts = require("typescript");
const { withSetupReferences } = require("./compatibility");
const sdk = {
  ...ts,
  createLanguageService: (...args) => withSetupReferences(ts.createLanguageService(...args))
};

const connection = createConnection();
const server = createServer(connection);
connection.onInitialize(params => {
  // Volar 2 в самостоятельном режиме использует SDK нашего пакета.
  params.initializationOptions ??= {};
  params.initializationOptions.typescript ??= {};
  return initialize(server, params, sdk);
});
connection.onInitialized(server.initialized);
connection.onShutdown(server.shutdown);
connection.listen();
