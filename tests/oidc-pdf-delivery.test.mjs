import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import test from "node:test";
import { setTimeout as tick } from "node:timers/promises";
import ts from "typescript";
import { sourceModule } from "./load-typescript.mjs";

const engineSource = readFileSync(
  new URL("../src/modules/oidc/engine.ts", import.meta.url),
  "utf8",
);
const helpers = `export const getPref = () => false, getString = key => key;
  export function showDialog({ message }) { globalThis.pdfFixtureReports.push(message); }
  export const warnSlowDownload = async () => {}, releaseConfiguration = () => globalThis.pdfFixtureConfig ?? ({});`;
const deps = new Map([
  ...(await Promise.all(
    [
      "host-adapter",
      "session-owner",
      "state-store",
      "types",
      "api-client",
      "task-queue",
      "account-pane",
    ].map(async (name) => [`./${name}`, await sourceModule(name)]),
  )),
  ...[
    "../../utils/prefs",
    "../../utils/dialog",
    "../../utils/locale",
    "./network-warning",
    "./release-config",
  ].map((path) => [path, moduleUrl(helpers)]),
]);
const engineJs = ts
  .transpileModule(engineSource, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  })
  .outputText.replace(/from "([^"]+)"/g, (_, path) => {
    assert.ok(deps.has(path), `unexpected engine dependency: ${path}`);
    return `from "${deps.get(path)}"`;
  });
const { OidcEngine } = await import(moduleUrl(engineJs));
const { OidcHostAdapter } = await import(deps.get("./host-adapter"));
const apiBase = "https://api.example/zotero";
const binding = {
  environment: "test",
  issuer: "https://issuer.example/oidc",
  clientId: "fixture",
  sub: "fixture",
};
const id = "11111111-1111-4111-a111-111111111111";
const pdfId = "fixture-existing";
const createdPdfId = "fixture-created";
const uploadUrl = "https://files.example/upload";
const objectKey = "fixture/source.pdf";
const sourcePdf = "%PDF-1.7\nfixture source";
const title = "普通 中文 PDF";
const targetLanguage = "zh-CN";
const sourceItem = {
  attachmentId: 7,
  parentItemId: 3,
  libraryId: 1,
  attachmentFilename: `${title}.pdf`,
  targetLanguage,
};
const resultName = (kind) => `${title}_${targetLanguage}_${kind}.pdf`;
const report = (status, percent, stage) => ({
  code: 0,
  data: {
    status,
    overall_progress: percent,
    currentStageName: stage,
    message: "",
    num_pages: 1,
    token_count: 12,
    withhold_token: 20,
  },
});
const pdfByKind = {
  dual: "%PDF-1.7\nfixture dual",
  translation: "%PDF-1.7\nfixture translation",
};

