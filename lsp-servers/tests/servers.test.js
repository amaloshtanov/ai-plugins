"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { pathToFileURL } = require("node:url");
const { setTimeout: delay } = require("node:timers/promises");
const test = require("node:test");
const rpc = require("vscode-jsonrpc/node");
const manifest = require("../package.json");
const claude = require("../.lsp.json");
const codex = require("../lsp-client.example.json").lsp;

const sources = {
  "logic.ts": "export function save(value: number) { return value + 1 }",
  "usage.ts": `import { save } from './logic'
import Form from './Form.vue'
export const record = save(2)
export const component = Form`,
  "Form.vue": `<script lang="ts">
import { defineComponent as component } from 'vue'
import { save } from './logic'
interface Props { value: number }
export default component<Props>({
  props: { value: { type: Number, default: 10 } },
  setup(props) {
    function submit() { return save(props.value) }
    return { save, submit }
  }
})
</script>
<template>
  <div @click="submit">{{ save(value) }}</div>
</template>`,
  "Explicit.vue": `<script lang="ts">
import { defineComponent } from 'vue'
import { save } from './logic'
export default defineComponent({
  setup() {
    function run() { return 1 }
    return { save: save, onSave: save, onRun: run }
  }
})
</script>
<template>
  <div>{{ save(1) }}
    {{ onSave(2) }}
    {{ onRun() }}</div>
</template>`,
  "Other.vue": `<script setup lang="ts">
import { save } from './logic'
const num = save(4)
</script>
<template><div>{{ save(num) }}</div></template>`,
  "Local.vue": `<script lang="ts">
import { defineComponent } from 'vue'
import Form from './Form.vue'
export default defineComponent({
  components: { Form },
  setup() {
    function save() { return 1 }
    return { save }
  }
})
</script>
<template><Form @click="save" /></template>`
};

async function eventually(check) {
  const end = Date.now() + 20000;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (!(error instanceof assert.AssertionError) || Date.now() >= end) throw error;
      await delay(250);
    }
  }
}

async function start(t, command, root) {
  const entry = path.resolve(__dirname, "..", manifest.bin[command]);
  const child = spawn(process.execPath, [entry, "--stdio"], { cwd: root, stdio: ["pipe", "pipe", "inherit"] });
  const connection = rpc.createMessageConnection(
    new rpc.StreamMessageReader(child.stdout), new rpc.StreamMessageWriter(child.stdin)
  );
  t.after(() => {
    connection.dispose();
    child.kill();
  });
  const diagnostics = new Map();
  connection.onNotification("textDocument/publishDiagnostics", params => {
    diagnostics.set(params.uri, params.diagnostics.filter(d => d.severity === 1));
  });
  connection.listen();
  const uri = file => pathToFileURL(path.join(root, file)).href;
  await connection.sendRequest("initialize", {
    processId: process.pid, rootUri: uri(""), capabilities: { textDocument: { publishDiagnostics: {} } }
  });
  await connection.sendNotification("initialized", {});
  async function open(file, languageId) {
    const textDocument = { uri: uri(file), languageId, text: sources[file], version: 1 };
    await connection.sendNotification("textDocument/didOpen", { textDocument });
  }
  async function change(file, version, text) {
    await connection.sendNotification("textDocument/didChange", {
      textDocument: { uri: uri(file), version }, contentChanges: [{ text }]
    });
  }
  async function locations(kind, file, line, token) {
    const character = sources[file].split("\n")[line - 1].indexOf(token);
    assert.ok(character >= 0);
    const results = await connection.sendRequest("textDocument/" + kind, {
      textDocument: { uri: uri(file) }, position: { line: line - 1, character },
      context: { includeDeclaration: false }
    });
    return [results ?? []].flat().map(r => path.basename(r.uri) + ":" + (r.range.start.line + 1));
  }
  async function rename(file, line, token) {
    const character = sources[file].split("\n")[line - 1].indexOf(token);
    assert.ok(character >= 0);
    const edit = await connection.sendRequest("textDocument/rename", {
      textDocument: { uri: uri(file) }, position: { line: line - 1, character }, newName: "updated"
    });
    const changes = edit.changes ?? Object.fromEntries(
      edit.documentChanges.map(change => [change.textDocument.uri, change.edits])
    );
    const result = { ...sources };
    for (const [target, edits] of Object.entries(changes)) {
      const name = Object.keys(sources).find(key => uri(key) === target);
      assert.ok(name, target);
      const lines = sources[name].split("\n");
      // Координаты всех замен относятся к исходному документу.
      edits.sort((a, b) => b.range.start.line - a.range.start.line ||
        b.range.start.character - a.range.start.character);
      for (const { range: { start, end }, newText } of edits) {
        assert.equal(start.line, end.line);
        const line = lines[start.line];
        lines[start.line] = line.slice(0, start.character) + newText + line.slice(end.character);
      }
      result[name] = lines.join("\n");
    }
    return result;
  }
  return { open, change, locations, rename, errors: file => diagnostics.get(uri(file)) };
}

test("Клиенты используют одни и те же команды", () => {
  for (const [id, server] of Object.entries(claude)) {
    const config = codex[id === "vue27" ? "vue" : "typescript"];
    assert.deepEqual(config.command, [server.command, ...server.args]);
    assert.deepEqual(config.extensions, Object.keys(server.extensionToLanguage));
    assert.ok(manifest.bin[server.command]);
  }
});

