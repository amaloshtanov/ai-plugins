import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LspClient } from "../runtime/lsp/client.js";
import { formatDocumentWithClient } from "../runtime/tools/format.js";

const source = "let x=1;\n";
const parallel = "export " + source;
const edits = [{
  range: { start: { line: 0, character: 5 }, end: { line: 0, character: 6 } },
  newText: " = "
}];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "lsp-edit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "script.js");
  writeFileSync(file, source);
  const client = new LspClient(root, { id: "fixture" });
  client.sendNotification = async () => {};
  client.documentFormattingSupported = true;
  return { root, file, client };
}

test("виртуальный URI отменяет весь rename до записи реального файла", async t => {
  const { file, client } = fixture(t);
  client.sendRequest = async () => ({ changes: {
    [pathToFileURL(file).href]: edits,
    "jdt://contents/lib/SomeClass.class": edits
  } });
  const { apply } = await client.rename(file, 1, 4, "y");
  assert.equal(apply.success, false);
  assert.match(apply.errors[0], /non-file URI/);
  assert.equal(readFileSync(file, "utf8"), source);
});

test("форматирование сохраняет права и не затрагивает существующий временный файл", async t => {
  const { file, client } = fixture(t);
  chmodSync(file, 0o751);
  const initialMode = statSync(file).mode;
  writeFileSync(file + ".codex-format.tmp", "keep");
  client.sendRequest = async () => edits;
  const result = await formatDocumentWithClient(client, file);
  assert.equal(result.status, "formatted");
  assert.equal(readFileSync(file, "utf8"), "let x = 1;\n");
  assert.equal(statSync(file).mode, initialMode);
  assert.equal(readFileSync(file + ".codex-format.tmp", "utf8"), "keep");
});

test("форматирование отклоняет диапазоны устаревшей версии", async t => {
  const { root, file, client } = fixture(t);
  client.sendRequest = async () => {
    writeFileSync(file, parallel);
    return edits;
  };
  await assert.rejects(formatDocumentWithClient(client, file), /changed during formatting/);
  assert.equal(readFileSync(file, "utf8"), parallel);
  assert.deepEqual(readdirSync(root), ["script.js"]);
});

for (const mode of ["rename", "workspace/applyEdit", "closed"]) {
  test(mode + " — конфликт в одном документе отменяет всю правку", async t => {
    const { root, file, client } = fixture(t);
    const other = join(root, "second.js");
    writeFileSync(other, source);
    if (mode !== "closed") await client.openFile(other);
    const edit = { changes: {
      [pathToFileURL(file).href]: edits,
      [pathToFileURL(other).href]: edits
    }};
    let calls = 0;
    client.sendRequest = async () => {
      if (++calls === 1) return edit;
      writeFileSync(other, parallel);
      if (mode === "workspace/applyEdit") {
        const response = await client.workspaceMutations.handleApplyEdit({ edit });
        assert.equal(response.applied, false);
        return null;
      }
      return edit;
    };
    const { apply } = await client.rename(file, 1, 4, "y");
    assert.equal(apply.success, false);
    assert.match(apply.errors[0], /changed during rename/);
    assert.equal(readFileSync(file, "utf8"), source);
    assert.equal(readFileSync(other, "utf8"), parallel);
  });
}

test("повторный rename после конфликта применяет свежие правки", async t => {
  const { file, client } = fixture(t);
  const edit = { changes: { [pathToFileURL(file).href]: edits } };
  client.sendRequest = async () => {
    writeFileSync(file, source + "// comment");
    return edit;
  };
  assert.equal((await client.rename(file, 1, 4, "y")).apply.success, false);
  client.sendRequest = async () => edit;
  assert.equal((await client.rename(file, 1, 4, "y")).apply.success, true);
  assert.equal(readFileSync(file, "utf8"), "let x = 1;\n// comment");
});

