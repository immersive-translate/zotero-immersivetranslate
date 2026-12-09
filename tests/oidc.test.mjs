import test from "node:test";
import assert from "node:assert/strict";
import { sourceModule } from "./load-typescript.mjs";
import { readFile } from "node:fs/promises";
import ts from "typescript";
const { OidcTaskQueue } = await import(await sourceModule("task-queue"));
const { OidcError } = await import(await sourceModule("types"));
const { CreateTokenRejected, ZoteroApiClient } = await import(
  await sourceModule("api-client")
);
const { OidcSessionOwner } = await import(await sourceModule("session-owner"));
const { OidcCredentialStore, credentialRealm } = await import(
  await sourceModule("credential-store")
);
const binding = {
  environment: "test",
  issuer: "https://issuer.example/oidc",
  clientId: "fixture",
  sub: "account-A",
};
const details = () => ({
  attachmentId: 7,
  parentItemId: 3,
  libraryId: 1,
  attachmentFilename: "original.pdf",
  targetLanguage: "zh-CN",
  results: {
    dual: { state: "notStarted" },
    translation: { state: "notStarted" },
  },
  hidden: false,
  error: null,
});
const checkpoint = (phase, pdfId = null) => ({
  id: "old",
  owner: binding,
  phase,
  pdfId,
  legacySource: null,
  details: details(),
});
const copy = (value) => structuredClone(value);
const gate = () => {
  // Firefox115 is the production target; the fixtures mirror its Promise API.
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const turn = () => new Promise((resolve) => setImmediate(resolve));
function before(events, first, second) {
  assert.ok(events.includes(first), `missing ${first}`);
  assert.ok(events.includes(second), `missing ${second}`);
  assert.ok(
    events.indexOf(first) < events.indexOf(second),
    `${first} must precede ${second}`,
  );
}
function queueFixture(initial = [], overrides = {}) {
  const rows = new Map(initial.map((row) => [row.id, copy(row)]));
  const events = [];
  let visible = [];
  let nextId = 0;
  let generation = 1;
  const controller = new AbortController();
  const delays = [];
  const session = {
    capture() {
      if (!generation) throw new OidcError("login_required");
      return { generation, binding, signal: controller.signal };
    },
    assert(lease) {
      if (lease.generation !== generation || controller.signal.aborted)
        throw new OidcError("stale_session");
    },
  };
  let writes = Promise.resolve();
  function serial(work) {
    const result = writes.then(work);
    writes = result.catch(() => undefined);
    return result;
  }
  const store = {
    async page(owner, after) {
      await overrides.beforePage?.();
      return [...rows.values()]
        .filter(
          (row) =>
            row.id > after &&
            row.owner.environment === owner.environment &&
            row.owner.issuer === owner.issuer &&
            row.owner.sub === owner.sub,
        )
        .map(copy);
    },
    save(task, valid, insert) {
      return serial(async () => {
        valid();
        await overrides.beforeSave?.(task);
        valid();
        if (
          insert &&
          task.legacySource &&
          [...rows.values()].some(
            (row) => row.legacySource === task.legacySource,
          )
        )
          return false;
        rows.set(task.id, copy(task));
        events.push(
          `commit:${task.phase}:${Object.values(task.details.results)
            .map((r) => r.state)
            .join("/")}`,
        );
        return true;
      });
    },
    hide(ids, paused, valid) {
      return serial(async () => {
        valid();
        await overrides.beforeHide?.();
        for (const id of ids) {
          const row = rows.get(id);
          if (!row) continue;
          row.details.hidden = true;
          if (paused.includes(id)) row.phase = "paused";
        }
        events.push("clear-commit");
      });
    },
    finish(task, abandoned, valid) {
      return serial(async () => {
        valid();
        await overrides.beforeFinish?.(task, abandoned);
        valid();
        if (task.legacySource)
          rows.set(task.id, {
            ...copy(task),
            phase: abandoned ? "legacyAbandoned" : "legacyCompleted",
            details: null,
          });
        else rows.delete(task.id);
        events.push(abandoned ? "abandon-commit" : "finish-commit");
      });
    },
    retryStorage() {
      return serial(async () => {
        events.push("storage-retry");
      });
    },
  };
  const operations = {
    id: () => `new-${++nextId}`,
    async prepare(task) {
      events.push(`prepare:${task.id}`);
      await overrides.prepare?.(task);
      return { objectKey: "fixture" };
    },
    async create() {
      events.push("create");
      if (overrides.create) return overrides.create();
      return "pdf-1";
    },
    async progress(pdfId) {
      events.push(`progress:${pdfId}`);
      if (overrides.progress) return overrides.progress(pdfId);
      return { status: "ok", overall_progress: 100, currentStageName: "done" };
    },
    async download(task, kind) {
      events.push(`download:${kind}`);
      if (overrides.download) return overrides.download(task, kind);
      return `/${kind}.pdf`;
    },
    async import(task, path) {
      events.push(`import:${path}`);
      if (overrides.import) return overrides.import(task, path);
      return path.includes("dual") ? 101 : 102;
    },
    async postprocess(id) {
      events.push(`postprocess:${id}`);
    },
    async cleanup(path) {
      events.push(`cleanup:${path}`);
    },
    project(tasks, ...projection) {
      visible = copy(tasks);
      overrides.project?.(tasks, ...projection);
    },
    report(code) {
      events.push(`report:${code}`);
    },
    delay(ms) {
      events.push(`delay:${ms}`);
      const pending = gate();
      delays.push(pending);
      return pending.promise;
    },
  };
  const queue = new OidcTaskQueue(store, session, operations);
  return {
    queue,
    rows,
    events,
    session,
    get visible() {
      return visible;
    },
    invalidate() {
      generation++;
      controller.abort();
      queue.changed();
    },
    async advanceDelay(index) {
      for (const [i, delay] of delays.entries())
        if (index === undefined || index === i) delay.resolve();
      await turn();
    },
    async finish() {
      const disposal = queue.dispose();
      for (const delay of delays) delay.resolve();
      await turn();
      for (const delay of delays) delay.resolve();
      await disposal;
    },
  };
}

test("create is sent only after submitting commit; dual results have separate durable import barriers", async () => {
  const f = queueFixture();
  await f.queue.ready();
  await f.queue.enqueue(details());
  await turn();
  before(f.events, "commit:submitting:notStarted/notStarted", "create");
  before(
    f.events,
    "commit:awaitingDelivery:importPending/notStarted",
    "import:/dual.pdf",
  );
  before(
    f.events,
    "commit:awaitingDelivery:imported/notStarted",
    "postprocess:101",
  );
  before(
    f.events,
    "commit:awaitingDelivery:imported/importPending",
    "import:/translation.pdf",
  );
  assert.ok(f.events.includes("finish-commit"));
  assert.equal(f.rows.has("new-1"), false);
  assert.deepEqual(f.visible[0].details.results, {
    dual: { state: "imported", attachmentId: 101 },
    translation: { state: "imported", attachmentId: 102 },
  });
  await f.finish();
});

test("failed submitting commit never dispatches a charged create", async () => {
  const f = queueFixture([], {
    beforeSave(task) {
      if (task.phase === "submitting") throw new OidcError("state_full");
    },
  });
  await f.queue.ready();
  await f.queue.enqueue(details());
  await turn();
  assert.equal(f.events.includes("create"), false);
  assert.equal(f.rows.get("new-1").phase, "paused");
  await f.finish();
});

test("lost create response is submissionUnknown, visible, and is never automatically resent", async () => {
  const f = queueFixture([], {
    create() {
      throw new OidcError("business_response_unknown");
    },
  });
  await f.queue.ready();
  await f.queue.enqueue(details());
  await turn();
  await f.queue.clear();
  assert.equal(f.rows.get("new-1").phase, "submissionUnknown");
  assert.equal(f.rows.get("new-1").details.hidden, false);
  assert.deepEqual(
    f.events.filter((event) => event === "create"),
    ["create"],
  );
  await f.finish();
});

test("restart submitting and preparing never upload/create; importPending requires explicit confirmation", async () => {
  const pending = checkpoint("awaitingDelivery", "old-pdf");
  pending.id = "pending";
  pending.details.results.dual = { state: "importPending" };
  const preparing = checkpoint("preparing");
  preparing.id = "preparing";
  const f = queueFixture([checkpoint("submitting"), pending, preparing]);
  await f.queue.ready();
  await turn();
  assert.equal(f.rows.get("old").phase, "submissionUnknown");
  assert.equal(
    f.rows.get("pending").details.results.dual.state,
    "deliveryUnknown",
  );
  assert.equal(f.rows.get("preparing").phase, "paused");
  assert.equal(f.events.includes("create"), false);
  await f.queue.resume("pending", () => false);
  assert.equal(f.events.includes("import:/dual.pdf"), false);
  await f.finish();
});

test("known PDF resumes only unconfirmed result and does not automatically reopen imported result", async () => {
  const task = checkpoint("submitted", "existing-pdf");
  task.details.results.dual = { state: "imported", attachmentId: 88 };
  const f = queueFixture([task]);
  await f.queue.ready();
  await turn();
  assert.equal(f.events.includes("create"), false);
  assert.equal(f.events.includes("download:dual"), false);
  assert.equal(f.events.includes("postprocess:88"), false);
  assert.ok(f.events.includes("import:/translation.pdf"));
  await f.finish();
});

test("cancel wins before insertion await completes; dispatch wins once preparation starts", async () => {
  const saveGate = gate();
  const f = queueFixture([], {
    beforeSave(task) {
      if (task.phase === "preparing") return saveGate.promise;
    },
  });
  await f.queue.ready();
  const enqueue = f.queue.enqueue(details());
  const cancel = f.queue.cancel("new-1");
  saveGate.resolve();
  await enqueue;
  assert.equal(await cancel, true);
  await turn();
  assert.equal(f.events.includes("prepare:new-1"), false);
  assert.equal(f.rows.get("new-1").phase, "paused");
  await f.finish();
  const preparation = gate();
  const g = queueFixture([], {
    prepare() {
      return preparation.promise;
    },
  });
  await g.queue.ready();
  await g.queue.enqueue(details());
  assert.equal(await g.queue.cancel("new-1"), false);
  preparation.reject(new OidcError("fixture_pause"));
  await turn();
  await g.finish();
});

test("task list shows a dispatch claim as uploading before preparation IO, while pending work stays queued", async () => {
  const stub = `export class OidcSessionOwner {} export class ZoteroApiClient {} export class OidcHostAdapter {} export class OidcStateStore {}
    export class OidcTaskQueue { constructor(store, session, operations) { globalThis.__projection = operations.project; } }
    export class OidcError extends Error {} export const classification = () => "", detailsFrom = () => ({});
    export const getPref = () => false, showDialog = () => {}, getString = key => key, warnSlowDownload = () => {};
    export const releaseConfiguration = () => ({});`;
  const stubUrl = `data:text/javascript;base64,${Buffer.from(stub).toString("base64")}`;
  const source = await readFile(
    new URL("../src/modules/oidc/engine.ts", import.meta.url),
    "utf8",
  );
  let output = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  }).outputText;
  const accountPaneUrl = await sourceModule("account-pane");
  output = output.replace(
    /from "([^"]+)"/g,
    (_, path) =>
      `from "${path === "./account-pane" ? accountPaneUrl : stubUrl}"`,
  );
  const { OidcEngine } = await import(
    `data:text/javascript;base64,${Buffer.from(output).toString("base64")}`
  );
  const previousAddon = globalThis.addon,
    previousZotero = globalThis.Zotero;
  globalThis.addon = {
    data: { task: { translationTaskList: [] }, prefsWindows: new Map() },
  };
  globalThis.Zotero = {
    Items: {
      get(id) {
        if (id === 404) throw new Error("parent not loaded");
        return { getField: () => "title" };
      },
    },
  };
  const preparation = gate();
  try {
    new OidcEngine(
      { credentials: {} },
      {},
      {
        environment: "test",
        issuer: binding.issuer,
        clientId: binding.clientId,
      },
      {},
    );
    const project = globalThis.__projection;
    const f = queueFixture([], {
      project,
      prepare() {
        assert.equal(
          addon.data.task.translationTaskList[0].status,
          "uploading",
        );
        return preparation.promise;
      },
    });
    await f.queue.ready();
    await f.queue.enqueue(details());
    await f.queue.enqueue({ ...details(), attachmentId: 8, parentItemId: 404 });
    assert.equal(
      addon.data.task.translationTaskList[1].parentItemTitle,
      undefined,
    );
    assert.deepEqual(
      addon.data.task.translationTaskList.map((task) => task.status),
      ["uploading", "queued"],
    );
    assert.equal(f.rows.get("new-1").phase, "preparing");
    assert.equal(await f.queue.cancel("new-1"), false);
    assert.equal(await f.queue.cancel("new-2"), true);
    assert.deepEqual(
      addon.data.task.translationTaskList.map((task) => task.status),
      ["uploading", "canceled"],
    );
    preparation.reject(new OidcError("fixture_pause"));
    await turn();
    assert.deepEqual(
      addon.data.task.translationTaskList.map((task) => task.status),
      ["failed", "canceled"],
    );
    f.invalidate();
    assert.deepEqual(addon.data.task.translationTaskList, []);
    await f.finish();
    const creation = gate();
    const g = queueFixture([], { project, create: () => creation.promise });
    await g.queue.ready();
    await g.queue.enqueue(details());
    await turn();
    assert.equal(addon.data.task.translationTaskList[0].status, "translating");
    creation.resolve("pdf-1");
    await turn();
    assert.equal(addon.data.task.translationTaskList[0].status, "success");
    await g.finish();
  } finally {
    delete globalThis.__projection;
    globalThis.addon = previousAddon;
    globalThis.Zotero = previousZotero;
  }
});