function moduleUrl(code) {
  return `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
}
function useGlobals(replacements) {
  const originals = Object.keys(replacements).map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
  ]);
  for (const [name, value] of Object.entries(replacements))
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
  return () => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
}

async function fixture(
  t,
  {
    phase,
    kinds = ["translation"],
    wire = report("", 1, "queued"),
    status = 200,
    fresh = false,
    windows = false,
    hot = false,
  } = {},
) {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "oidc-pdf-delivery-"),
  );
  const session = new AbortController();
  const remoteId = fresh ? createdPdfId : pdfId;
  const sourcePath = join(root, sourceItem.attachmentFilename);
  const list = { translationTaskList: [] };
  let firstUuid = true;
  const calls = [],
    imports = [],
    tags = [],
    reports = [],
    finished = [],
    writes = [],
    delays = [];
  const windowsTypes = new Map();
  const clocks = () => {
    for (const resolve of delays.splice(0)) resolve();
  };
  const view = () => list.translationTaskList[0];
  const checkAbsolute = (path) => {
    assert.ok(isAbsolute(path), `expected an absolute path, got ${path}`);
    return path;
  };
  const restoreGlobals = useGlobals({
    Zotero: {
      isWin: windows,
      DataDirectory: { dir: root },
      Promise: { delay: () => new Promise((resolve) => delays.push(resolve)) },
      logError: () => {},
      Items: {
        get: (item) =>
          item === sourceItem.attachmentId
            ? {
                libraryID: 1,
                fileExists: async () => true,
                getFilePathAsync: async () => sourcePath,
              }
            : {
                getField: () => "fixture parent",
                addTag: (tag) => tags.push([item, tag]),
                saveTx: async () => {},
              },
      },
      Attachments: {
        async importFromFile(opts) {
          imports.push({ ...opts, content: await readFile(opts.file, "utf8") });
          return { id: 100 + imports.length };
        },
      },
    },
    addon: { data: { alive: true, task: list, prefsWindows: new Map() } },
    pdfFixtureReports: reports,
    pdfFixtureConfig: { ...binding, apiBase },
    crypto: {
      randomUUID() {
        if (!firstUuid) return randomUUID();
        firstUuid = false;
        return id;
      },
    },
    PathUtils: {
      isAbsolute,
      filename: (path) => basename(checkAbsolute(path)),
      parent(path) {
        const parent = dirname(checkAbsolute(path));
        return parent === path ? null : parent;
      },
      join(base, ...parts) {
        assert.ok(
          parts.every((part) => !isAbsolute(part) && !/[\\/]/.test(part)),
        );
        return join(checkAbsolute(base), ...parts);
      },
    },
    IOUtils: {
      async makeDirectory(
        path,
        { ignoreExisting, createAncestors, permissions } = {},
      ) {
        try {
          await mkdir(checkAbsolute(path), {
            recursive: createAncestors !== false,
            mode: permissions,
          });
        } catch (error) {
          if (
            error.code !== "EEXIST" ||
            !ignoreExisting ||
            !(await stat(path)).isDirectory()
          )
            throw error;
        }
      },
      async getChildren(path, { ignoreAbsent = false } = {}) {
        try {
          return (await readdir(checkAbsolute(path))).map((name) =>
            join(path, name),
          );
        } catch (error) {
          if (error.code !== "ENOENT" || !ignoreAbsent) throw error;
          return [];
        }
      },
      async stat(path) {
        const info = await stat(checkAbsolute(path));
        return { type: info.isDirectory() ? "directory" : "regular" };
      },
      exists: async (path) =>
        lstatSync(checkAbsolute(path), { throwIfNoEntry: false }) !== undefined,
      async read(path) {
        assert.equal(path, sourcePath);
        return readFile(path);
      },
      async remove(path, { ignoreAbsent = true } = {}) {
        try {
          await (lstatSync(checkAbsolute(path)).isDirectory()
            ? rmdir(path)
            : unlink(path));
        } catch (error) {
          if (error.code !== "ENOENT" || !ignoreAbsent) throw error;
        }
      },
      async write(path, content, options) {
        assert.equal(options.mode, "create");
        try {
          await writeFile(checkAbsolute(path), content, { flag: "wx" });
        } catch (error) {
          if (error.code === "EEXIST")
            throw new DOMException(
              "already exists",
              "NoModificationAllowedError",
            );
          throw error;
        }
        writes.push(path);
      },
    },
    oidcHostPlatform: {
      loginManager: {},
      createDatabase: () => ({}),
      isSymlink: (path) =>
        lstatSync(checkAbsolute(path), {
          throwIfNoEntry: false,
        })?.isSymbolicLink() ?? false,
      openWindowsPathProbe: windows
        ? () => ({
            type(path) {
              if (windowsTypes.has(path)) return windowsTypes.get(path);
              const info = lstatSync(checkAbsolute(path), {
                throwIfNoEntry: false,
              });
              return !info
                ? "missing"
                : info.isDirectory()
                  ? "directory"
                  : info.isFile()
                    ? "regular"
                    : "uninspectable";
            },
            close() {},
          })
        : undefined,
    },
    async fetch(url, init) {
      calls.push({ url, init });
      if (
        fresh &&
        init.method === "GET" &&
        url === `${apiBase}/pdf-upload-url`
      ) {
        return Response.json({
          code: 0,
          data: { result: { preSignedURL: uploadUrl, objectKey } },
        });
      }
      if (fresh && init.method === "PUT" && url === uploadUrl)
        return new Response(null, { status: 204 });
      if (
        fresh &&
        init.method === "POST" &&
        url === `${apiBase}/backend-babel-pdf`
      ) {
        assert.equal(rows.get(id)?.phase, "submitting");
        return Response.json({ code: 0, data: createdPdfId });
      }
      if (init.method === "GET" && url === `${apiBase}/pdf/${remoteId}/process`)
        return Response.json(wire, { status });
      if (
        init.method === "GET" &&
        url === `${apiBase}/pdf/${remoteId}/temp-url`
      )
        return Response.json({
          code: 0,
          data: {
            translationDualPdfOssUrl: "https://files.example/dual",
            translationOnlyPdfOssUrl: "https://files.example/translation",
          },
        });
      for (const [kind, content] of Object.entries(pdfByKind))
        if (init.method === "GET" && url === `https://files.example/${kind}`)
          return new Response(content);
      throw new Error(`unexpected fixture request ${init.method} ${url}`);
    },
  });
  let app;
  t.after(async () => {
    try {
      const idle = app?.queue.dispose();
      clocks();
      await idle;
    } finally {
      restoreGlobals();
      await rm(root, { recursive: true });
    }
  });
  const rows = new Map(
    phase
      ? [
          [
            id,
            {
              id,
              phase,
              pdfId,
              legacySource: null,
              owner: binding,
              details: {
                ...sourceItem,
                hidden: false,
                error: null,
                results: Object.fromEntries(
                  kinds.map((kind) => [kind, { state: "notStarted" }]),
                ),
              },
            },
          ],
        ]
      : [],
  );
  const store = {
    async page() {
      return [...rows.values()].map((task) => structuredClone(task));
    },
    async save(task, valid) {
      valid();
      rows.set(task.id, structuredClone(task));
      return true;
    },
    async finish(task, _abandoned, valid) {
      valid();
      finished.push(structuredClone(task));
      rows.delete(task.id);
    },
    async retryStorage() {},
  };
  const host = new OidcHostAdapter();
  app = new OidcEngine(host, store, { ...binding, apiBase }, {});
  // PDF integration starts after authentication; neither browser nor credential store is involved.
  Object.assign(app.session, {
    capture: () => ({ generation: 1, binding, signal: session.signal }),
    assert: (lease) => assert.equal(lease.signal, session.signal),
    accessToken: () => "synthetic-access",
  });
  if (fresh) await writeFile(sourcePath, sourcePdf);
  await host.database();
  if (!hot) await host.cleanStartupDownloads();
  return {
    app,
    host,
    root,
    calls,
    reports,
    imports,
    tags,
    writes,
    rows,
    view,
    finished,
    windowsTypes,
    store,
    respond(next) {
      wire = next;
    },
    async until(description, condition, advance = false) {
      for (let i = 0; i < 500; i++) {
        if (condition()) return;
        if (advance) clocks();
        await tick(2);
      }
      assert.fail(
        `${description}: ${JSON.stringify(view())}; reports: ${reports.join(", ")}`,
      );
    },
  };
}

function assertNoCreate(f) {
  assert.deepEqual(
    f.calls.filter(
      ({ url, init }) =>
        init.method !== "GET" || url.includes("/pdf-upload-url"),
    ),
    [],
  );
  assert.ok(
    f.calls.some(({ url }) => url === `${apiBase}/pdf/${pdfId}/process`),
  );
}

test("fresh submission uploads its source, creates exactly once, then polls and imports", async (t) => {
  const f = await fixture(t, {
    fresh: true,
    wire: report("", 27.15, "translate"),
  });
  const { libraryId, ...source } = sourceItem;
  const translateModel = "fixture-model";
  const processUrl = `${apiBase}/pdf/${createdPdfId}/process`;
  await f.app.queue.ready();
  assert.equal(f.rows.size, 0);
  await f.app.enqueue({
    ...source,
    attachmentPath: "",
    translateMode: "translation",
    translateModel,
  });
  await f.until(
    "fresh task reached in-progress DTO",
    () => f.view()?.progress === 27.15,
    true,
  );
  assert.equal(f.view().status, "translating");
  assert.equal(f.rows.get(id)?.pdfId, createdPdfId);
  assert.deepEqual(f.imports, []);

  f.respond(report("ok", 100, "translate"));
  await f.until(
    "fresh task finished delivery",
    () => f.finished.length === 1 && f.view().status === "success",
    true,
  );
  assert.equal(f.calls[3]?.url, processUrl);
  assert.ok(
    f.calls.filter(
      ({ url, init }) => url === processUrl && init.method === "GET",
    ).length >= 2,
  );
  const nonPoll = f.calls.filter(({ url }) => url !== processUrl);
  assert.deepEqual(
    nonPoll.map(({ url, init }) => `${init.method} ${url}`),
    [
      `GET ${apiBase}/pdf-upload-url`,
      `PUT ${uploadUrl}`,
      `POST ${apiBase}/backend-babel-pdf`,
      `GET ${apiBase}/pdf/${createdPdfId}/temp-url`,
      "GET https://files.example/translation",
    ],
  );
  const [, upload, create] = nonPoll;
  assert.equal(await upload.init.body.text(), sourcePdf);
  assert.equal(upload.init.headers.Authorization, undefined);
  const body = JSON.parse(create.init.body);
  assert.equal(body.objectKey, objectKey);
  assert.equal(body.fileName, sourceItem.attachmentFilename);
  assert.equal(body.targetLanguage, targetLanguage);
  assert.equal(body.requestModel, translateModel);
  assert.deepEqual(
    f.imports.map(({ title, content }) => [title, content]),
    [[resultName("translation"), pdfByKind.translation]],
  );
  assert.equal(f.finished[0].pdfId, createdPdfId);
  assert.deepEqual(await readdir(f.host.downloads), []);
  assert.deepEqual(f.reports, []);
});

