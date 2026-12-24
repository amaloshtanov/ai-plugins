#!/usr/bin/env node
"use strict";

const path = require("node:path");
const servicePath = require.resolve("@vtsls/language-service");
const original = require(servicePath);
const vuePlugin = {
  name: "@vue/typescript-plugin",
  location: path.dirname(require.resolve("@vue/typescript-plugin/package.json")),
  languages: ["vue"],
  configNamespace: "typescript",
  enableForWorkspaceTypeScriptVersions: true
};

function withVue(settings = {}) {
  const vtsls = settings.vtsls ?? {};
  const tsserver = vtsls.tsserver ?? {};
  const plugins = (tsserver.globalPlugins ?? []).filter(plugin => plugin.name !== vuePlugin.name);
  return {
    ...settings,
    typescript: { ...settings.typescript, tsdk: path.dirname(require.resolve("typescript")) },
    vtsls: {
      ...vtsls,
      autoUseWorkspaceTsdk: false,
      tsserver: { ...tsserver, globalPlugins: [...plugins, vuePlugin] }
    }
  };
}

// vtsls 0.3.0 создаёт сервис до получения workspace/configuration.
// Настройки нужны и при запуске клиента без этой возможности, и при обновлении.
require.cache[servicePath].exports = {
  ...original,
  createTSLanguageService(options) {
    const service = original.createTSLanguageService(options);
    const { initialize, changeConfiguration, references } = service;
    service.initialize = settings => initialize(withVue(settings ?? {}));
    service.changeConfiguration = params => changeConfiguration({
      ...params, settings: withVue(params.settings ?? {})
    });
    // У свойства из setup одна позиция в исходнике для двух связанных символов.
    service.references = async (params, token) => {
      const locations = await references(params, token);
      if (!locations) return locations;
      const unique = new Map();
      for (const location of locations) {
        const { start, end } = location.range;
        const key = [location.uri, start.line, start.character, end.line, end.character].join(":");
        unique.set(key, location);
      }
      return [...unique.values()];
    };
    return service;
  }
};

// Языковой плагин Vue выполняется в дочернем процессе tsserver.
const preload = JSON.stringify(require.resolve("./preload"));
process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, "--require=" + preload].filter(Boolean).join(" ");
require("@vtsls/language-server");