test("clear wins synchronous claim and failed pause commit leaves local dispatch frozen", async () => {
  const saveGate = gate();
  const f = queueFixture([], {
    beforeSave(task) {
      if (task.phase === "preparing") return saveGate.promise;
    },
  });
  await f.queue.ready();
  const enqueue = f.queue.enqueue(details());
  const clear = f.queue.clear();
  saveGate.resolve();
  await enqueue;
  await clear;
  await turn();
  assert.equal(f.events.includes("prepare:new-1"), false);
  assert.equal(f.rows.get("new-1").phase, "paused");
  await f.finish();
});

test("hidden ordinary file error reappears retaining PDF and imported sibling", async () => {
  const task = checkpoint("submitted", "keep-id");
  task.details.hidden = true;
  task.details.results.dual = { state: "imported", attachmentId: 88 };
  const f = queueFixture([task], {
    download() {
      throw new OidcError("file_transport_configuration");
    },
  });
  await f.queue.ready();
  await turn();
  const row = f.rows.get("old");
  assert.equal(row.details.hidden, false);
  assert.equal(row.phase, "paused");
  assert.equal(row.pdfId, "keep-id");
  assert.deepEqual(row.details.results.dual, {
    state: "imported",
    attachmentId: 88,
  });
  assert.equal(f.visible[0].details.error, "file_transport_configuration");
  await f.finish();
});

test("late import after generation change keeps importPending and never publishes late ID", async () => {
  const importGate = gate();
  const f = queueFixture([checkpoint("submitted", "existing")], {
    import() {
      return importGate.promise;
    },
  });
  await f.queue.ready();
  await turn();
  assert.ok(f.events.includes("import:/dual.pdf"));
  f.invalidate();
  importGate.resolve(777);
  await turn();
  assert.equal(f.rows.get("old").details.results.dual.state, "importPending");
  assert.equal(f.events.includes("postprocess:777"), false);
  assert.deepEqual(f.visible, []);
  await f.finish();
});

test("hidden active attachment deduplicates, paused no-ID and other-owner rows do not", async () => {
  const task = checkpoint("submitted", "existing");
  task.details.hidden = true;
  const slow = gate();
  const f = queueFixture([task], {
    progress() {
      return slow.promise;
    },
  });
  await f.queue.ready();
  assert.equal(f.queue.hasActiveAttachment(7), true);
  await f.queue.enqueue(details());
  assert.equal(f.events.includes("prepare:new-1"), false);
  slow.reject(new OidcError("fixture_pause"));
  await turn();
  await f.finish();
  const paused = checkpoint("paused");
  const other = checkpoint("submitted", "other");
  other.id = "other";
  other.owner = { ...binding, sub: "other-account" };
  const g = queueFixture([paused, other]);
  await g.queue.ready();
  assert.equal(g.queue.hasActiveAttachment(7), false);
  await g.finish();
});

function apiFixture(handler) {
  let token = "access-old";
  let refreshes = 0;
  const events = [];
  const controller = new AbortController();
  const session = {
    capture: () => ({ generation: 1, binding, signal: controller.signal }),
    assert: (lease) => {
      if (lease.signal.aborted) throw new OidcError("stale_session");
    },
    accessToken: () => token,
    async refresh(lease, rejected) {
      refreshes++;
      token = "access-new";
    },
  };
  const client = new ZoteroApiClient(
    "https://api.example/zotero",
    session,
    async (url, init) => {
      events.push({ url, init });
      return handler(url, init, events.length);
    },
  );
  return {
    client,
    events,
    get refreshes() {
      return refreshes;
    },
  };
}
const json = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
test("create returns guard rejection without replay; reads replay exact guard rejection once", async () => {
  const f = apiFixture((url, init, call) =>
    call === 1
      ? json({ error: "zotero_oidc_invalid_token" }, 401)
      : json({ code: 0, data: "pdf-created" }),
  );
  await assert.rejects(
    f.client.request("/backend-babel-pdf", "POST", { objectKey: "fixture" }),
    /guard_invalid_token/,
  );
  assert.equal(f.refreshes, 0);
  assert.equal(f.events.length, 1);
  const read = apiFixture((url, init, call) =>
    call === 1
      ? json({ error: "zotero_oidc_invalid_token" }, 401)
      : json({ code: 0, data: "pdf-read" }),
  );
  assert.equal(await read.client.request("/pdf-upload-url", "GET"), "pdf-read");
  assert.equal(read.refreshes, 1);
  assert.deepEqual(
    read.events.map((event) => event.init.headers.Authorization),
    ["Bearer access-old", "Bearer access-new"],
  );
  for (const status of [401, 403, 503]) {
    const g = apiFixture(() =>
      json(
        {
          error:
            status === 403
              ? "zotero_oidc_forbidden"
              : status === 503
                ? "zotero_oidc_unavailable"
                : "other_401",
        },
        status,
      ),
    );
    await assert.rejects(g.client.request("/backend-babel-pdf", "POST", {}));
    assert.equal(g.refreshes, 0);
    assert.deepEqual(
      g.events.map((event) => event.init.method),
      ["POST"],
    );
  }
});
test("file transfer is anonymous HTTPS-only with redirect rejection, no auth refresh", async () => {
  const f = apiFixture(() => new Response(new Uint8Array([1, 2, 3])));
  await assert.rejects(
    f.client.file(
      "http://files.example/signed",
      "GET",
      new AbortController().signal,
    ),
    /file_transport_configuration/,
  );
  assert.deepEqual(f.events, []);
  await f.client.file(
    "https://files.example/signed?capability=fixture",
    "PUT",
    new AbortController().signal,
    new Blob(["fixture"]),
  );
  const init = f.events[0].init;
  assert.equal(init.credentials, "omit");
  assert.equal(init.redirect, "error");
  assert.equal(init.headers.Authorization, undefined);
  assert.equal(init.headers.Cookie, undefined);
  assert.equal(f.refreshes, 0);
});
test("count uses POST, process unwraps its DTO, all six requests use explicit OIDC mode", async () => {
  const progress = {
    status: "",
    overall_progress: 25,
    currentStageName: "translate",
  };
  const f = apiFixture((url) =>
    json({
      code: 0,
      data: url.endsWith("/process") ? progress : "original-data",
    }),
  );
  await f.client.request("/pdf-upload-url", "GET");
  await f.client.request("/pdf-count", "POST", {});
  await f.client.request("/backend-babel-pdf", "POST", {});
  assert.deepEqual(await f.client.request("/pdf/id/process", "GET"), progress);
  await f.client.request("/pdf/id/temp-url", "GET");
  await f.client.request("/pdf/record-list", "GET");
  assert.deepEqual(
    f.events.map((event) => event.init.headers["X-IMT-Auth-Type"]),
    Array(6).fill("oidc"),
  );
  await assert.rejects(
    f.client.request("/pdf-count", "GET"),
    /api_method_invalid/,
  );
});