for (const failure of [
  "root-enumeration",
  "directory-check",
  "directory-stat",
  "directory-enumeration",
  "file-check",
  "file-stat",
  "file-removal",
  "directory-removal",
]) {
  test(`Unix cold startup recovers the account and delivers after ${failure} fails`, async (t) => {
    const f = await fixture(t, {
      fresh: true,
      hot: true,
      wire: report("ok", 100, "translate"),
    });
    const failed = join(
      f.host.downloads,
      "22222222-2222-4222-a222-222222222222",
    );
    const healthy = join(
      f.host.downloads,
      "33333333-3333-4333-a333-333333333333",
    );
    const unknown = join(f.host.downloads, "unknown");
    const failedPdf = join(failed, resultName("dual"));
    const healthyPdf = join(healthy, resultName("translation"));
    await mkdir(failed, { recursive: true });
    await mkdir(healthy);
    await mkdir(unknown);
    if (failure !== "directory-removal")
      await writeFile(failedPdf, "failed residue");
    await writeFile(healthyPdf, "healthy residue");
    await writeFile(join(unknown, resultName("dual")), "unknown residue");
    await writeFile(join(healthy, "keep.txt"), "unknown file");

    const io = globalThis.IOUtils,
      platform = globalThis.oidcHostPlatform;
    const original = {
      getChildren: io.getChildren,
      stat: io.stat,
      remove: io.remove,
      isSymlink: platform.isSymlink,
    };
    const injected = [];
    const fail = (operation) => {
      injected.push(operation);
      throw new Error(`injected ${failure}`);
    };
    platform.isSymlink = (path) => {
      if (
        (failure === "directory-check" && path === failed) ||
        (failure === "file-check" && path === failedPdf)
      )
        return fail(path);
      return original.isSymlink(path);
    };
    io.stat = async (path) => {
      if (
        (failure === "directory-stat" && path === failed) ||
        (failure === "file-stat" && path === failedPdf)
      )
        return fail(path);
      return original.stat(path);
    };
    io.getChildren = async (path, options) => {
      if (
        (failure === "root-enumeration" && path === f.host.downloads) ||
        (failure === "directory-enumeration" && path === failed)
      )
        return fail(path);
      return original.getChildren(path, options);
    };
    io.remove = async (path, options) => {
      if (
        (failure === "file-removal" && path === failedPdf) ||
        (failure === "directory-removal" && path === failed)
      )
        return fail(path);
      return original.remove(path, options);
    };

    const credential = {
      origin: new URL(binding.issuer).origin,
      formActionOrigin: null,
      httpRealm: JSON.stringify([
        "imt-zotero-oidc",
        1,
        binding.environment,
        binding.issuer,
        binding.clientId,
      ]),
      username: binding.sub,
      password: JSON.stringify({
        v: 1,
        refreshToken: "synthetic-refresh",
        nonce: "synthetic-nonce",
      }),
    };
    platform.loginManager = {
      findLogins: () => [credential],
      modifyLogin() {},
      addLoginAsync: async () => {},
      removeLogin() {},
    };
    platform.createLogin = (origin, realm, username, password) => ({
      origin,
      formActionOrigin: null,
      httpRealm: realm,
      username,
      password,
    });
    platform.createDatabase = () => ({
      async queryAsync(sql) {
        if (
          sql.startsWith("SELECT name, sql FROM sqlite_master") ||
          sql.startsWith("SELECT * FROM oidc_tasks")
        )
          return [];
        return [];
      },
      async valueQueryAsync(sql) {
        if (
          sql === "SELECT active_binding_json FROM oidc_meta WHERE singleton=1"
        )
          return JSON.stringify(binding);
        if (sql === "PRAGMA journal_mode=DELETE") return "delete";
        if (sql === "PRAGMA synchronous") return 2;
        return 0;
      },
      async executeTransaction(work) {
        return work();
      },
      async closeDatabase() {},
    });
    let refreshed = 0,
      startupLease;
    const bootstrap = await import(
      moduleUrl(`${engineJs}\n// startup fixture ${failure}`)
    );
    t.after(() => bootstrap.disposeEngine());
    await bootstrap.startEngine(
      () => ({
        async refresh(actual, stored) {
          assert.deepEqual(actual, binding);
          assert.equal(stored.refreshToken, "synthetic-refresh");
          refreshed++;
          return {
            accessToken: "synthetic-access",
            refreshToken: "synthetic-rotated",
            nonce: "synthetic-nonce",
            sub: binding.sub,
          };
        },
        async cancel() {},
      }),
      true,
      (lease) => {
        startupLease = lease;
      },
    );
    const app = bootstrap.engine();
    assert.equal(injected.length, 1);
    assert.equal(refreshed, 1);
    assert.equal(app.session.status, "Ready");
    assert.deepEqual(startupLease.binding, binding);
    assert.equal(
      await readFile(join(unknown, resultName("dual")), "utf8"),
      "unknown residue",
    );
    assert.equal(
      await readFile(join(healthy, "keep.txt"), "utf8"),
      "unknown file",
    );
    if (failure === "root-enumeration")
      assert.equal(await readFile(healthyPdf, "utf8"), "healthy residue");
    else await assert.rejects(readFile(healthyPdf), { code: "ENOENT" });
    if (failure === "directory-removal")
      assert.deepEqual(await readdir(failed), []);
    else assert.equal(await readFile(failedPdf, "utf8"), "failed residue");

    // Keep the real bootstrap, session and queue, using the existing in-memory task fixture for delivery.
    Object.assign(app.store, f.store);
    const { libraryId, ...source } = sourceItem;
    await app.enqueue({
      ...source,
      attachmentPath: "",
      translateMode: "translation",
      translateModel: "fixture-model",
    });
    await f.until(
      "recovered account imported a new PDF",
      () => f.finished.length === 1,
      true,
    );
    assert.deepEqual(
      f.imports.map(({ title, content }) => [title, content]),
      [[resultName("translation"), pdfByKind.translation]],
    );
    if (failure === "directory-removal")
      assert.deepEqual(await readdir(failed), []);
    else assert.equal(await readFile(failedPdf, "utf8"), "failed residue");
    await bootstrap.disposeEngine();
  });
}