for (const mode of ["rename", "workspace/applyEdit"]) {
  for (const kind of ["create", "rename", "delete"]) {
    test(mode + " — " + kind + " отменяет весь набор до первой записи", async t => {
      const { root, file, client } = fixture(t);
      const uri = pathToFileURL(file).href;
      const target = pathToFileURL(join(root, "new.js")).href;
      const resource = {
        create: { kind, uri: target },
        rename: { kind, oldUri: uri, newUri: target },
        delete: { kind, uri }
      }[kind];
      const edit = { documentChanges: [
        { textDocument: { uri, version: 1 }, edits },
        resource
      ] };
      client.sendRequest = async () => {
        if (mode === "rename") return edit;
        const response = await client.workspaceMutations.handleApplyEdit({ edit });
        assert.equal(response.applied, false);
        assert.match(response.failureReason, /preview/);
        return null;
      };
      const { apply } = await client.rename(file, 1, 4, "y");
      assert.equal(apply.success, false);
      assert.equal(apply.failedChange, 1);
      assert.match(apply.errors[0], /Only text edits/);
      assert.deepEqual(apply.filesModified, []);
      assert.deepEqual(readdirSync(root), ["script.js"]);
      assert.equal(readFileSync(file, "utf8"), source);
    });
  }

  test(mode + " — текстовые правки двух файлов сохраняют права и изолируют жёсткие ссылки", async t => {
    const { root, file, client } = fixture(t);
    const other = join(root, "other.js");
    const alias = join(root, "original.js");
    writeFileSync(other, source);
    chmodSync(file, 0o751);
    linkSync(file, alias);
    await client.openFile(other);
    const edit = { documentChanges: [file, other].map(path => ({
      textDocument: { uri: pathToFileURL(path).href, version: 1 }, edits
    })) };
    let calls = 0;
    client.sendRequest = async () => {
      calls++;
      if (mode === "rename") return edit;
      const response = await client.workspaceMutations.handleApplyEdit({ edit });
      assert.equal(response.applied, calls === 2);
      if (calls === 1) assert.equal(readFileSync(file, "utf8"), source);
      return null;
    };
    const { apply } = await client.rename(file, 1, 4, "y");
    assert.equal(apply.success, true);
    assert.equal(calls, 2);
    assert.equal(apply.filesModified.length, 2);
    for (const path of [file, other]) assert.equal(readFileSync(path, "utf8"), "let x = 1;\n");
    assert.equal(statSync(file).mode & 0o777, 0o751);
    assert.equal(readFileSync(alias, "utf8"), source);
  });
}

for (const mode of ["rename", "format"]) {
  test(mode + " — отказ при некорректном UTF-8 сохраняет исходные байты", async t => {
    const { root, file, client } = fixture(t);
    const bytes = Buffer.concat([Buffer.from(source + "//"), Buffer.from([0xff])]);
    writeFileSync(file, bytes);
    if (mode === "format") {
      client.sendRequest = async () => edits;
      await assert.rejects(formatDocumentWithClient(client, file), /invalid UTF-8/);
    } else {
      client.sendRequest = async () => ({ changes: { [pathToFileURL(file).href]: edits } });
      const { apply } = await client.rename(file, 1, 4, "y");
      assert.equal(apply.success, false);
      assert.match(apply.errors[0], /invalid UTF-8/);
    }
    assert.deepEqual(readFileSync(file), bytes);
    assert.deepEqual(readdirSync(root), ["script.js"]);
  });
}

test("rename проверяет кодировку всех файлов до записи первого", async t => {
  const { root, file, client } = fixture(t);
  const other = join(root, "bad.js");
  writeFileSync(other, Buffer.from([0xff]));
  client.sendRequest = async () => ({ documentChanges: [file, other].map(path => ({
    textDocument: { uri: pathToFileURL(path).href, version: null }, edits
  })) });
  const { apply } = await client.rename(file, 1, 4, "y");
  assert.equal(apply.failedChange, 1);
  assert.match(apply.errors[0], /invalid UTF-8/);
  assert.deepEqual(apply.filesModified, []);
  assert.equal(readFileSync(file, "utf8"), source);
});

for (const mode of ["rename", "workspace/applyEdit"]) {
  for (const conflict of ["added", "removed", "replaced", "modified"]) {
    test(mode + " — изменение целей между запросами, " + conflict, async t => {
      const { root, file, client } = fixture(t);
      const other = join(root, "other.js");
      const extra = join(root, "extra.js");
      writeFileSync(other, source);
      writeFileSync(extra, source);
      const targets = {
        added: [file, other, extra],
        removed: [file],
        replaced: [file, extra],
        modified: [file, other]
      };
      let calls = 0;
      client.sendRequest = async () => {
        const first = ++calls === 1;
        const paths = first ? [file, other] : targets[conflict];
        const edit = { changes: Object.fromEntries(paths.map(path => [pathToFileURL(path).href, edits])) };
        if (first) return edit;
        assert.equal(client.documents.getText(other), source);
        if (conflict === "modified") writeFileSync(other, parallel);
        if (mode === "rename") return edit;
        const response = await client.workspaceMutations.handleApplyEdit({ edit });
        assert.equal(response.applied, false);
        return null;
      };
      const { apply } = await client.rename(file, 1, 4, "y");
      assert.equal(calls, 2);
      assert.equal(apply.success, false);
      assert.deepEqual(apply.filesModified, []);
      assert.equal(readFileSync(file, "utf8"), source);
      assert.equal(readFileSync(extra, "utf8"), source);
      assert.equal(readFileSync(other, "utf8"), conflict === "modified" ? parallel : source);
    });
  }
}