test("credential exact binding, replacement failure, and stale queued writes", async () => {
  const records = [];
  const manager = {
    findLogins: (origin, form, realm) =>
      records.filter((row) => row.origin === origin && row.httpRealm === realm),
    async addLoginAsync(row) {
      records.push(row);
    },
    modifyLogin(old, next) {
      records.splice(records.indexOf(old), 1, next);
    },
    removeLogin(row) {
      records.splice(records.indexOf(row), 1);
    },
  };
  const store = new OidcCredentialStore(manager, (b, password) => ({
    origin: new URL(b.issuer).origin,
    formActionOrigin: null,
    httpRealm: credentialRealm(b),
    username: b.sub,
    password,
  }));
  await store.save(
    binding,
    { v: 1, refreshToken: "synthetic-rt", nonce: "synthetic-nonce" },
    () => {},
  );
  assert.equal(store.read({ ...binding, sub: "other" }), null);
  assert.equal(store.read({ ...binding, clientId: "other" }), null);
  assert.deepEqual(store.read(binding), {
    v: 1,
    refreshToken: "synthetic-rt",
    nonce: "synthetic-nonce",
  });
  let valid = true;
  const queued = store.save(
    binding,
    { v: 1, refreshToken: "stale", nonce: "n" },
    () => {
      if (!valid) throw new OidcError("stale_session");
    },
  );
  valid = false;
  await assert.rejects(queued, /stale_session/);
  assert.equal(store.read(binding).refreshToken, "synthetic-rt");
  await store.remove(binding, () => {});
  assert.equal(store.read(binding), null);
});

test("session single-flight refresh and logout independently attempts both stores", async () => {
  const events = [];
  let pointer = null;
  let credential = null;
  let refreshCalls = 0;
  const refreshGate = gate();
  const state = {
    async retryStorage() {},
    async activeBinding() {
      return pointer;
    },
    async setBinding(value, valid) {
      valid();
      events.push(value ? "binding-save" : "binding-clear");
      if (!value && pointer) throw new OidcError("state_full");
      pointer = value;
    },
  };
  const credentials = {
    read() {
      return credential;
    },
    async save(b, value, valid) {
      valid();
      events.push("credential-save");
      credential = value;
    },
    async remove(b, valid) {
      valid();
      events.push("credential-remove");
      credential = null;
    },
    async settled() {},
  };
  const tokens = {
    sub: binding.sub,
    accessToken: "old",
    refreshToken: "rt",
    nonce: "nonce",
    expiresAt: Date.now() + 60000,
  };
  const protocol = {
    async login() {
      return tokens;
    },
    async refresh() {
      refreshCalls++;
      await refreshGate.promise;
      return { ...tokens, accessToken: "new" };
    },
    async revoke() {
      events.push("revoke");
    },
    async cancel() {},
  };
  const session = new OidcSessionOwner(
    {
      environment: binding.environment,
      issuer: binding.issuer,
      clientId: binding.clientId,
    },
    state,
    credentials,
    protocol,
  );
  await session.login();
  assert.ok(events.indexOf("credential-save") < events.indexOf("binding-save"));
  const lease = session.capture();
  const first = session.refresh(lease, "old");
  const second = session.refresh(lease, "old");
  assert.equal(first, second);
  refreshGate.resolve();
  await first;
  assert.equal(refreshCalls, 1);
  await session.logout();
  assert.ok(events.includes("credential-remove"));
  assert.ok(events.includes("revoke"));
  assert.equal(session.error, "logout_not_persisted");
  assert.throws(() => session.capture(), /login_required/);
  await session.dispose();
});

function profileSession(protocol, restoring = false) {
  const account = {
    environment: binding.environment,
    issuer: binding.issuer,
    clientId: binding.clientId,
  };
  let pointer = restoring ? binding : null;
  let credential = restoring
    ? { v: 1, refreshToken: "rt", nonce: "nonce" }
    : null;
  const pointers = [];
  const credentials = [];
  const session = new OidcSessionOwner(
    account,
    {
      async retryStorage() {},
      async activeBinding() {
        return pointer;
      },
      async setBinding(value, valid) {
        valid();
        pointer = value;
        pointers.push(value);
      },
    },
    {
      read() {
        return credential;
      },
      async save(owner, value, valid) {
        valid();
        credential = value;
        credentials.push(value);
      },
      async remove(owner, valid) {
        valid();
        credential = null;
      },
      async settled() {},
    },
    { async cancel() {}, async revoke() {}, ...protocol },
  );
  return { session, pointers, credentials };
}

test("ordinary refresh preserves membership independently of identity claims", async () => {
  const membership = { tier: "pro", expiresAt: null };
  const profile = {
    displayName: "First Name",
    maskedEmail: "f***@example.com",
    picture: "https://images.example/a.png",
  };
  const original = {
    sub: binding.sub,
    accessToken: "a1",
    refreshToken: "rt",
    nonce: "nonce",
  };
  const refreshing = [
    {
      ...original,
      accessToken: "a2",
      profile: {
        displayName: "New Name",
        membership: { tier: "none", expiresAt: null },
      },
    },
    { ...original, accessToken: "a3" },
    { ...original, accessToken: "a4", userInfoChecked: true },
  ];
  const deferred = gate();
  let loads = 0;
  const { session, pointers, credentials } = profileSession({
    async login() {
      return {
        ...original,
        profile,
        readProfile() {
          loads++;
          return deferred.promise.then(() => undefined);
        },
      };
    },
    membership() {
      return deferred.promise;
    },
    async refresh() {
      return refreshing.shift();
    },
  });
  const profileUpdates = [];
  const statusUpdates = [];
  session.onChanged = () =>
    statusUpdates.push([session.status, session.profile]);
  session.onProfileChanged = () => profileUpdates.push(session.profile);
  assert.equal(session.profile, undefined);
  await session.login();
  const first = session.profile;
  assert.deepEqual(first, profile);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(
    statusUpdates.find(([status]) => status === "SigningIn")[1],
    undefined,
  );
  assert.deepEqual(statusUpdates.at(-1), ["Ready", first]);
  assert.equal(loads, 1);
  const initialRead = session.refreshProfile();
  deferred.resolve(membership);
  await initialRead;
  assert.deepEqual(session.profile, { ...profile, membership });
  assert.equal(Object.isFrozen(session.profile.membership), true);
  assert.equal(credentials.length, 1);
  const withMembership = session.profile;
  const statusCount = statusUpdates.length;

  const lease = session.capture();
  await session.refresh(lease, "a1");
  const updated = session.profile;
  assert.deepEqual(updated, { ...withMembership, displayName: "New Name" });
  await session.refresh(lease, "a2");
  assert.equal(session.profile, updated);
  assert.deepEqual(profileUpdates, [withMembership, updated]);
  await session.refresh(lease, "a3");
  assert.equal(session.profile, updated);
  assert.deepEqual(profileUpdates, [withMembership, updated]);
  assert.equal(loads, 1);
  assert.equal(statusUpdates.length, statusCount);
  assert.equal(session.accessToken(lease), "a4");
  assert.deepEqual(pointers, [null, binding]);
  assert.deepEqual(
    credentials,
    Array(4).fill({ v: 1, refreshToken: "rt", nonce: "nonce" }),
  );
  await session.dispose();
  assert.equal(session.profile, undefined);
});