for (const [mode, kinds, phase] of [
  ["translation", ["translation"], "submitted"],
  ["dual", ["dual"], "paused"],
  ["all", ["dual", "translation"], undefined],
]) {
  test(`existing ID: ${mode} waits for ok at 100 and imports only its result(s) without creating`, async (t) => {
    const f = await fixture(t, {
      phase,
      kinds,
      wire: report("", 27.15, "translate"),
    });
    await f.app.queue.ready();
    if (phase === "paused")
      await f.app.queue.resume(id, () =>
        assert.fail("not an uncertain delivery"),
      );
    if (!phase) {
      const result = await f.app.adoptLegacy(
        [
          {
            source: "fixture-v1",
            read: () => ({ ...sourceItem, pdfId, translateMode: mode }),
          },
        ],
        f.app.session.capture(),
      );
      assert.equal(result[0].status, "adopted");
    }
    await f.until(
      "initial translation stage",
      () => f.view()?.progress === 27.15,
      true,
    );
    assert.equal(f.view().status, "translating");
    assert.equal(f.view().stage, "translate");
    assert.equal(f.rows.get(id).pdfId, pdfId);

    f.respond(report("", 99.99, "prepare file download"));
    await f.until(
      "downloads not ready",
      () => f.view().progress === 99.99,
      true,
    );
    assert.equal(f.view().stage, "prepare file download");
    f.respond(report(null, 100, null));
    await f.until(
      "null status is not completion",
      () => f.view().progress === 100,
      true,
    );
    assert.equal(f.view().stage, "queued");
    f.respond(report(undefined, 88, "waiting"));
    await f.until(
      "omitted status is not failure",
      () => f.view().progress === 88,
      true,
    );
    assert.deepEqual(f.imports, []);
    assert.equal(
      f.calls.some(({ url }) => url.endsWith("/temp-url")),
      false,
    );
    assert.deepEqual(f.reports, []);

    f.respond(report("ok", 100, "translate"));
    await f.until(
      "delivery finished",
      () => f.finished.length === 1 && f.view().status === "success",
      true,
    );
    assertNoCreate(f);
    assert.deepEqual(
      f.calls
        .filter(({ url }) => url.startsWith("https://files.example/"))
        .map(({ url }) => url),
      kinds.map((kind) => `https://files.example/${kind}`),
    );
    const directories = f.imports.map(({ file }) => dirname(file));
    assert.equal(new Set(directories).size, kinds.length);
    assert.ok(
      directories.every((directory) => dirname(directory) === f.host.downloads),
    );
    assert.deepEqual(
      f.imports.map(
        ({ title, content, file, parentItemID, libraryID, contentType }) => ({
          title,
          content,
          leaf: basename(file),
          parentItemID,
          libraryID,
          contentType,
        }),
      ),
      kinds.map((kind) => ({
        title: resultName(kind),
        content: pdfByKind[kind],
        leaf: resultName(kind),
        parentItemID: 3,
        libraryID: 1,
        contentType: "application/pdf",
      })),
    );
    assert.deepEqual(
      f.finished[0].details.results,
      Object.fromEntries(
        kinds.map((kind, i) => [
          kind,
          { state: "imported", attachmentId: 101 + i },
        ]),
      ),
    );
    assert.deepEqual(
      f.tags,
      kinds.map((_, i) => [101 + i, "BabelDOC_translated"]),
    );
    assert.deepEqual(await readdir(f.host.downloads), []);
    assert.deepEqual(f.reports, []);
  });
}

test("a cleanup failure after import reports the specific warning and leaves the task successful", async (t) => {
  const f = await fixture(t, {
    phase: "submitted",
    wire: report("ok", 100, "done"),
  });
  const remove = globalThis.IOUtils.remove;
  globalThis.IOUtils.remove = async (path, options) => {
    if (path.endsWith(resultName("translation")))
      throw new Error("fixture cleanup failure");
    return remove(path, options);
  };
  await f.app.queue.ready();
  await f.until(
    "delivery finished after cleanup failure",
    () => f.finished.length === 1 && f.view()?.status === "success",
    true,
  );
  assert.equal(f.imports.length, 1);
  assert.deepEqual(f.finished[0].details.results.translation, {
    state: "imported",
    attachmentId: 101,
  });
  assert.deepEqual(f.reports, ["oidc-temporary-cleanup-failed"]);
  assert.equal(
    await readFile(f.imports[0].file, "utf8"),
    pdfByKind.translation,
  );
});

for (const windows of [false, true]) {
  test(`${windows ? "Windows" : "Unix"} directory-only cleanup failure leaves no PDF warning and startup removes the residue`, async (t) => {
    const f = await fixture(t, {
      phase: "submitted",
      windows,
      wire: report("ok", 100, "done"),
    });
    const remove = globalThis.IOUtils.remove;
    let directoryFailures = 0;
    globalThis.IOUtils.remove = async (path, options) => {
      if (dirname(path) === f.host.downloads) {
        directoryFailures++;
        throw new Error("fixture directory removal failure");
      }
      return remove(path, options);
    };
    await f.app.queue.ready();
    await f.until(
      "delivery finished after directory cleanup failure",
      () => f.finished.length === 1 && f.view()?.status === "success",
      true,
    );
    assert.equal(directoryFailures, 1);
    assert.equal(f.imports.length, 1);
    assertNoCreate(f);
    assert.deepEqual(f.reports, []);
    await assert.rejects(readFile(f.imports[0].file), { code: "ENOENT" });
    assert.deepEqual(await readdir(dirname(f.imports[0].file)), []);
    globalThis.IOUtils.remove = remove;
    await f.host.cleanStartupDownloads();
    assert.deepEqual(await readdir(f.host.downloads), []);
  });
}

test("the cleanup warning does not imply import succeeded when import fails beforehand", async (t) => {
  const f = await fixture(t, {
    phase: "submitted",
    wire: report("ok", 100, "done"),
  });
  f.host.withTemporaryFile = async () => {
    throw new Error("fixture pre-import failure");
  };
  const remove = globalThis.IOUtils.remove;
  globalThis.IOUtils.remove = async (path, options) => {
    if (path.endsWith(resultName("translation")))
      throw new Error("fixture cleanup failure");
    return remove(path, options);
  };
  await f.app.queue.ready();
  await f.until(
    "pre-import failure paused",
    () => f.view()?.status === "failed",
    true,
  );
  assert.equal(f.imports.length, 0);
  assert.equal(f.finished.length, 0);
  assert.ok(f.reports.includes("oidc-temporary-cleanup-failed"));
});

