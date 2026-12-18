'use strict';

const fs = require('node:fs');
const path = require('node:path');

function copyPluginFixture(root, settings) {
  const plugin = path.join(root, 'plugin');
  fs.mkdirSync(plugin);
  for (const directory of ['scripts', 'rules', 'templates']) {
    fs.cpSync(path.resolve(__dirname, '..', directory), path.join(plugin, directory), {recursive: true});
  }
  fs.writeFileSync(path.join(plugin, 'settings.json'), JSON.stringify(settings));
  return plugin;
}

module.exports = {copyPluginFixture};