test("cold restore publishes verified display first and coalesces the account-pane read with initial UserInfo", async () => {
  const loaded = gate();
  const response = gate();
  const profile = { maskedEmail: "e***@example.com" };
  const supplement = {
    displayName: "Recovered",
    maskedEmail: "o***@example.com",
    picture: "https://images.example/restored.png",
  };
  let loads = 0;
  const { session, pointers, credentials } = profileSession(
    {
      async refresh(owner) {
        await response.promise;
        return {
          sub: owner.sub,
          accessToken: "access",
          refreshToken: "rt",
          nonce: "nonce",
          profile,
          readProfile: () => {
            loads++;
            return loaded.promise;
          },
        };
      },
    },
    true,
  );
  const restoring = gate();
  const published = gate();
  session.onChanged = () => {
    if (session.status === "Restoring") restoring.resolve();
  };
  session.onProfileChanged = () => published.resolve(session.profile);
  const starting = session.startup();
  await restoring.promise;
  assert.equal(session.profile, undefined);
  await session.refreshProfile();
  assert.equal(loads, 0);
  response.resolve();
  await starting;
  assert.equal(session.status, "Ready");
  assert.deepEqual(session.profile, profile);
  const first = session.refreshProfile();
  assert.equal(session.refreshProfile(), first);
  loaded.resolve(supplement);
  assert.deepEqual(await published.promise, supplement);
  await first;
  assert.equal(loads, 1);
  assert.deepEqual(pointers, []);
  assert.deepEqual(credentials, [{ v: 1, refreshToken: "rt", nonce: "nonce" }]);
  await session.dispose();
});

test("required UserInfo supersedes pending optional work even if the grant returns the same access token", async () => {
  const deferred = gate();
  const tokens = {
    sub: binding.sub,
    accessToken: "a1",
    refreshToken: "rt",
    nonce: "nonce",
  };
  const profile = { displayName: "Verified Name" };
  let signal;
  const { session } = profileSession({
    async login() {
      return {
        ...tokens,
        profile,
        readProfile(_token, _sub, current) {
          signal = current;
          return deferred.promise;
        },
      };
    },
    async refresh() {
      return { ...tokens, userInfoChecked: true };
    },
  });
  const profileUpdates = [];
  session.onProfileChanged = () => profileUpdates.push(session.profile);
  await session.login();
  const initialRead = session.refreshProfile();
  const lease = session.capture();
  await session.refresh(lease, "a1");
  assert.equal(signal.aborted, true);
  deferred.resolve({
    membership: { tier: "max", expiresAt: "2099-06-01T12:30:45Z" },
  });
  await initialRead;
  assert.deepEqual(session.profile, profile);
  assert.deepEqual(profileUpdates, []);
  assert.equal(session.accessToken(lease), "a1");
  await session.dispose();
});