for (const [label, wire, status, error] of [
  [
    "Zotero HTTP 422 conversion failure",
    {
      code: -1,
      error: "convert pdf failed, response:fixture",
      errorMessage: "convert pdf failed, response:fixture",
    },
    422,
    "business_rejected",
  ],
  [
    "HTTP 200 progress record missing",
    { code: -2, data: report(null, 0, null).data },
    200,
    "business_rejected",
  ],
  [
    "invalid flat response",
    report("ok", 100, "done").data,
    200,
    "business_rejected",
  ],
  [
    "invalid inner status type",
    report(123, 100, "done"),
    200,
    "business_response_invalid",
  ],
  [
    "unexpected nonempty status retains legacy failure behavior",
    report("invalid-status", 100, "done"),
    200,
    "translation_failed",
  ],
]) {
  test(`${label} pauses its original ID without creating or downloading`, async (t) => {
    const f = await fixture(t, { phase: "submitted", wire, status });
    await f.app.queue.ready();
    await f.until("delivery paused", () => f.view()?.status === "failed");
    assert.equal(f.rows.get(id).pdfId, pdfId);
    assert.equal(f.rows.get(id).phase, "paused");
    assert.equal(f.view().error, error);
    assertNoCreate(f);
    assert.deepEqual(
      f.calls.map(({ url }) => url),
      [`${apiBase}/pdf/${pdfId}/process`],
    );
    assert.deepEqual(f.imports, []);
    assert.deepEqual(f.writes, []);
  });
}

test("host rejects unsafe leaves, out-of-scope cleanup, symlinks, and pre-existing results without touching their targets", async (t) => {
  const f = await fixture(t);
  // Force a per-attempt directory collision so this test checks the rejection path.
  globalThis.crypto.randomUUID = () => id;
  const directory = join(f.host.downloads, id);
  const file = join(directory, resultName("dual"));
  const outside = join(f.root, "unrelated.pdf");
  const write = (leaf) =>
    f.host.writeTemporary(leaf, new Uint8Array([1]), () => {});
  for (const leaf of [
    "",
    ".",
    "..",
    "../unrelated.pdf",
    "sub/file.pdf",
    "sub\\file.pdf",
    "/unrelated.pdf",
    "C:other.pdf",
    "pdf\0.pdf",
  ]) {
    await assert.rejects(write(leaf), /filename_invalid/);
  }
  globalThis.Zotero.isWin = true;
  for (const leaf of [
    "CON.pdf",
    "LPT¹.pdf",
    "name?.pdf",
    "name.pdf.",
    "name.pdf ",
  ])
    await assert.rejects(write(leaf), /filename_invalid/);
  globalThis.Zotero.isWin = false;
  assert.deepEqual(await readdir(f.host.downloads), []);

  await writeFile(outside, "preserve me");
  await assert.rejects(
    f.host.removeTemporary(outside),
    /temporary_path_invalid/,
  );
  await symlink(f.root, directory, "dir");
  await assert.rejects(write(resultName("dual")), /temporary_path_invalid/);
  await unlink(directory);
  await mkdir(directory);
  await symlink(outside, file, "file");
  await assert.rejects(write(resultName("dual")), { code: "EEXIST" });
  await assert.rejects(f.host.removeTemporary(file), /temporary_path_invalid/);
  await unlink(file);
  await writeFile(file, "pre-existing result");
  await assert.rejects(write(resultName("dual")), { code: "EEXIST" });
  assert.equal(await readFile(file, "utf8"), "pre-existing result");
  await unlink(file);
  await rmdir(directory);
  await rmdir(f.host.downloads);
  await symlink(f.root, f.host.downloads, "dir");
  await assert.rejects(write(resultName("dual")), /temporary_path_invalid/);
  await unlink(f.host.downloads);
  await rmdir(f.host.root);
  await symlink(f.root, f.host.root, "dir");
  await assert.rejects(write(resultName("dual")), /temporary_path_invalid/);
  await unlink(f.host.root);
  assert.equal(await readFile(outside, "utf8"), "preserve me");
  assert.deepEqual(f.writes, []);
});

function windowsPathFixture(t) {
  // Model Windows path/attribute answers without using real Windows files.
  const drive = "C:\\";
  const profileParent = win32.join(drive, "fixture");
  const data = win32.join(profileParent, "Data");
  const root = win32.join(data, "immersivetranslate");
  const downloads = win32.join(root, "oidc-downloads");
  const prefixes = [drive, profileParent, data, root, downloads];
  const entries = new Map(prefixes.map((path) => [path, "directory"]));
  const inspections = [],
    operations = [];
  let opened = 0,
    closed = 0;
  const platform = {
    loginManager: {},
    isSymlink(path) {
      operations.push(["isSymlink", path]);
      return false;
    },
    openWindowsPathProbe() {
      opened++;
      return {
        type(path) {
          inspections.push(path);
          return entries.get(path) ?? "missing";
        },
        close() {
          closed++;
        },
      };
    },
    createDatabase(path) {
      operations.push(["database", path]);
      return { path };
    },
  };
  const restore = useGlobals({
    Zotero: { isWin: true, DataDirectory: { dir: data } },
    PathUtils: {
      join: win32.join,
      filename: win32.basename,
      isAbsolute: win32.isAbsolute,
      parent(path) {
        if (path === "C:" || path === drive) return null;
        const parent = win32.dirname(path);
        return parent === drive ? "C:" : parent;
      },
    },
    IOUtils: {
      async getChildren(path) {
        operations.push(["enumerate", path]);
        return [...entries.keys()].filter(
          (child) => child !== path && win32.dirname(child) === path,
        );
      },
      async remove(path, options) {
        operations.push(["remove", path, options]);
        entries.delete(path);
      },
      async stat(path) {
        operations.push(["stat", path]);
        return { type: "directory" };
      },
      async makeDirectory(path, options) {
        operations.push(["mkdir", path, options]);
        assert.equal(options.createAncestors, false);
        assert.equal(options.ignoreExisting, false);
        assert.equal(entries.get(win32.dirname(path)), "directory");
        assert.ok(!entries.has(path));
        entries.set(path, "directory");
      },
      async write(path, bytes, options) {
        operations.push(["write", path, options]);
        assert.equal(options.mode, "create");
        assert.equal(entries.get(win32.dirname(path)), "directory");
        assert.ok(!entries.has(path));
        entries.set(path, "regular");
      },
    },
    oidcHostPlatform: platform,
    crypto: { randomUUID: () => id },
  });
  t.after(restore);
  return {
    host: new OidcHostAdapter(),
    data,
    root,
    prefixes,
    downloads,
    entries,
    inspections,
    operations,
    platform,
    probeCounts: () => [opened, closed],
  };
}