test("rename пересчитывает позиции по актуальному тексту ранее закрытого файла", async t => {
  const { root, file, client } = fixture(t);
  const other = join(root, "other.js");
  writeFileSync(other, source);
  let calls = 0;
  client.sendRequest = async () => {
    const first = ++calls === 1;
    if (first) writeFileSync(other, parallel);
    else assert.equal(client.documents.getText(other), parallel);
    const start = first ? 4 : 11;
    return { changes: { [pathToFileURL(other).href]: [{
      range: { start: { line: 0, character: start }, end: { line: 0, character: start + 1 } },
      newText: "y"
    }] } };
  };
  const { apply } = await client.rename(file, 1, 4, "y");
  assert.equal(apply.success, true);
  assert.equal(readFileSync(other, "utf8"), "export let y=1;\n");
});

test("отмена после первого запроса исключает повтор и запись", async t => {
  const { file, client } = fixture(t);
  const abort = new AbortController();
  let calls = 0;
  client.sendRequest = async () => {
    calls++;
    abort.abort();
    return { changes: { [pathToFileURL(file).href]: edits } };
  };
  await assert.rejects(client.rename(file, 1, 4, "y", abort.signal), { name: "AbortError" });
  assert.equal(calls, 1);
  assert.equal(readFileSync(file, "utf8"), source);
});

for (const sync of [1, 2, { change: 2 }]) {
  test("didChange учитывает режим синхронизации " + JSON.stringify(sync), async t => {
    const { file, client } = fixture(t);
    const changes = [];
    client.sendRequest = async () => ({ capabilities: { textDocumentSync: sync } });
    client.sendNotification = async (method, params) => {
      if (method === "textDocument/didChange") changes.push(...params.contentChanges);
    };
    await client.initialize();
    writeFileSync(file, "abc\r\nя😀");
    await client.openFile(file);
    writeFileSync(file, source);
    await client.openFile(file);
    const change = { text: source };
    if (sync !== 1) change.range = { start: { line: 0, character: 0 }, end: { line: 1, character: 3 } };
    assert.deepEqual(changes, [change]);
  });
}

test("поздняя отмена не прерывает начатую запись нескольких файлов", async t => {
  const { root, file, client } = fixture(t);
  const other = join(root, "other.js");
  writeFileSync(other, source);
  const abort = new AbortController();
  client.sendRequest = async () => ({ changes: {
    [pathToFileURL(file).href]: edits, [pathToFileURL(other).href]: edits
  } });
  client.setWorkspaceEditIo({
    writeFile(path, content) {
      writeFileSync(path, content);
      abort.abort();
    }
  });
  const { apply } = await client.rename(file, 1, 4, "y", abort.signal);
  assert.equal(apply.success, true);
  assert.equal(apply.lateAbort, true);
  assert.equal(apply.filesModified.length, 2);
  for (const path of [file, other]) assert.equal(readFileSync(path, "utf8"), "let x = 1;\n");
});

test("после успешного applyEdit и обрыва ответа rename сохраняется результат записи", async t => {
  const { file, client } = fixture(t);
  const abort = new AbortController();
  const edit = { changes: { [pathToFileURL(file).href]: edits } };
  let calls = 0;
  client.sendRequest = async () => {
    if (++calls === 1) return edit;
    const response = await client.workspaceMutations.handleApplyEdit({ edit });
    assert.equal(response.applied, true);
    abort.abort();
    throw new Error("connection closed");
  };
  const { apply } = await client.rename(file, 1, 4, "y", abort.signal);
  assert.equal(apply.success, true);
  assert.deepEqual(apply.filesModified, [file]);
  assert.equal(readFileSync(file, "utf8"), "let x = 1;\n");
});