test("an entry after token replacement reads the latest token and ignores the previous response", async () => {
  const tokens = {
    sub: binding.sub,
    accessToken: "a1",
    refreshToken: "rt",
    nonce: "nonce",
  };
  const profile = { displayName: "Verified Name" };
  const old = gate();
  const current = gate();
  const calls = [];
  const { session } = profileSession({
    async login() {
      return {
        ...tokens,
        profile,
        readProfile(token, sub, signal) {
          calls.push(["login", token, sub, signal]);
          return old.promise;
        },
      };
    },
    async refresh() {
      return {
        ...tokens,
        accessToken: "a2",
        readProfile(token, sub, signal) {
          calls.push(["grant", token, sub, signal]);
          return current.promise;
        },
      };
    },
  });
  await session.login();
  const previous = session.refreshProfile();
  const lease = session.capture();
  await session.refresh(lease, "a1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][3].aborted, true);
  const latest = session.refreshProfile();
  assert.notEqual(latest, previous);
  old.resolve({
    displayName: "Stale Nickname",
    picture: "https://images.example/stale",
  });
  await previous;
  assert.deepEqual(session.profile, profile);
  assert.equal(session.refreshProfile(), latest);
  assert.deepEqual(
    calls.map((call) => call.slice(0, 3)),
    [
      ["login", "a1", binding.sub],
      ["grant", "a2", binding.sub],
    ],
  );
  current.resolve({
    displayName: "Current Nickname",
    picture: "https://images.example/current",
  });
  await latest;
  assert.deepEqual(session.profile, {
    displayName: "Current Nickname",
    picture: "https://images.example/current",
  });
  await session.dispose();
});

test("membership reads recover after failure, downgrade, and clear independently of identity", async () => {
  const initial = gate();
  const initialMembership = { tier: "max", expiresAt: "2099-06-01T12:30:45Z" };
  const renewed = { tier: "max", expiresAt: "2100-06-01T12:30:45Z" };
  const downgraded = { tier: "pro", expiresAt: renewed.expiresAt };
  const profile = { displayName: "Verified Name" };
  const reads = [
    () => initial.promise,
    () => {
      throw new Error("Unavailable");
    },
    () => renewed,
    () => downgraded,
    () => undefined,
  ];
  let grants = 0;
  const { session, pointers, credentials } = profileSession({
    async login() {
      return {
        sub: binding.sub,
        accessToken: "a1",
        refreshToken: "rt",
        nonce: "nonce",
        profile,
      };
    },
    async membership() {
      return reads.shift()();
    },
    async refresh() {
      grants++;
      throw new Error("unexpected refresh grant");
    },
  });
  await session.login();
  assert.deepEqual(session.profile, profile);
  initial.resolve(initialMembership);
  await turn();
  assert.deepEqual(session.profile, {
    ...profile,
    membership: initialMembership,
  });
  await session.refreshProfile();
  assert.deepEqual(session.profile, profile);
  await session.refreshProfile();
  assert.deepEqual(session.profile, { ...profile, membership: renewed });
  await session.refreshProfile();
  assert.deepEqual(session.profile, { ...profile, membership: downgraded });
  await session.refreshProfile();
  assert.deepEqual(session.profile, profile);
  assert.equal(session.status, "Ready");
  assert.equal(grants, 0);
  assert.deepEqual(pointers, [null, binding]);
  assert.equal(credentials.length, 1);
  await session.dispose();
});

test("required restore skips duplicate reads; an expired badge stays gone until fresh verified membership", async (t) => {
  const expiresAt = "2031-06-01T12:30:45Z";
  let now = Date.parse(expiresAt) - 1;
  t.mock.method(Date, "now", () => now);
  const tokens = {
    sub: binding.sub,
    accessToken: "a1",
    refreshToken: "rt",
    nonce: "nonce",
  };
  const profile = { displayName: "Verified Name" };
  let reads = 0;
  let identities = 0;
  const renewal = { tier: "max", expiresAt: "2032-06-01T12:30:45Z" };
  const withoutDate = { tier: "max", expiresAt: null };
  const { session } = profileSession(
    {
      async refresh() {
        return {
          ...tokens,
          userInfoChecked: true,
          profile,
          async readProfile() {
            identities++;
          },
        };
      },
      async membership() {
        if (++reads === 1) return { tier: "max", expiresAt };
        if (reads === 2) throw new Error("temporary membership failure");
        return reads === 3 ? renewal : withoutDate;
      },
    },
    true,
  );
  await session.startup();
  const lease = session.capture();
  await turn();
  assert.equal(identities, 0);
  assert.deepEqual(session.profile.membership, { tier: "max", expiresAt });
  now++;
  assert.deepEqual(session.profile, profile);
  await session.refreshProfile();
  assert.deepEqual(session.profile, profile);
  await session.refreshProfile();
  assert.deepEqual(session.profile, { ...profile, membership: renewal });
  await session.refreshProfile();
  assert.deepEqual(session.profile, { ...profile, membership: withoutDate });
  now = Date.parse(renewal.expiresAt);
  assert.deepEqual(session.profile, { ...profile, membership: withoutDate });
  assert.equal(session.accessToken(lease), "a1");
  await session.dispose();
});

test("logout and account change discard late optional profile and ordinary refresh responses", async () => {
  const original = {
    sub: binding.sub,
    accessToken: "a1",
    refreshToken: "rt",
    nonce: "nonce",
  };
  const profile = { displayName: "Other Account" };
  const membership = { tier: "pro", expiresAt: null };
  const initial = gate();
  const optional = gate();
  const optionalStarted = gate();
  const refreshed = gate();
  let optionalSignal;
  let logins = 0;
  let reads = 0;
  const { session, credentials } = profileSession({
    async login() {
      if (logins++ === 0)
        return {
          ...original,
          readProfile(_token, _sub, signal) {
            if (reads++ === 0) return initial.promise;
            optionalSignal = signal;
            optionalStarted.resolve();
            return optional.promise;
          },
        };
      return {
        ...original,
        sub: "account-B",
        accessToken: "access-B",
        profile,
      };
    },
    async refresh() {
      return refreshed.promise;
    },
    async membership(_token, sub) {
      return sub === binding.sub ? membership : undefined;
    },
  });
  const profileUpdates = [];
  session.onProfileChanged = () => profileUpdates.push(session.profile);
  await session.login();
  const hydration = session.refreshProfile();
  initial.resolve({ membership });
  await hydration;
  assert.deepEqual(session.profile, { membership });
  const reading = session.refreshProfile();
  await optionalStarted.promise;
  assert.equal(session.status, "Ready");
  assert.deepEqual(session.profile, { membership });
  const staleRefresh = assert.rejects(
    session.refresh(session.capture(), "a1"),
    /login_required/,
  );
  const signingOut = session.logout();
  assert.equal(session.profile, undefined);
  assert.equal(optionalSignal.aborted, true);
  await signingOut;
  await session.login();
  assert.equal(session.capture().binding.sub, "account-B");
  optional.resolve({
    displayName: "Late Optional",
    maskedEmail: "l***@old.example",
    membership: { tier: "max", expiresAt: null },
  });
  refreshed.resolve({
    ...original,
    accessToken: "a2",
    userInfoChecked: true,
    profile: {
      displayName: "Late Refresh",
      membership: { tier: "none", expiresAt: null },
    },
  });
  await staleRefresh;
  await reading;
  assert.deepEqual(session.profile, profile);
  assert.deepEqual(profileUpdates, [{ membership }]);
  assert.equal(credentials.length, 2);
  const signingOutAgain = session.logout();
  assert.equal(session.profile, undefined);
  await signingOutAgain;
  await session.dispose();
});

test("failed clear persistence freezes undispatched item rather than releasing its claim", async () => {
  const saveGate = gate();
  const f = queueFixture([], {
    beforeSave(task) {
      if (task.phase === "preparing") return saveGate.promise;
    },
    beforeHide() {
      throw new OidcError("state_full");
    },
  });
  await f.queue.ready();
  const enqueue = f.queue.enqueue(details());
  const clear = assert.rejects(f.queue.clear(), /state_full/);
  saveGate.resolve();
  await enqueue;
  await clear;
  await turn();
  assert.equal(f.events.includes("prepare:new-1"), false);
  assert.equal(f.events.includes("create"), false);
  assert.ok(f.events.includes("report:state_full"));
  await f.finish();
});

test("unknown import confirmation re-fetches original result, with no charged create", async () => {
  const task = checkpoint("paused", "original-id");
  task.details.results.dual = { state: "deliveryUnknown" };
  task.details.results.translation = { state: "imported", attachmentId: 501 };
  const f = queueFixture([task]);
  await f.queue.ready();
  let confirmations = 0;
  await f.queue.resume("old", () => {
    confirmations++;
    return true;
  });
  await f.advanceDelay();
  await turn();
  assert.equal(confirmations, 1);
  assert.ok(f.events.includes("download:dual"));
  assert.ok(f.events.includes("import:/dual.pdf"));
  assert.equal(f.events.includes("download:translation"), false);
  assert.equal(f.events.includes("create"), false);
  await f.finish();
});

test("six progress requests finish before the three-second boundary and next batch", async () => {
  const gates = Array.from({ length: 7 }, gate);
  const initial = gates.map((_, index) => ({
    ...checkpoint("submitted", `pdf-${index}`),
    id: `task-${index}`,
  }));
  const f = queueFixture(initial, {
    progress(pdfId) {
      return gates[Number(pdfId.slice(4))].promise;
    },
  });
  await f.queue.ready();
  await turn();
  assert.deepEqual(
    f.events.filter((event) => event.startsWith("progress:")),
    Array.from({ length: 6 }, (_, i) => `progress:pdf-${i}`),
  );
  for (let i = 0; i < 6; i++)
    gates[i].resolve({
      status: "ok",
      overall_progress: 10,
      currentStageName: "working",
    });
  await turn();
  assert.ok(f.events.includes("delay:3000"));
  assert.equal(f.events.includes("progress:pdf-6"), false);
  f.invalidate();
  await f.finish();
});

test("legacy adoption duplicate source does not reactivate or create translation", async () => {
  const old = checkpoint("legacyCompleted", "original-id");
  old.legacySource = "selected-source";
  old.details = {};
  const f = queueFixture([old]);
  await f.queue.ready();
  await f.queue.adopt(details(), "original-id", "selected-source");
  await turn();
  assert.equal(f.rows.get("old").phase, "legacyCompleted");
  assert.equal(f.rows.has("new-1"), false);
  assert.equal(f.events.includes("create"), false);
  assert.equal(f.events.includes("import:/dual.pdf"), false);
  await f.finish();
});

test("a failed pointer-clear stops login before authorization or credential changes", async () => {
  const events = [];
  const state = {
    async retryStorage() {},
    async setBinding() {
      events.push("clear");
      throw new OidcError("state_io");
    },
  };
  const credentials = {
    async save() {
      events.push("credential-save");
    },
    async settled() {},
  };
  const protocol = {
    async cancel() {},
    async login() {
      events.push("authorize");
    },
  };
  const session = new OidcSessionOwner(
    {
      environment: binding.environment,
      issuer: binding.issuer,
      clientId: binding.clientId,
    },
    state,
    credentials,
    protocol,
  );
  await assert.rejects(session.login(), /state_io/);
  assert.deepEqual(events, ["clear"]);
  assert.equal(session.status, "NeedsLogin");
  await session.dispose();
});

test("recovery tries a delayed/old refresh credential at most once and never treats its pointer as authenticated", async () => {
  const events = [];
  const state = {
    async activeBinding() {
      return binding;
    },
  };
  const credentials = {
    read() {
      return {
        v: 1,
        refreshToken: "old-delayed-value",
        nonce: "original-nonce",
      };
    },
    async settled() {},
  };
  const protocol = {
    async refresh() {
      events.push("refresh");
      throw new OidcError("invalid_grant");
    },
    async cancel() {},
  };
  const session = new OidcSessionOwner(
    {
      environment: binding.environment,
      issuer: binding.issuer,
      clientId: binding.clientId,
    },
    state,
    credentials,
    protocol,
  );
  await session.startup();
  assert.deepEqual(events, ["refresh"]);
  assert.throws(() => session.capture(), /login_required/);
  assert.throws(() => session.capture(), /login_required/);
  assert.deepEqual(events, ["refresh"]);
  await session.dispose();
});

test("credential API rejection never publishes a replacement or falls back to preferences", async () => {
  const events = [];
  const manager = {
    findLogins() {
      return [];
    },
    async addLoginAsync() {
      events.push("credential-api");
      throw new Error("synthetic rejection");
    },
    modifyLogin() {
      assert.fail("no existing credential");
    },
    removeLogin() {
      assert.fail("no deletion requested");
    },
  };
  const credentials = new OidcCredentialStore(manager, (b, password) => ({
    origin: new URL(b.issuer).origin,
    httpRealm: credentialRealm(b),
    formActionOrigin: null,
    username: b.sub,
    password,
  }));
  await assert.rejects(
    credentials.save(
      binding,
      { v: 1, refreshToken: "synthetic", nonce: "original" },
      () => {},
    ),
    /credential_write_failed/,
  );
  assert.deepEqual(events, ["credential-api"]);
  assert.equal(credentials.read(binding), null);
});

test("restoring authoritative task rows prevents dispatch before attachment dedup is loaded", async () => {
  const page = gate();
  const f = queueFixture([checkpoint("paused")], {
    beforePage() {
      return page.promise;
    },
  });
  const loading = f.queue.ready();
  assert.equal(f.queue.restoring, true);
  await assert.rejects(f.queue.enqueue(details()), /session_restoring/);
  assert.equal(f.events.includes("create"), false);
  assert.equal(f.events.includes("prepare:new-1"), false);
  page.resolve();
  await loading;
  assert.equal(f.queue.restoring, false);
  await f.finish();
});

test("same-session retry after a temporary resume failure delivers the original PDF without create", async () => {
  let requests = 0;
  const f = queueFixture([checkpoint("paused", "original-pdf")], {
    progress() {
      if (++requests === 1) throw new OidcError("guard_unavailable");
      return { status: "ok", overall_progress: 100, currentStageName: "done" };
    },
  });
  try {
    await f.queue.ready();
    await f.queue.resume("old", () => true);
    assert.equal(f.rows.get("old").phase, "paused");
    assert.equal(f.rows.get("old").pdfId, "original-pdf");
    const retry = f.queue
      .resume("old", () => true)
      .then(
        () => null,
        (error) => error,
      );
    await f.advanceDelay();
    assert.equal(
      await retry,
      null,
      "the first failed recovery must not retain its resume claim",
    );
    await f.advanceDelay();
    await turn();
    assert(f.events.includes("postprocess:101"));
    assert(f.events.includes("postprocess:102"));
    assert.equal(f.rows.has("old"), false);
    assert.equal(f.events.includes("create"), false);
  } finally {
    await f.finish();
  }
});

test("later polling batch cannot overwrite an explicit recovery claim or its result checkpoints", async () => {
  const batch = gate(),
    recovery = gate();
  const done = {
    status: "ok",
    overall_progress: 100,
    currentStageName: "done",
  };
  let victimRequests = 0,
    victimDownloads = 0;
  const tasks = Array.from({ length: 7 }, (_, i) => ({
    ...checkpoint("submitted", `pdf-${i}`),
    id: `batch-${i}`,
  }));
  tasks[6].legacySource = "synthetic-legacy-victim";
  const f = queueFixture(tasks, {
    progress(pdfId) {
      if (pdfId !== "pdf-6") return batch.promise;
      if (++victimRequests === 1) return recovery.promise;
      return done;
    },
    download(task, kind) {
      if (task.id === "batch-6") victimDownloads++;
      return `/${kind}.pdf`;
    },
  });
  let resumed;
  try {
    await f.queue.ready();
    await turn();
    assert.equal(
      f.events.filter((event) => event.startsWith("progress:")).length,
      6,
    );
    resumed = f.queue
      .resume("batch-6", () => true)
      .then(
        () => null,
        (error) => error,
      );
    batch.resolve(done);
    await turn();
    // The shared progress worker now throttles both recovery and regular polls.
    await f.advanceDelay();
    await turn();
    assert.equal(
      victimDownloads,
      0,
      "a live recovery claim excludes the stale polling snapshot",
    );
    assert.equal(f.rows.get("batch-6").phase, "submitted");
    recovery.resolve(done);
    await f.advanceDelay();
    assert.equal(await resumed, null);
    await f.advanceDelay();
    await turn();
    assert.equal(victimDownloads, 2);
    assert.equal(f.rows.get("batch-6").phase, "legacyCompleted");
    assert.equal(f.rows.get("batch-6").details, null);
    assert.equal(f.events.includes("create"), false);
  } finally {
    batch.resolve(done);
    recovery.resolve(done);
    await f.advanceDelay();
    if (resumed) await resumed;
    await f.finish();
  }
});

test("explicit abandonment requires confirmation, preserves legacy dedup, and never creates or cancels remote work", async () => {
  const task = checkpoint("paused", "original-pdf");
  task.legacySource = "synthetic-legacy-source";
  const f = queueFixture([task]);
  try {
    await f.queue.ready();
    await f.queue.abandon("old", () => false);
    assert.equal(f.rows.get("old").phase, "paused");
    assert.equal(f.events.includes("abandon-commit"), false);
    await f.queue.abandon("old", () => true);
    assert.equal(f.rows.get("old").phase, "legacyAbandoned");
    assert.equal(f.rows.get("old").pdfId, "original-pdf");
    assert.equal(f.rows.get("old").details, null);
    assert.deepEqual(f.visible, []);
    await f.queue.adopt(details(), "original-pdf", "synthetic-legacy-source");
    await turn();
    assert.equal(f.rows.size, 1);
    assert.equal(f.rows.get("old").phase, "legacyAbandoned");
    assert.deepEqual(f.visible, []);
    assert.equal(f.events.includes("create"), false);
  } finally {
    await f.finish();
  }
});

test("an abandonment claim excludes retry, clear, and duplicate abandonment until the durable finish", async () => {
  const finish = gate();
  const f = queueFixture([checkpoint("paused", "original-pdf")], {
    beforeFinish: () => finish.promise,
  });
  let abandoned;
  try {
    await f.queue.ready();
    abandoned = f.queue.abandon("old", () => true);
    await assert.rejects(
      f.queue.resume("old", () => true),
      /manual_new_task_required/,
    );
    await assert.rejects(
      f.queue.abandon("old", () => assert.fail("must not confirm twice")),
      /task_in_progress/,
    );
    const clearing = f.queue.clear();
    assert.equal(f.rows.get("old").details.hidden, false);
    finish.resolve();
    await Promise.all([abandoned, clearing]);
    assert.equal(f.rows.has("old"), false);
    assert.deepEqual(f.visible, []);
    assert.equal(
      f.events.filter((event) => event === "abandon-commit").length,
      1,
    );
    assert.equal(
      f.events.some(
        (event) =>
          event.startsWith("progress:") ||
          event.startsWith("download:") ||
          event === "create",
      ),
      false,
    );
  } finally {
    finish.resolve();
    if (abandoned) await abandoned;
    await f.finish();
  }
});

test("failed abandonment retains the original row and allows explicit storage retry without reactivating work", async () => {
  let failed = false;
  const f = queueFixture([checkpoint("submissionUnknown")], {
    beforeFinish() {
      if (!failed) {
        failed = true;
        throw new OidcError("state_io");
      }
    },
  });
  try {
    await f.queue.ready();
    await assert.rejects(
      f.queue.abandon("old", () => true),
      /state_io/,
    );
    assert.equal(f.rows.get("old").phase, "submissionUnknown");
    assert.equal(f.visible.length, 1);
    await f.queue.abandon("old", () => true);
    assert.equal(f.rows.has("old"), false);
    assert.deepEqual(f.visible, []);
    assert.equal(f.events.includes("create"), false);
  } finally {
    await f.finish();
  }
});

test("abandonment cannot race a dispatched task or cross an account change inside confirmation", async () => {
  const progress = gate();
  const f = queueFixture([checkpoint("submitted", "original-pdf")], {
    progress: () => progress.promise,
  });
  try {
    await f.queue.ready();
    await turn();
    await assert.rejects(
      f.queue.abandon("old", () =>
        assert.fail("in-flight task cannot be confirmed"),
      ),
      /task_in_progress/,
    );
    assert.equal(f.events.includes("abandon-commit"), false);
  } finally {
    progress.resolve({
      status: "ok",
      overall_progress: 0,
      currentStageName: "working",
    });
    await f.finish();
  }
  const g = queueFixture([checkpoint("paused", "original-pdf")]);
  try {
    await g.queue.ready();
    await assert.rejects(
      g.queue.abandon("old", () => {
        g.invalidate();
        return true;
      }),
      /stale_session/,
    );
    assert.equal(g.rows.get("old").phase, "paused");
    assert.equal(g.events.includes("abandon-commit"), false);
  } finally {
    await g.finish();
  }
});

test("recovery confirmation cannot steal a same-task recovery claim or repeat a confirmed attachment", async () => {
  const progress = gate();
  const done = {
    status: "ok",
    overall_progress: 100,
    currentStageName: "done",
  };
  const task = checkpoint("paused", "original-pdf");
  task.details.results.dual = { state: "imported", attachmentId: 101 };
  task.details.results.translation = { state: "deliveryUnknown" };
  let inner, outer;
  const f = queueFixture([task], { progress: () => progress.promise });
  try {
    await f.queue.ready();
    outer = f.queue
      .resume("old", () => {
        inner = f.queue.resume("old", () => true);
        return true;
      })
      .then(
        () => null,
        (error) => error,
      );
    await turn();
    assert.equal(
      f.events.filter((event) => event === "progress:original-pdf").length,
      1,
    );
    assert.equal((await outer).classification, "task_in_progress");
    assert.deepEqual(f.rows.get("old").details.results.dual, {
      state: "imported",
      attachmentId: 101,
    });
    progress.resolve(done);
    await inner;
    await f.advanceDelay();
    await turn();
    assert.equal(f.events.includes("download:dual"), false);
    assert.equal(f.events.includes("import:/dual.pdf"), false);
    assert.equal(
      f.events.filter((event) => event === "import:/translation.pdf").length,
      1,
    );
    assert.equal(f.events.includes("create"), false);
  } finally {
    progress.resolve(done);
    await Promise.allSettled([outer, inner].filter(Boolean));
    await f.finish();
  }
});

test("recovery confirmation changing the session performs no old-generation storage or business IO", async () => {
  const task = checkpoint("paused", "original-pdf");
  task.details.results.translation = { state: "deliveryUnknown" };
  const f = queueFixture([task]);
  try {
    await f.queue.ready();
    const beforeConfirmation = f.events.length;
    await assert.rejects(
      f.queue.resume("old", () => {
        f.invalidate();
        return true;
      }),
      /stale_session/,
    );
    const afterConfirmation = f.events.slice(beforeConfirmation);
    assert.equal(afterConfirmation.includes("storage-retry"), false);
    assert.equal(
      afterConfirmation.some(
        (event) => event.startsWith("progress:") || event.startsWith("commit:"),
      ),
      false,
    );
    assert.deepEqual(f.rows.get("old"), task);
  } finally {
    await f.finish();
  }
});

for (const [status, error, phase] of [
  [503, "oidc_auth_disabled", "paused"],
  [503, "zotero_oidc_unavailable", "paused"],
  [403, "zotero_oidc_forbidden", "paused"],
  [403, "zotero_object_access_denied", "submissionUnknown"],
]) {
  test(`create classifies ${status} ${error} as ${phase} without refresh`, async () => {
    const api = apiFixture(() => json({ error }, status));
    const f = queueFixture([], {
      create: () => api.client.request("/backend-babel-pdf", "POST", {}),
    });
    try {
      await f.queue.ready();
      await f.queue.enqueue(details());
      await turn();
      assert.equal(f.rows.get("new-1").phase, phase);
      assert.equal(api.refreshes, 0);
      assert.equal(api.events.length, 1);
    } finally {
      await f.finish();
    }
  });
}

for (const outcome of [
  "success",
  "terminal refresh",
  "first save fails",
  "second save fails",
  "second 401",
  "second response lost",
  "restart during second POST",
]) {
  test(`create 401 checkpoint sequence handles ${outcome}`, async () => {
    const response = gate();
    let attempts = 0;
    let submits = 0;
    let refreshes = 0;
    const f = queueFixture([], {
      beforeSave(task) {
        if (task.phase === "paused" && outcome === "first save fails")
          throw new OidcError("state_io");
        if (
          task.phase === "submitting" &&
          ++submits === 2 &&
          outcome === "second save fails"
        )
          throw new OidcError("state_io");
      },
      create() {
        attempts++;
        assert.equal(f.rows.get("new-1").phase, "submitting");
        if (attempts === 1 || outcome === "second 401") {
          throw new CreateTokenRejected(async () => {
            refreshes++;
            assert.equal(f.rows.get("new-1").phase, "paused");
            if (outcome === "terminal refresh") {
              f.invalidate();
              throw new OidcError("login_required");
            }
          });
        }
        if (outcome === "second response lost")
          throw new OidcError("business_response_unknown");
        if (outcome === "restart during second POST") return response.promise;
        return "retried-pdf";
      },
      progress() {
        throw new OidcError("fixture_stop");
      },
    });
    try {
      await f.queue.ready();
      await f.queue.enqueue(details());
      await turn();
      assert.equal(refreshes, outcome === "first save fails" ? 0 : 1);
      assert.equal(
        attempts,
        ["terminal refresh", "first save fails", "second save fails"].includes(
          outcome,
        )
          ? 1
          : 2,
      );
      const row = f.rows.get("new-1");
      if (outcome === "success") assert.equal(row.pdfId, "retried-pdf");
      else if (outcome === "second response lost")
        assert.equal(row.phase, "submissionUnknown");
      else if (
        ["first save fails", "restart during second POST"].includes(outcome)
      ) {
        assert.equal(row.phase, "submitting");
        const restarted = queueFixture([row]);
        try {
          await restarted.queue.ready();
          assert.equal(restarted.rows.get(row.id).phase, "submissionUnknown");
          assert.equal(restarted.events.includes("create"), false);
        } finally {
          await restarted.finish();
        }
      } else assert.equal(row.phase, "paused");
    } finally {
      if (outcome === "restart during second POST")
        response.reject(new OidcError("business_response_unknown"));
      await f.finish();
    }
  });
}

for (const error of ["guard_unavailable", "guard_auth_disabled"]) {
  test(`${error} pauses progress with its original PDF ID`, async () => {
    const f = queueFixture([checkpoint("submitted", "existing-pdf")], {
      progress() {
        throw new OidcError(error);
      },
    });
    try {
      await f.queue.ready();
      await turn();
      await f.advanceDelay();
      assert.equal(f.rows.get("old").phase, "paused");
      assert.equal(f.rows.get("old").pdfId, "existing-pdf");
      assert.equal(
        f.events.filter((event) => event === "progress:existing-pdf").length,
        1,
      );
      assert.equal(f.events.includes("create"), false);
    } finally {
      await f.finish();
    }
  });
}

test("membership discards out-of-order reads and shares a single 401 refresh", async () => {
  const older = gate();
  const newest = gate();
  const refreshed = gate();
  let membershipCalls = 0;
  let grants = 0;
  const tokens = {
    sub: binding.sub,
    accessToken: "a1",
    refreshToken: "rt",
    nonce: "nonce",
  };
  const { session } = profileSession({
    async login() {
      return tokens;
    },
    async membership(token) {
      membershipCalls++;
      if (membershipCalls === 1) return older.promise;
      if (membershipCalls === 2) return newest.promise;
      if (token === "a1") throw new OidcError("membership_invalid_token");
      return { tier: "pro", expiresAt: null };
    },
    async refresh() {
      grants++;
      return refreshed.promise;
    },
  });
  try {
    await session.login();
    const read = session.refreshProfile();
    newest.resolve({ tier: "max", expiresAt: null });
    await read;
    older.resolve({ tier: "none", expiresAt: null });
    await turn();
    assert.deepEqual(session.profile.membership, {
      tier: "max",
      expiresAt: null,
    });
    const membership = session.refreshProfile();
    await turn();
    const pdf = session.refresh(session.capture(), "a1");
    assert.equal(grants, 1);
    refreshed.resolve({ ...tokens, accessToken: "a2" });
    await Promise.all([membership, pdf]);
    assert.deepEqual(session.profile.membership, {
      tier: "pro",
      expiresAt: null,
    });
    assert.equal(grants, 1);
    assert.equal(membershipCalls, 4);
  } finally {
    await session.dispose();
  }
});

function refreshFixture(protocolOverrides = {}, failures = {}) {
  const access = {
    accessToken: "a1",
    refreshToken: "original-refresh",
    nonce: "nonce",
    sub: binding.sub,
    accessTokenExpiresAtMs: Date.now() + 1000,
  };
  const original = {
    v: 1,
    refreshToken: access.refreshToken,
    nonce: access.nonce,
  };
  let pointer = binding;
  let credential = original;
  let durableCredential = original;
  const events = [];
  const store = {
    async activeBinding() {
      events.push("read-pointer");
      return pointer;
    },
    async retryStorage() {},
    async setBinding(value, valid) {
      valid();
      events.push(value ? "set-pointer" : "clear-pointer");
      if (!value) {
        await failures.beforeClear?.();
        valid();
        if (failures.pointer) throw new OidcError("state_io");
      }
      pointer = value;
    },
  };
  const credentials = {
    read() {
      events.push("read-credential");
      return credential;
    },
    async save(_binding, saved, valid) {
      valid();
      events.push("save-credential");
      if (failures.write) throw new OidcError("credential_write_failed");
      credential = saved;
    },
    async remove(_binding, valid) {
      valid();
      events.push("remove-credential");
      if (failures.remove) throw new OidcError("credential_delete_failed");
      credential = null;
      if (failures.delay)
        setTimeout(() => {
          durableCredential = null;
        }, 1500);
      else durableCredential = null;
    },
    async settled() {},
  };
  const protocol = {
    async login() {
      return access;
    },
    async refresh() {
      events.push("grant");
      throw new OidcError("oauth_invalid_grant");
    },
    async cancel() {},
    async revoke() {
      events.push("revoke");
    },
    ...protocolOverrides,
  };
  return {
    access,
    original,
    events,
    session: new OidcSessionOwner(binding, store, credentials, protocol),
    pointer: () => pointer,
    credential: () => credential,
    restart() {
      credential = durableCredential;
      return new OidcSessionOwner(binding, store, credentials, protocol);
    },
  };
}

test("temporary refresh failure with expired access preserves the binding and retries only on demand", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let grants = 0;
  const f = refreshFixture({
    async refresh() {
      if (++grants === 1) throw new OidcError("oauth_refresh_unavailable");
      return {
        ...f.access,
        accessToken: "a2",
        accessTokenExpiresAtMs: now + 60000,
      };
    },
  });
  await f.session.login();
  const lease = f.session.capture();
  now = f.access.accessTokenExpiresAtMs;
  await assert.rejects(
    f.session.prepareAccess(lease, false),
    /oauth_refresh_unavailable/,
  );
  assert.equal(f.session.status, "Ready");
  assert.deepEqual(f.pointer(), binding);
  assert.deepEqual(f.credential(), f.original);
  assert.equal(grants, 1);
  await f.session.prepareAccess(lease, false);
  assert.equal(f.session.accessToken(lease), "a2");
  assert.equal(grants, 2);
  await f.session.dispose();
});