test("Windows initialization creates only a provably missing plugin root and checks SQLite entry types", async (t) => {
  const f = windowsPathFixture(t);
  const database = win32.join(f.root, "oidc-v1.sqlite");
  const beforeRoot = f.prefixes.slice(0, -2);
  for (const [index, path] of beforeRoot.entries()) {
    for (const type of ["missing", "regular", "uninspectable"]) {
      f.entries.set(path, type);
      await assert.rejects(f.host.database(), /temporary_path_invalid/);
      assert.deepEqual(f.inspections.splice(0), beforeRoot.slice(0, index + 1));
      assert.deepEqual(f.operations, []);
    }
    f.entries.set(path, "directory");
  }
  for (const path of [
    f.root,
    database,
    `${database}-journal`,
    `${database}-wal`,
    `${database}-shm`,
  ]) {
    f.entries.set(path, "uninspectable");
    await assert.rejects(f.host.database(), /temporary_path_invalid/);
    assert.equal(f.inspections.at(-1), path);
    assert.deepEqual(f.operations, []);
    f.entries.delete(path);
    f.entries.set(f.root, "directory");
  }
  f.entries.delete(f.root);
  f.entries.delete(f.downloads);
  assert.equal((await f.host.database()).path, database);
  assert.deepEqual(
    f.operations.map(([kind, path]) => [kind, path]),
    [
      ["mkdir", f.root],
      ["database", database],
    ],
  );
});

test("Windows download creation proves directory prefixes before touching the next component", async (t) => {
  const f = windowsPathFixture(t);
  const directory = win32.join(f.downloads, id);
  const write = () =>
    f.host.writeTemporary(resultName("dual"), new Uint8Array([1]), () => {});
  for (const [index, path] of [...f.prefixes, directory].entries()) {
    for (const type of ["regular", "uninspectable"]) {
      f.entries.set(path, type);
      await assert.rejects(write(), /temporary_path_invalid/);
      assert.deepEqual(
        [...new Set(f.inspections.splice(0))],
        [...f.prefixes, directory].slice(0, index + 1),
      );
      assert.deepEqual(f.operations, []);
    }
    f.entries.set(path, "directory");
  }
  f.entries.delete(directory);
  f.entries.delete(f.downloads);
  const path = await write();
  assert.equal(path, win32.join(directory, resultName("dual")));
  assert.deepEqual(
    f.operations.map(([kind, path]) => [kind, path]),
    [
      ["mkdir", f.downloads],
      ["mkdir", directory],
      ["write", path],
    ],
  );
});

test("Windows import and removal fail closed on unverified parents or PDF types", async (t) => {
  const f = windowsPathFixture(t);
  const directory = win32.join(f.downloads, id);
  const path = win32.join(directory, resultName("dual"));
  f.entries.set(directory, "directory");
  f.entries.set(path, "regular");
  const inspectThenImport = () =>
    f.host.withTemporaryFile(path, async () => {
      f.operations.push(["import", path]);
    });
  const components = [...f.prefixes, directory, path];
  for (const [index, entry] of components.entries()) {
    const plainType = f.entries.get(entry);
    for (const type of [
      "uninspectable",
      plainType === "directory" ? "regular" : "directory",
    ]) {
      f.entries.set(entry, type);
      for (const action of [
        inspectThenImport,
        () => f.host.removeTemporary(path),
      ]) {
        await assert.rejects(action(), /temporary_path_invalid/);
        assert.deepEqual(
          f.inspections.splice(0),
          components.slice(0, index + 1),
        );
        assert.deepEqual(f.operations, []);
      }
    }
    f.entries.set(entry, plainType);
  }
  await inspectThenImport();
  await f.host.removeTemporary(path);
  assert.deepEqual(
    f.operations.map(([kind, path]) => [kind, path]),
    [
      ["import", path],
      ["remove", path],
      ["enumerate", directory],
      ["remove", directory],
    ],
  );
  await assert.rejects(inspectThenImport(), /temporary_path_invalid/);
  await f.host.removeTemporary(path);
  assert.equal(f.operations.length, 4);
});

test("Windows startup does not enumerate or delete through an unverified cache ancestor", async (t) => {
  const f = windowsPathFixture(t);
  const residue = win32.join(f.downloads, id, resultName("dual"));
  f.entries.set(residue, "regular");
  for (const [index, path] of f.prefixes.entries()) {
    f.entries.set(path, "uninspectable");
    await f.host.cleanStartupDownloads();
    assert.deepEqual(f.inspections.splice(0), f.prefixes.slice(0, index + 1));
    assert.deepEqual(f.operations, []);
    assert.equal(f.entries.get(residue), "regular");
    f.entries.set(path, "directory");
  }
  assert.deepEqual(f.probeCounts(), [f.prefixes.length, f.prefixes.length]);
});

test("Windows startup closes an acquired probe on failure and skips an unavailable probe", async (t) => {
  const f = windowsPathFixture(t);
  const open = f.platform.openWindowsPathProbe;
  f.platform.openWindowsPathProbe = () => ({
    ...open(),
    type() {
      throw new Error("fixture probe failed");
    },
  });
  await f.host.cleanStartupDownloads();
  assert.deepEqual(f.probeCounts(), [1, 1]);
  for (const unavailable of [
    undefined,
    () => undefined,
    () => {
      throw new Error("fixture bridge unavailable");
    },
  ]) {
    f.platform.openWindowsPathProbe = unavailable;
    await f.host.cleanStartupDownloads();
  }
  assert.deepEqual(f.operations, []);
});

test("Windows startup reclaims known plain residues without touching unverified entries", async (t) => {
  const f = windowsPathFixture(t);
  const task = (value) => win32.join(f.downloads, id.replace(/^1/, value));
  const finished = task("1"),
    mixed = task("2"),
    unverified = task("3");
  const finishedPdf = win32.join(finished, resultName("dual"));
  const mixedPdf = win32.join(mixed, resultName("translation"));
  const unverifiedPdf = win32.join(mixed, "unverified_dual.pdf");
  const nested = win32.join(mixed, "nested_translation.pdf");
  const unknown = win32.join(mixed, "keep.txt");
  const unverifiedChild = win32.join(unverified, resultName("dual"));
  const other = win32.join(f.downloads, "not-a-task");
  for (const [path, type] of [
    [finished, "directory"],
    [finishedPdf, "regular"],
    [mixed, "directory"],
    [mixedPdf, "regular"],
    [unverifiedPdf, "uninspectable"],
    [nested, "directory"],
    [unknown, "regular"],
    [unverified, "uninspectable"],
    [unverifiedChild, "regular"],
    [other, "directory"],
  ])
    f.entries.set(path, type);

  await f.host.cleanStartupDownloads();
  assert.deepEqual(
    [...new Set(f.inspections)],
    [
      ...f.prefixes,
      finished,
      finishedPdf,
      mixed,
      mixedPdf,
      unverifiedPdf,
      nested,
      unverified,
    ],
  );
  assert.deepEqual(
    f.operations
      .filter(([kind]) => kind === "enumerate")
      .map(([, path]) => path),
    [f.downloads, finished, finished, mixed, mixed],
  );
  assert.deepEqual(
    f.operations.filter(([kind]) => kind !== "enumerate"),
    [
      ["remove", finishedPdf, { recursive: false }],
      ["remove", finished, { recursive: false, ignoreAbsent: true }],
      ["remove", mixedPdf, { recursive: false }],
    ],
  );
  assert.deepEqual(
    [...f.entries.keys()],
    [
      ...f.prefixes,
      mixed,
      unverifiedPdf,
      nested,
      unknown,
      unverified,
      unverifiedChild,
      other,
    ],
  );
  assert.deepEqual(f.probeCounts(), [1, 1]);
});