test("Vue 2.7 и TypeScript через stdio", { timeout: 75000 }, async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "vue27 lsp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.symlinkSync(path.dirname(require.resolve("vue/package.json")), path.join(root, "node_modules/vue"), "junction");
  fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({
    compilerOptions: { strict: true, target: "ESNext", moduleResolution: "node", skipLibCheck: true },
    include: ["*.ts", "*.vue"]
  }));
  for (const [file, text] of Object.entries(sources)) fs.writeFileSync(path.join(root, file), text);
  const ts = await start(t, "vue27-vtsls", root);
  const vue = await start(t, "vue27-language-server", root);
  await ts.open("usage.ts", "typescript");
  await ts.open("logic.ts", "typescript");
  await vue.open("Form.vue", "vue");
  await vue.open("Other.vue", "vue");
  await vue.open("Local.vue", "vue");
  await vue.open("Explicit.vue", "vue");
  await eventually(async () => {
    const refs = await ts.locations("references", "logic.ts", 1, "save");
    assert.ok(refs.includes("usage.ts:3"), refs.join(", "));
    assert.ok(refs.includes("Form.vue:8"), refs.join(", "));
    assert.equal(refs.filter(v => v === "Form.vue:9").length, 1);
    assert.ok(refs.includes("Form.vue:14"), refs.join(", "));
    assert.ok(refs.includes("Other.vue:5"), refs.join(", "));
    assert.ok(!refs.some(r => r.startsWith("Local.vue:")));
  });
  assert.ok((await ts.locations("definition", "usage.ts", 4, "Form")).includes("Form.vue:5"));
  assert.ok((await vue.locations("definition", "Form.vue", 14, "save")).includes("logic.ts:1"));
  assert.ok((await vue.locations("references", "Form.vue", 8, "submit")).includes("Form.vue:14"));
  assert.ok((await vue.locations("definition", "Other.vue", 5, "save")).includes("logic.ts:1"));
  assert.ok((await vue.locations("definition", "Local.vue", 12, "save")).includes("Local.vue:8"));

  const imported = await ts.locations("references", "logic.ts", 1, "save");
  assert.ok(!imported.includes("logic.ts:1"), imported.join(", "));
  const propertyRefs = await vue.locations("references", "Form.vue", 14, "save");
  assert.deepEqual(propertyRefs.sort(), ["Form.vue:14", "Form.vue:9"]);
  for (const line of [12, 13]) {
    assert.equal(imported.filter(r => r === "Explicit.vue:" + line).length, 1, imported.join(", "));
  }
  assert.ok(!imported.includes("Explicit.vue:14"));
  for (const [line, token] of [[12, "save"], [13, "onSave"]]) {
    const targets = await vue.locations("definition", "Explicit.vue", line, token);
    assert.ok(targets.includes("Explicit.vue:7") || targets.includes("logic.ts:1"), targets.join(", "));
  }
  const fromScript = await vue.locations("references", "Explicit.vue", 3, "save");
  assert.ok(fromScript.includes("Explicit.vue:12") && fromScript.includes("Explicit.vue:13"), fromScript.join(", "));
  const local = await vue.locations("references", "Explicit.vue", 6, "run");
  assert.ok(local.includes("Explicit.vue:14"), local.join(", "));
  const form = sources["Form.vue"];
  const explicit = sources["Explicit.vue"];
  assert.deepEqual(await ts.rename("logic.ts", 1, "save"), {
    ...sources,
    "logic.ts": sources["logic.ts"].replace("save", "updated"),
    "usage.ts": sources["usage.ts"].replaceAll("save", "updated"),
    "Other.vue": sources["Other.vue"].replaceAll("save", "updated"),
    "Form.vue": form.replace("import { save }", "import { updated }")
      .replace("return save(", "return updated(").replace("{ save, submit }", "{ save: updated, submit }"),
    "Explicit.vue": explicit.replace("import { save }", "import { updated }").replaceAll(": save", ": updated")
  });
  assert.deepEqual(await vue.rename("Form.vue", 8, "submit"), {
    ...sources,
    "Form.vue": form.replace("function submit", "function updated").replace(", submit }", ", submit: updated }")
  });
  assert.deepEqual(await vue.rename("Form.vue", 14, "submit"), {
    ...sources,
    "Form.vue": form.replace(", submit }", ", updated: submit }").replace('@click="submit"', '@click="updated"')
  });
  assert.deepEqual(await vue.rename("Explicit.vue", 6, "run"), {
    ...sources, "Explicit.vue": explicit.replaceAll("run", "updated")
  });
  assert.deepEqual(await vue.rename("Explicit.vue", 14, "onRun"), {
    ...sources, "Explicit.vue": explicit.replaceAll("onRun", "updated")
  });

  const broken = sources["Form.vue"].replace("props.value", "props.missing").replace("save(value)", "save('bad')");
  await vue.change("Form.vue", 2, broken);
  await eventually(() => {
    const errors = vue.errors("Form.vue");
    assert.ok(errors?.some(e => e.range.start.line === 7 && e.code === 2339));
    assert.ok(errors.some(e => e.range.start.line === 13 && e.code === 2345));
  });
  await vue.change("Form.vue", 3, sources["Form.vue"]);
  await eventually(() => assert.deepEqual(vue.errors("Form.vue"), []));
  await eventually(() => {
    assert.deepEqual(vue.errors("Local.vue"), []);
    assert.deepEqual(vue.errors("Explicit.vue"), []);
  });
});