test("unknown rotation allows reads before expiry and cleans up without another grant at expiry", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let grants = 0;
  const f = refreshFixture({
    async refresh() {
      grants++;
      throw new OidcError("oauth_response_unknown");
    },
  });
  await f.session.login();
  const lease = f.session.capture();
  await assert.rejects(
    f.session.refresh(lease, "a1"),
    /oauth_response_unknown/,
  );
  await f.session.prepareAccess(lease, true);
  await assert.rejects(
    f.session.prepareAccess(lease, false),
    /oauth_response_unknown/,
  );
  assert.deepEqual(f.pointer(), binding);
  assert.deepEqual(f.credential(), f.original);
  assert.equal(grants, 1);
  now = f.access.accessTokenExpiresAtMs;
  await assert.rejects(f.session.prepareAccess(lease, true), /login_required/);
  assert.equal(f.session.status, "NeedsLogin");
  assert.equal(f.pointer(), null);
  assert.equal(f.credential(), null);
  assert.equal(grants, 1);
  assert.equal(f.events.includes("revoke"), false);
  await f.session.dispose();
});

for (const write of [true, false]) {
  test(`pending verification saves only verified credentials (${write ? "save rejected" : "verification rejected"})`, async () => {
    const pending = gate();
    const entered = gate();
    const failures = {};
    const f = refreshFixture(
      {
        async refresh(_binding, _credential, _signal, pendingVerification) {
          pendingVerification();
          entered.resolve();
          return pending.promise;
        },
      },
      failures,
    );
    await f.session.login();
    const lease = f.session.capture();
    failures.write = write;
    f.events.length = 0;
    const refreshing = assert.rejects(
      f.session.refresh(lease, "a1"),
      write ? /credential_write_failed/ : /login_required/,
    );
    await entered.promise;
    assert.equal(f.session.status, "Restoring");
    assert.deepEqual(f.credential(), f.original);
    assert.equal(f.events.includes("save-credential"), false);
    if (write)
      pending.resolve({
        ...f.access,
        accessToken: "a2",
        refreshToken: "verified-rotation",
      });
    else pending.reject(new OidcError("oauth_timeout"));
    await refreshing;
    assert.equal(f.session.status, "NeedsLogin");
    assert.deepEqual(f.pointer(), write ? binding : null);
    assert.deepEqual(f.credential(), write ? f.original : null);
    assert.equal(f.events.includes("revoke"), false);
    await f.session.dispose();
  });
}