test("Windows download rolls back a partial write and retries on first hot run without a startup scan", async (t) => {
  const f = await fixture(t, { windows: true, hot: true });
  await assert.rejects(stat(f.host.downloads), { code: "ENOENT" });
  const io = globalThis.IOUtils;
  const write = io.write;
  const interrupted = new Error("fixture partial write");
  io.write = async (path, bytes, options) => {
    await write(path, bytes.subarray(0, 1), options);
    throw interrupted;
  };
  await assert.rejects(
    f.host.writeTemporary(resultName("dual"), new Uint8Array([1, 2]), () => {}),
    (error) => error === interrupted,
  );
  assert.deepEqual(await readdir(f.host.downloads), []);
  io.write = write;
  const path = await f.host.writeTemporary(
    resultName("dual"),
    new Uint8Array([1]),
    () => {},
  );
  assert.deepEqual(await readFile(path), Buffer.from([1]));
  await f.host.removeTemporary(path);
  assert.deepEqual(await readdir(f.host.downloads), []);
});

test("Windows partial-write rollback leaves files alone when their parent cannot be proved", async (t) => {
  const f = await fixture(t, { windows: true, hot: true });
  const io = globalThis.IOUtils;
  const write = io.write;
  const interrupted = new Error("fixture partial write");
  io.write = async (path, bytes, options) => {
    await write(path, bytes.subarray(0, 1), options);
    f.windowsTypes.set(dirname(path), "uninspectable");
    throw interrupted;
  };
  const cleanup = [];
  io.getChildren = async (path) => {
    cleanup.push(["enumerate", path]);
    return [];
  };
  io.remove = async (path) => {
    cleanup.push(["remove", path]);
  };
  await assert.rejects(
    f.host.writeTemporary(resultName("dual"), new Uint8Array([1, 2]), () => {}),
    (error) => error === interrupted,
  );
  assert.deepEqual(cleanup, []);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(await readFile(f.writes[0]), Buffer.from([1]));
});

test("concurrent Windows deliveries may share a newly created cache but not an attempt directory", async (t) => {
  const f = await fixture(t, { windows: true, hot: true });
  const paths = await Promise.all(
    [1, 2].map((byte) =>
      f.host.writeTemporary(
        resultName("dual"),
        new Uint8Array([byte]),
        () => {},
      ),
    ),
  );
  assert.notEqual(dirname(paths[0]), dirname(paths[1]));
  assert.deepEqual(await Promise.all(paths.map((path) => readFile(path))), [
    Buffer.from([1]),
    Buffer.from([2]),
  ]);
  await Promise.all(paths.map((path) => f.host.removeTemporary(path)));
  assert.deepEqual(await readdir(f.host.downloads), []);
});

test("first hot Windows delivery imports and removes a verified PDF without scanning historical entries", async (t) => {
  const f = await fixture(t, {
    windows: true,
    hot: true,
    phase: "submitted",
    wire: report("ok", 100, "done"),
  });
  const enumerate = globalThis.IOUtils.getChildren;
  const enumerated = [];
  globalThis.IOUtils.getChildren = (...args) => {
    enumerated.push(args[0]);
    return enumerate(...args);
  };
  await assert.rejects(stat(f.host.downloads), { code: "ENOENT" });
  await f.app.queue.ready();
  await f.until("hot delivery finished", () => f.view()?.status === "success");
  assert.deepEqual(
    f.imports.map(({ content }) => content),
    [pdfByKind.translation],
  );
  assert.deepEqual(enumerated, [dirname(f.imports[0].file)]);
  assert.deepEqual(await readdir(f.host.downloads), []);
});

test("an unverified Windows PDF is not imported and can resume on its original ID without duplicate confirmation", async (t) => {
  const f = await fixture(t, {
    windows: true,
    hot: true,
    phase: "submitted",
    kinds: ["dual", "translation"],
    wire: report("ok", 100, "done"),
  });
  const dual = { state: "imported", attachmentId: 99 };
  f.rows.get(id).details.results.dual = dual;
  const write = globalThis.IOUtils.write;
  globalThis.IOUtils.write = async (path, bytes, options) => {
    await write(path, bytes, options);
    f.windowsTypes.set(path, "uninspectable");
  };
  await f.app.queue.ready();
  await f.until(
    "unverified import paused",
    () => f.view()?.status === "failed",
  );
  assert.deepEqual(f.imports, []);
  assert.equal(f.writes.length, 1);
  assert.equal(await readFile(f.writes[0], "utf8"), pdfByKind.translation);
  assert.equal(f.rows.get(id).pdfId, pdfId);
  assert.equal(f.rows.get(id).details.error, "temporary_path_invalid");
  assert.deepEqual(f.rows.get(id).details.results, {
    dual,
    translation: { state: "notStarted" },
  });

  globalThis.IOUtils.write = write;
  await Promise.all([
    f.app.queue.resume(id, () =>
      assert.fail("no previous import to duplicate"),
    ),
    f.until(
      "resumed delivery finished",
      () => f.view()?.status === "success",
      true,
    ),
  ]);
  assertNoCreate(f);
  assert.deepEqual(
    f.imports.map(({ content }) => content),
    [pdfByKind.translation],
  );
  assert.equal(f.finished[0].pdfId, pdfId);
  assert.deepEqual(f.finished[0].details.results, {
    dual,
    translation: { state: "imported", attachmentId: 101 },
  });
});

test("an error from native import still requires confirmation of a possible duplicate", async (t) => {
  const f = await fixture(t, {
    windows: true,
    hot: true,
    phase: "submitted",
    wire: report("ok", 100, "done"),
  });
  let invoked = 0;
  globalThis.Zotero.Attachments.importFromFile = async () => {
    invoked++;
    throw new Error("fixture native import error");
  };
  await f.app.queue.ready();
  await f.until("uncertain import paused", () => f.view()?.status === "failed");
  assert.equal(invoked, 1);
  assert.equal(f.rows.get(id).pdfId, pdfId);
  assert.deepEqual(f.rows.get(id).details.results.translation, {
    state: "deliveryUnknown",
  });
  let confirmations = 0;
  await f.app.queue.resume(id, () => {
    confirmations++;
    return false;
  });
  assert.equal(confirmations, 1);
  assert.equal(invoked, 1);
});