for (const [pointer, remove, delay, reported] of [
  [false, false, false, "login_required"],
  [false, false, true, "login_required"],
  [false, true, false, "logout_residual_credential"],
  [true, false, false, "logout_not_persisted"],
  [true, false, true, "logout_not_persisted"],
  [true, true, false, "logout_not_persisted"],
]) {
  test(`terminal startup cleanup pointer=${pointer} removal=${remove} delayed=${delay}`, async (t) => {
    if (delay) t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = refreshFixture({}, { pointer, remove, delay });
    await f.session.startup();
    assert.equal(f.session.status, "NeedsLogin");
    assert.equal(f.session.error, reported);
    assert.equal(f.events.includes("clear-pointer"), true);
    assert.equal(f.events.includes("remove-credential"), true);
    assert.equal(f.events.includes("revoke"), false);
    assert.deepEqual(f.pointer(), pointer ? binding : null);
    f.events.length = 0;
    if (delay) t.mock.timers.tick(1499);
    const restarted = f.restart();
    if (delay) assert.deepEqual(f.credential(), f.original);
    await restarted.startup();
    assert.equal(restarted.status, "NeedsLogin");
    assert.equal(f.events.includes("read-credential"), pointer);
    assert.equal(f.events.includes("grant"), pointer && (remove || delay));
    if (delay) {
      t.mock.timers.tick(1);
      const flushed = f.restart();
      assert.equal(f.credential(), null);
      await flushed.dispose();
    }
    await restarted.dispose();
    await f.session.dispose();
  });
}

test("create passes the rejected bearer through memory and rereads it only after a committed retry", async () => {
  let token = "access-old";
  const posted = [];
  const f = queueFixture([], {
    create: () => client.request("/backend-babel-pdf", "POST", {}),
    progress() {
      throw new OidcError("fixture_stop");
    },
  });
  const client = new ZoteroApiClient(
    "https://api.example/zotero",
    {
      ...f.session,
      accessToken() {
        return token;
      },
      async refresh(_lease, rejected) {
        assert.equal(rejected, "access-old");
        assert.equal(f.rows.get("new-1").phase, "paused");
        assert.equal(
          JSON.stringify(f.rows.get("new-1")).includes(rejected),
          false,
        );
        token = "access-new";
      },
    },
    async (_url, init) => {
      assert.equal(f.rows.get("new-1").phase, "submitting");
      posted.push(init.headers.Authorization);
      return posted.length === 1
        ? json({ error: "zotero_oidc_invalid_token" }, 401)
        : json({ code: 0, data: "created-pdf" });
    },
  );
  try {
    await f.queue.ready();
    await f.queue.enqueue(details());
    await turn();
    assert.deepEqual(posted, ["Bearer access-old", "Bearer access-new"]);
    assert.equal(f.rows.get("new-1").pdfId, "created-pdf");
  } finally {
    await f.finish();
  }
});

test("a paused create still reserves its attachment while the rejected token is refreshing", async () => {
  const refreshing = gate();
  const refreshed = gate();
  let attempts = 0;
  const f = queueFixture([], {
    create() {
      if (++attempts === 1)
        throw new CreateTokenRejected(async () => {
          refreshing.resolve();
          await refreshed.promise;
        });
      return "created-pdf";
    },
    progress() {
      throw new OidcError("fixture_stop");
    },
  });
  try {
    await f.queue.ready();
    await f.queue.enqueue(details());
    await refreshing.promise;
    assert.equal(f.rows.get("new-1").phase, "paused");
    await f.queue.enqueue(details());
    assert.deepEqual([...f.rows.keys()], ["new-1"]);
    refreshed.resolve();
    await turn();
    assert.equal(attempts, 2);
    assert.deepEqual([...f.rows.keys()], ["new-1"]);
    assert.equal(f.rows.get("new-1").pdfId, "created-pdf");
  } finally {
    refreshed.resolve();
    await f.finish();
  }
});

test("invalidation during create response parsing keeps the durable submission uncertain", async () => {
  const parsing = gate();
  const done = gate();
  const f = queueFixture([], {
    create: () => client.request("/backend-babel-pdf", "POST", {}),
  });
  const client = new ZoteroApiClient(
    "https://api.example/zotero",
    {
      ...f.session,
      accessToken: () => "access-old",
      refresh() {
        assert.fail("a stale response cannot authorize refresh");
      },
    },
    async () => ({
      status: 401,
      json() {
        parsing.resolve();
        return done.promise;
      },
    }),
  );
  try {
    await f.queue.ready();
    await f.queue.enqueue(details());
    await parsing.promise;
    f.invalidate();
    done.resolve({ error: "zotero_oidc_invalid_token" });
    await turn();
    const row = f.rows.get("new-1");
    assert.equal(row.phase, "submitting");
    const restarted = queueFixture([row]);
    try {
      await restarted.queue.ready();
      assert.equal(restarted.rows.get(row.id).phase, "submissionUnknown");
    } finally {
      await restarted.finish();
    }
  } finally {
    done.resolve({});
    await f.finish();
  }
});

test("a crash before committing the pointer clear can recover once from the old credential", async () => {
  const clearing = gate();
  const commit = gate();
  let clears = 0;
  const f = refreshFixture(
    {},
    {
      beforeClear() {
        if (++clears === 1) {
          clearing.resolve();
          return commit.promise;
        }
      },
    },
  );
  const original = f.session.startup();
  await clearing.promise;
  assert.deepEqual(f.pointer(), binding);
  assert.deepEqual(f.credential(), f.original);
  const recovered = f.restart();
  try {
    await recovered.startup();
    assert.equal(f.events.filter((event) => event === "grant").length, 2);
    assert.equal(recovered.status, "NeedsLogin");
    assert.equal(f.pointer(), null);
  } finally {
    commit.resolve();
    await original;
    await recovered.dispose();
    await f.session.dispose();
  }
});

test("confirmed invalid grant on restart after unknown rotation clears the previous binding", async () => {
  let grants = 0;
  const f = refreshFixture({
    async refresh() {
      throw new OidcError(
        ++grants === 1 ? "oauth_response_unknown" : "oauth_invalid_grant",
      );
    },
  });
  let recovered;
  try {
    f.access.accessTokenExpiresAtMs = Date.now() + 600_000;
    await f.session.login();
    const lease = f.session.capture();
    await assert.rejects(
      f.session.refresh(lease, "a1"),
      /oauth_response_unknown/,
    );
    assert.deepEqual(f.pointer(), binding);
    assert.deepEqual(f.credential(), f.original);
    recovered = f.restart();
    await recovered.startup();
    assert.equal(recovered.status, "NeedsLogin");
    assert.equal(f.pointer(), null);
    assert.equal(f.credential(), null);
    assert.equal(f.events.includes("revoke"), false);
    assert.equal(grants, 2);
  } finally {
    await recovered?.dispose();
    await f.session.dispose();
  }
});

test("unknown rotation does not replay the old refresh token on repeated unexpired 401 reads", async () => {
  let grants = 0;
  let membershipRejections = 0;
  let apiReads = 0;
  let failMembership = false;
  const f = refreshFixture({
    async refresh() {
      grants++;
      throw new OidcError("oauth_response_unknown");
    },
    async membership() {
      if (!failMembership) return { tier: "pro", expiresAt: null };
      membershipRejections++;
      throw new OidcError("membership_invalid_token");
    },
  });
  const api = new ZoteroApiClient(
    "https://api2.immersivetranslate.com/v1/zotero",
    f.session,
    async () => {
      apiReads++;
      return new Response(
        JSON.stringify({ error: "zotero_oidc_invalid_token" }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      );
    },
  );
  try {
    f.access.accessTokenExpiresAtMs = Date.now() + 600_000;
    await f.session.login();
    await f.session.refreshProfile();
    assert.equal(grants, 0);
    failMembership = true;
    const lease = f.session.capture();
    await assert.rejects(
      api.request("/pdf/p1/process", "GET", undefined, undefined, lease),
      /oauth_response_unknown/,
    );
    assert.equal(grants, 1);
    assert.equal(apiReads, 1);
    assert.equal(f.session.status, "Ready");
    await assert.rejects(
      api.request("/pdf/p1/process", "GET", undefined, undefined, lease),
      /oauth_response_unknown/,
    );
    await assert.rejects(
      api.request("/pdf/p1/process", "GET", undefined, undefined, lease),
      /oauth_response_unknown/,
    );
    await f.session.refreshProfile();
    await f.session.refreshProfile();
    assert.equal(
      grants,
      1,
      "must never replay the old refresh token while unexpired rotation is unknown",
    );
    assert.equal(apiReads, 3);
    assert.equal(membershipRejections, 2);
    assert.equal(f.session.status, "Ready");
    assert.deepEqual(f.pointer(), binding);
    assert.deepEqual(f.credential(), f.original);
  } finally {
    await f.session.dispose();
  }
});

test("ZoteroApiClient aborts hung API requests, hung JSON bodies, and hung file transfers at their per-request timeout", async () => {
  const f = refreshFixture();
  const signals = [];
  let mode = "hang-fetch";
  const api = new ZoteroApiClient(
    "https://api2.immersivetranslate.com/v1/zotero",
    f.session,
    async (_url, init) => {
      signals.push(init.signal);
      if (mode === "hang-fetch") return await new Promise(() => {});
      if (mode === "hang-body") {
        return {
          ok: true,
          status: 200,
          redirected: false,
          json: () => new Promise(() => {}),
        };
      }
      return new Response(JSON.stringify({ code: 0, data: { ok: true } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
    { requestMs: 25, fileMs: 25 },
  );
  try {
    f.access.accessTokenExpiresAtMs = Date.now() + 600_000;
    await f.session.login();
    const lease = f.session.capture();

    await assert.rejects(
      api.request("/pdf/p1/process", "GET", undefined, undefined, lease),
      /business_response_unknown/,
    );
    assert.equal(signals[0].aborted, true);

    mode = "hang-body";
    await assert.rejects(
      api.request("/pdf/p1/process", "GET", undefined, undefined, lease),
      /business_response_unknown/,
    );
    assert.equal(signals[1].aborted, true);

    mode = "hang-fetch";
    await assert.rejects(
      api.file("https://files.example/result.pdf", "GET", lease.signal),
      /file_transfer_failed/,
    );
    assert.equal(signals[2].aborted, true);
    assert.equal(lease.signal.aborted, false);

    mode = "ok";
    const result = await api.request(
      "/pdf/p1/process",
      "GET",
      undefined,
      undefined,
      lease,
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(signals[3].aborted, false);
  } finally {
    await f.session.dispose();
  }
});