test("a failed storage write does not publish an unconfirmed reset of the import checkpoint", async (t) => {
  const f = await fixture(t, {
    windows: true,
    hot: true,
    phase: "submitted",
    wire: report("ok", 100, "done"),
  });
  const write = globalThis.IOUtils.write;
  globalThis.IOUtils.write = async (path, bytes, options) => {
    await write(path, bytes, options);
    f.windowsTypes.set(path, "uninspectable");
  };
  const save = f.store.save;
  f.store.save = (task, valid) => {
    if (task.phase === "paused")
      throw new Error("fixture paused checkpoint write failure");
    return save(task, valid);
  };
  await f.app.queue.ready();
  await f.until("failed checkpoint write", () => f.view()?.status === "failed");
  assert.deepEqual(f.imports, []);
  assert.deepEqual(f.rows.get(id).details.results.translation, {
    state: "importPending",
  });
  let confirmations = 0;
  await f.app.queue.resume(id, () => {
    confirmations++;
    return false;
  });
  assert.equal(confirmations, 1);
});

test("temporary output cleans both lease failures and partial writes, then retries the same filename", async (t) => {
  const f = await fixture(t);
  const filename = resultName("dual");
  const bytes = new Uint8Array([1, 2]);
  const stale = new Error("fixture lease became stale");
  for (const invalidAt of [2, 3]) {
    let checks = 0;
    await assert.rejects(
      f.host.writeTemporary(filename, bytes, () => {
        if (++checks === invalidAt) throw stale;
      }),
      (error) => error === stale,
    );
    assert.deepEqual(await readdir(f.host.downloads), []);
  }

  const writeError = new Error("fixture partial write");
  const io = globalThis.IOUtils;
  const regularWrite = io.write;
  io.write = async (path, data, options) => {
    await regularWrite(path, data.subarray(0, 1), options);
    throw writeError;
  };
  await assert.rejects(
    f.host.writeTemporary(filename, bytes, () => {}),
    (error) => error === writeError,
  );
  assert.deepEqual(await readdir(f.host.downloads), []);

  const regularRemove = io.remove;
  const cleanupError = new Error("fixture cleanup failure");
  io.remove = async () => {
    throw cleanupError;
  };
  await assert.rejects(
    f.host.writeTemporary(filename, bytes, () => {}),
    (error) => error === writeError,
  );
  const [leftover] = await readdir(f.host.downloads);
  assert.ok(leftover);
  io.remove = regularRemove;
  io.write = regularWrite;

  const path = await f.host.writeTemporary(filename, bytes, () => {});
  assert.notEqual(basename(dirname(path)), leftover);
  assert.deepEqual(await readFile(path), Buffer.from(bytes));
  await f.host.removeTemporary(path);
  await f.host.removeTemporary(path);
  assert.deepEqual(await readdir(f.host.downloads), [leftover]);
  await f.host.cleanStartupDownloads();
  assert.deepEqual(await readdir(f.host.downloads), []);
});

for (const windows of [false, true]) {
  test(`${windows ? "Windows" : "Unix"} exclusive-open collision does not delete a file the attempt did not create`, async (t) => {
    const f = await fixture(t, { windows });
    const file = join(f.host.downloads, id, resultName("dual"));
    const io = globalThis.IOUtils,
      write = io.write;
    io.write = (path, data, options) => {
      io.write = write;
      assert.equal(path, file);
      writeFileSync(file, "not owned by the attempt", { flag: "wx" });
      return write(path, data, options);
    };
    await assert.rejects(
      f.host.writeTemporary(resultName("dual"), new Uint8Array([1]), () => {}),
      { name: "NoModificationAllowedError" },
    );
    assert.equal(await readFile(file, "utf8"), "not owned by the attempt");

    const retry = await f.host.writeTemporary(
      resultName("dual"),
      new Uint8Array([2]),
      () => {},
    );
    assert.notEqual(retry, file);
    assert.equal(basename(retry), basename(file));
    assert.equal(await readFile(file, "utf8"), "not owned by the attempt");
  });
}

test("clearing while uploading keeps the in-flight model until create and prunes finished/paused models", async (t) => {
  const f = await fixture(t, {
    fresh: true,
    wire: report("ok", 100, "translate"),
  });
  const secondAttachmentId = sourceItem.attachmentId + 1;
  const originalItemsGet = globalThis.Zotero.Items.get;
  globalThis.Zotero.Items.get = (item) =>
    item === secondAttachmentId
      ? originalItemsGet(sourceItem.attachmentId)
      : originalItemsGet(item);
  const pausedByClear = [];
  f.store.hide = async (ids, pauseIds, valid) => {
    valid();
    pausedByClear.push(...pauseIds);
    for (const taskId of ids) {
      const row = f.rows.get(taskId);
      if (row) row.details.hidden = true;
    }
    for (const taskId of pauseIds) {
      const row = f.rows.get(taskId);
      if (row && row.phase === "preparing") row.phase = "paused";
    }
  };
  let uploadStarted;
  const uploadInFlight = new Promise((resolve) => {
    uploadStarted = resolve;
  });
  let releaseUpload;
  const uploadGate = new Promise((resolve) => {
    releaseUpload = resolve;
  });
  t.after(() => releaseUpload?.());
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init.method === "PUT" && url === uploadUrl) {
      uploadStarted();
      await uploadGate;
    }
    return originalFetch(url, init);
  };

  const { libraryId, ...source } = sourceItem;
  await f.app.queue.ready();
  await f.app.enqueue({
    ...source,
    attachmentPath: "",
    translateMode: "translation",
    translateModel: "fixture-model",
  });
  await f.app.enqueue({
    ...source,
    attachmentId: secondAttachmentId,
    attachmentFilename: "queued.pdf",
    attachmentPath: "",
    translateMode: "translation",
    translateModel: "queued-model",
  });
  await uploadInFlight;
  const secondId = [...f.rows.keys()].find((taskId) => taskId !== id);
  assert.ok(secondId);

  await f.app.queue.clear();
  assert.equal(f.rows.get(id)?.details.hidden, true);
  assert.equal(f.rows.get(id)?.phase, "preparing");
  assert.deepEqual(pausedByClear, [secondId]);
  assert.equal(f.rows.get(secondId)?.phase, "paused");
  assert.equal(f.view(), undefined);

  releaseUpload();
  await f.until(
    "in-flight hidden task created and finished delivery",
    () => f.finished.length === 1 && f.imports.length === 1,
    true,
  );
  const creates = f.calls.filter(
    ({ url, init }) =>
      init.method === "POST" && url === `${apiBase}/backend-babel-pdf`,
  );
  assert.equal(creates.length, 1);
  assert.equal(JSON.parse(creates[0].init.body).requestModel, "fixture-model");
  assert.deepEqual(f.reports, []);
  assert.equal(f.app.models.size, 0);

  f.app.models.set("stale-after-logout", "legacy-model");
  f.app.session.status = "NeedsLogin";
  f.app.session.onChanged();
  assert.equal(f.app.models.size, 0);
});
