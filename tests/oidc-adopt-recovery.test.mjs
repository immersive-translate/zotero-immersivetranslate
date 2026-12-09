import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { sourceModule } from "./load-typescript.mjs";

const types = await import(await sourceModule("types"));
const { OidcTaskQueue } = await import(await sourceModule("task-queue"));
const { OidcStateStore } = await import(await sourceModule("state-store"));
const { OidcSessionOwner } = await import(await sourceModule("session-owner"));
const binding = {
  environment: "test",
  issuer: "https://issuer.example",
  clientId: "fixture",
  sub: "A",
};
const originalPdfId = "old-original-id";
const existingTaskId = "existing-task";
const selectLegacy = "#select-legacy";
const clear = "#clearQueue";
const retry = "#retry";
const abandon = "#abandon";

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const turn = () => new Promise((resolve) => setImmediate(resolve));

function moduleFixture(path, dependencies, globals) {
  const file = new URL(`../src/modules/${path}.ts`, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  });
  const exports = {};
  vm.runInNewContext(
    outputText,
    {
      ...globals,
      AbortController,
      exports,
      require(name) {
        assert.ok(
          Object.hasOwn(dependencies, name),
          `Unexpected dependency: ${name}`,
        );
        return dependencies[name];
      },
    },
    { filename: file.pathname },
  );
  return exports;
}

async function fixture(
  t,
  { submissionPdfId, existingTask = false, createGate } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "imt-adopt-recovery-"));
  const databasePath = join(directory, "state.sqlite");
  let db = new DatabaseSync(databasePath);
  const requests = [],
    deletes = [],
    pageReads = [],
    submissionProgressCheckpoints = [],
    deliveries = [];
  let failInsert = false,
    failInsertReceipt = false,
    failPage = false,
    submittedCheckpointFailure,
    submissionComplete = false;
  let inserted, deleted, savedSubmission;
  const newStore = () =>
    new OidcStateStore({
      async queryAsync(sql, params = []) {
        if (sql.startsWith("SELECT * FROM oidc_tasks")) {
          pageReads.push(params[2]);
          if (failPage) throw new Error("SQLITE_IOERR");
        }
        if (sql.startsWith("INSERT INTO oidc_tasks")) {
          if (failInsert) throw new Error("SQLITE_FULL");
          inserted = params[0];
        }
        if (sql.startsWith("DELETE FROM oidc_tasks")) deleted = params[0];
        if (
          sql.startsWith("UPDATE oidc_tasks SET phase=?,pdf_id=?") &&
          params[0] === "submitted" &&
          params[1] === submissionPdfId
        ) {
          if (submittedCheckpointFailure === "rollback")
            throw new Error("SQLITE_IOERR");
          savedSubmission = true;
        }
        return db.prepare(sql).all(...params);
      },
      async valueQueryAsync(sql, params = []) {
        const row = db.prepare(sql).get(...params);
        return row ? Object.values(row)[0] : null;
      },
      async executeTransaction(work) {
        inserted = deleted = undefined;
        savedSubmission = false;
        db.exec("BEGIN");
        let result;
        try {
          result = await work();
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        if (deleted) deletes.push(deleted);
        if (
          (inserted && failInsertReceipt) ||
          (savedSubmission && submittedCheckpointFailure === "receipt")
        )
          throw new Error("SQLITE_IOERR");
        return result;
      },
      async closeDatabase() {
        db.close();
      },
    });
  let store = newStore(),
    current;
  t.after(async () => {
    createGate?.resolve();
    try {
      await (current ? current.dispose() : store.close());
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  await store.open();
  await store.setBinding(binding, () => {});
  if (existingTask)
    await store.save(
      {
        id: existingTaskId,
        owner: binding,
        phase: "paused",
        pdfId: originalPdfId,
        legacySource: null,
        details: {
          attachmentId: 2,
          parentItemId: null,
          libraryId: 1,
          attachmentFilename: "ordinary.pdf",
          targetLanguage: "zh-CN",
          results: { dual: { state: "notStarted" } },
          hidden: false,
          error: null,
        },
      },
      () => {},
      true,
    );

  const buttons = new Map(),
    prompts = [],
    confirmations = [],
    summaries = [],
    dialogs = [];
  const win = {
    addEventListener() {},
    setInterval() {},
    focus() {},
    confirm(text) {
      confirmations.push(text);
      return true;
    },
    prompt(text) {
      prompts.push(text);
      return "1";
    },
    alert(text) {
      summaries.push(text);
    },
    document: {
      querySelector(id) {
        return {
          addEventListener(_event, listener) {
            buttons.set(id, listener);
          },
        };
      },
    },
  };
  class Table {
    props = {};
    treeInstance = { selection: { selected: new Set() } };
    setContainerId() {
      return this;
    }
    setProp(key, value) {
      if (typeof key === "string") this.props[key] = value;
      return this;
    }
    render(index) {
      this.treeInstance.selection.selected =
        index === undefined ? new Set() : new Set([index]);
      return this;
    }
  }
  const addon = {
    data: {
      alive: true,
      config: { prefsPrefix: "fixture" },
      task: { translationTaskList: [] },
      prefsWindows: new Map(),
    },
  };
  const getString = (id, options) =>
    options?.args?.code ? `${id}:${options.args.code}` : id;
  const showDialog = ({ title, message }) => dialogs.push({ title, message });
  let nextId = 0;
  const globals = {
    addon,
    crypto: { randomUUID: () => `task-${++nextId}` },
    Zotero: {
      Items: { get: (id) => ({ id, libraryID: 1 }) },
      Promise: { defer: deferred, delay: turn },
      getMainWindow: () => ({
        openDialog(_url, _name, _flags, args) {
          args._initPromise.resolve();
          return win;
        },
      }),
    },
    ztoolkit: { VirtualizedTable: Table },
  };
  const locale = { getString },
    dialog = { showDialog };
  const { OidcEngine, notifyOidcError } = moduleFixture(
    "oidc/engine",
    {
      "../../utils/prefs": {},
      "../../utils/dialog": dialog,
      "../../utils/locale": locale,
      "./network-warning": {},
      "./account-pane": {},
      "./release-config": {},
      "./types": types,
      "./host-adapter": {},
      "./state-store": {},
      "./session-owner": { OidcSessionOwner },
      "./task-queue": {
        OidcTaskQueue: class extends OidcTaskQueue {
          constructor(state, session, operations) {
            super(
              state,
              session,
              submissionPdfId
                ? {
                    ...operations,
                    prepare: async () => ({}),
                    download: async (task, kind, lease) => {
                      deliveries.push([
                        "download",
                        task.pdfId,
                        kind,
                        lease.binding.sub,
                      ]);
                      return `${task.pdfId}_${kind}.pdf`;
                    },
                    import: async (task, path, lease) => {
                      deliveries.push([
                        "import",
                        task.pdfId,
                        path,
                        lease.binding.sub,
                      ]);
                      return 101;
                    },
                    postprocess: async () => {},
                    cleanup: async () => {},
                  }
                : operations,
            );
          }
        },
      },
      "./api-client": {
        ZoteroApiClient: class {
          async request(path, method, _body, _query, lease) {
            requests.push([method, path, lease.binding.sub]);
            if (
              submissionPdfId &&
              method === "POST" &&
              path === "/backend-babel-pdf"
            ) {
              await createGate?.promise;
              return submissionPdfId;
            }
            if (
              submissionPdfId &&
              method === "GET" &&
              path === `/pdf/${submissionPdfId}/process`
            ) {
              const row = db
                .prepare("SELECT phase, pdf_id FROM oidc_tasks WHERE pdf_id=?")
                .get(submissionPdfId);
              submissionProgressCheckpoints.push(row && { ...row });
              return {
                status: "ok",
                overall_progress: submissionComplete ? 100 : 20,
                currentStageName: "working",
              };
            } else if (
              method !== "GET" ||
              path !== `/pdf/${originalPdfId}/process`
            ) {
              throw new Error(`Unexpected request: ${method} ${path}`);
            }
            return {
              status: "ok",
              overall_progress: 20,
              currentStageName: "working",
            };
          }
        },
      },
    },
    globals,
  );
  const tokens = (sub) => ({
    sub,
    accessToken: "synthetic",
    refreshToken: "synthetic",
    nonce: "synthetic",
  });
  const newEngine = () =>
    new OidcEngine(
      {
        credentials: {
          read: () => ({ refreshToken: "synthetic", nonce: "synthetic" }),
          save: async (_binding, _credential, valid) => valid(),
          remove: async (_binding, valid) => valid(),
          settled: () => Promise.resolve(),
        },
      },
      store,
      binding,
      {
        refresh: async (owner) => tokens(owner.sub),
        cancel: async () => {},
        revoke: async () => {},
        login: async () => tokens("B"),
      },
    );
  current = newEngine();
  await current.restoreSession();
  const engine = { engine: () => current, notifyOidcError };
  const picker = moduleFixture(
    "translate/persistence",
    {
      "./store": {
        getTaskKeys: () => ["fixture-old-1"],
        getTaskText: () =>
          JSON.stringify({
            pdfId: originalPdfId,
            attachmentId: 1,
            attachmentFilename: "old.pdf",
            targetLanguage: "zh-CN",
            translateMode: "dual",
          }),
      },
      "../oidc/engine": engine,
      "../oidc/types": types,
      "../../utils/locale": locale,
    },
    globals,
  );
  const { showTaskManager } = moduleFixture(
    "translate/task-manager",
    {
      "../../utils/window": { isWindowAlive: () => true },
      "../../../package.json": { config: { addonRef: "fixture" } },
      "../../utils/locale": locale,
      "../oidc/engine": engine,
      "../../config": {},
      "../language": {},
      "../../utils/dialog": dialog,
      "./task": {
        retryNewTask: () =>
          assert.fail("Storage Retry must not retry a submission"),
      },
      "../../utils/const": {},
      "./persistence": picker,
    },
    globals,
  );
  await showTaskManager();
  const table = addon.data.task.tableHelper;
  return {
    get current() {
      return current;
    },
    get store() {
      return store;
    },
    requests,
    deletes,
    pageReads,
    prompts,
    confirmations,
    summaries,
    dialogs,
    submissionProgressCheckpoints,
    deliveries,
    click: (button) => buttons.get(button)(),
    refresh: () => showTaskManager(),
    async restart() {
      await current.dispose();
      current = undefined;
      db = new DatabaseSync(databasePath);
      store = newStore();
      await store.open();
      current = newEngine();
      await current.restoreSession();
      await showTaskManager();
    },
    rowCount: () => table.props.getRowCount(),
    projected: () => addon.data.task.translationTaskList,
    select(index) {
      table.treeInstance.selection.selected = new Set([index]);
    },
    selectTask(id) {
      const index = addon.data.task.translationTaskList.findIndex(
        (task) => task.localTaskId === id,
      );
      assert.notEqual(index, -1, `${id} must be available to select`);
      this.select(index);
    },
    rows: () =>
      db
        .prepare(
          "SELECT local_task_id AS id, subject, phase, pdf_id AS pdfId, legacy_source AS legacySource FROM oidc_tasks ORDER BY local_task_id",
        )
        .all()
        .map((row) => ({ ...row })),
    hidden(id) {
      const row = db
        .prepare("SELECT details_json FROM oidc_tasks WHERE local_task_id=?")
        .get(id);
      return row && JSON.parse(row.details_json).hidden;
    },
    failInsert(value) {
      failInsert = value;
    },
    failInsertReceipt(value) {
      failInsertReceipt = value;
    },
    failPage(value) {
      failPage = value;
    },
    failSubmittedCheckpoint(mode) {
      submittedCheckpointFailure = mode;
    },
    completeSubmission() {
      submissionComplete = true;
    },
  };
}

test("a failed Reconnect INSERT makes empty Retry local-only; reconnect explicitly to the original ID after storage recovers", async (t) => {
  const f = await fixture(t);
  const progressRequest = ["GET", `/pdf/${originalPdfId}/process`, "A"];
  f.failInsert(true);
  await f.click(selectLegacy);
  assert.deepEqual(f.confirmations, ["oidc-legacy-confirm"]);
  assert.match(f.summaries[0], /oidc-legacy-failed:state_retry_required/);
  assert.deepEqual(f.requests, [progressRequest]);
  assert.deepEqual(f.rows(), []);
  assert.equal(f.rowCount(), 0);
  assert.equal(f.current.queue.storageRecoveryNeeded, true);

  await f.click(selectLegacy);
  assert.equal(
    f.prompts.length,
    1,
    "reconnect is not retried before the local list is restored",
  );
  assert.deepEqual(f.requests, [progressRequest]);

  f.failInsert(false);
  f.failPage(true);
  await f.click(retry);
  assert.equal(f.current.queue.storageRecoveryNeeded, true);
  assert.equal(f.rowCount(), 0);
  assert.deepEqual(f.requests, [progressRequest]);

  f.failPage(false);
  await f.click(retry);
  assert.equal(f.current.queue.storageRecoveryNeeded, false);
  assert.equal(f.rowCount(), 0);
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(f.requests, [progressRequest]);
  assert.deepEqual(f.confirmations, ["oidc-legacy-confirm"]);

  await f.click(selectLegacy);
  assert.match(f.summaries.at(-1), /oidc-legacy-adopted/);
  assert.equal(f.rowCount(), 1);
  assert.deepEqual(f.rows(), [
    {
      id: "task-2",
      subject: "A",
      phase: "submitted",
      pdfId: originalPdfId,
      legacySource: JSON.stringify([
        "test",
        "fixture.task:fixture-old-1",
        1,
        originalPdfId,
      ]),
    },
  ]);
  await f.click(selectLegacy);
  assert.match(f.summaries.at(-1), /oidc-legacy-already-adopted/);
  assert.equal(f.rows().length, 1);
  assert.ok(f.requests.length >= 2);
  assert.ok(
    f.requests.every(
      ([method, path, sub]) =>
        method === "GET" && path === progressRequest[1] && sub === "A",
    ),
  );
});

test("switching accounts discards the old session's failed adoption recovery state", async (t) => {
  const f = await fixture(t);
  f.failInsert(true);
  await f.click(selectLegacy);
  const oldLease = f.current.session.capture();
  assert.equal(f.current.queue.storageRecoveryNeeded, true);

  await f.current.session.logout();
  f.failInsert(false);
  await f.current.session.login();
  assert.equal(f.current.session.capture().binding.sub, "B");
  await assert.rejects(f.current.recoverTaskStorage(oldLease), /stale_session/);
  assert.equal(f.current.queue.storageRecoveryNeeded, false);
  assert.equal(f.current.queue.recoveryError, undefined);
  await f.refresh();
  const reads = [...f.pageReads];
  await f.click(retry);
  assert.deepEqual(
    f.pageReads,
    reads,
    "B's Retry has no recovery work inherited from A",
  );
  assert.equal(f.dialogs.at(-1).title, "task-select-tip");
  assert.deepEqual(f.requests, [["GET", `/pdf/${originalPdfId}/process`, "A"]]);
  assert.deepEqual(f.rows(), []);
  assert.equal(f.rowCount(), 0);
});

test("Abandon reports an acknowledged deletion separately from a list reload failure; Retry does not delete again", async (t) => {
  const f = await fixture(t);
  const draft = {
    attachmentId: 2,
    attachmentFilename: "draft.pdf",
    targetLanguage: "zh-CN",
    translateMode: "dual",
    translateModel: "fixture",
  };
  await f.store.save(
    {
      id: "remaining",
      owner: binding,
      phase: "paused",
      pdfId: null,
      legacySource: null,
      details: {
        attachmentId: 1,
        parentItemId: null,
        libraryId: 1,
        attachmentFilename: "remaining.pdf",
        targetLanguage: "zh-CN",
        results: { dual: { state: "notStarted" } },
        hidden: false,
        error: null,
      },
    },
    () => {},
    true,
  );
  // The first INSERT is durable but its reply is lost, so the failed draft still needs to be deleted.
  f.failInsertReceipt(true);
  await assert.rejects(f.current.enqueue(draft), /state_io/);
  f.failInsertReceipt(false);
  assert.ok(f.rows().some((row) => row.id === "task-1"));
  await f.refresh();
  assert.equal(f.rowCount(), 1);
  f.select(0);

  f.failPage(true);
  await f.click(abandon);
  assert.deepEqual(f.confirmations, ["oidc-abandon-confirm"]);
  assert.deepEqual(f.deletes, ["task-1"]);
  assert.deepEqual(
    f.rows().map((row) => row.id),
    ["remaining"],
  );
  assert.equal(f.rowCount(), 0);
  assert.equal(f.current.queue.storageRecoveryNeeded, true);
  assert.deepEqual(f.dialogs.at(-1), {
    title: "oidc-abandon-list-recovery-title",
    message: "oidc-abandon-list-recovery-message",
  });
  await f.click(retry);
  assert.equal(f.current.queue.storageRecoveryNeeded, true);
  assert.deepEqual(f.deletes, ["task-1"]);

  f.failPage(false);
  await f.click(retry);
  assert.equal(f.current.queue.storageRecoveryNeeded, false);
  assert.equal(f.rowCount(), 1);
  assert.deepEqual(f.deletes, ["task-1"]);
  assert.deepEqual(f.confirmations, ["oidc-abandon-confirm"]);
  assert.deepEqual(f.requests, []);
});

test("Retry checkpoints the received create ID before querying it; it never resubmits", async (t) => {
  const pdfId = "created-original-id";
  const f = await fixture(t, { submissionPdfId: pdfId });
  f.failSubmittedCheckpoint("rollback");
  await f.current.enqueue({
    attachmentId: 1,
    attachmentFilename: "draft.pdf",
    targetLanguage: "zh-CN",
    translateMode: "dual",
  });
  await turn();
  await f.refresh();
  assert.deepEqual(f.requests, [["POST", "/backend-babel-pdf", "A"]]);
  assert.deepEqual(f.rows(), [
    {
      id: "task-1",
      subject: "A",
      phase: "submitting",
      pdfId: null,
      legacySource: null,
    },
  ]);
  assert.equal(f.current.queue.storageRecoveryNeeded, true);
  assert.equal(f.projected()[0].status, "failed");
  assert.equal(f.projected()[0].pdfId, pdfId);

  f.failSubmittedCheckpoint();
  f.failPage(true);
  f.select(0);
  await f.click(retry);
  assert.equal(
    f.rowCount(),
    0,
    "a failed scan must not publish a partial recovery",
  );
  assert.equal(f.current.queue.storageRecoveryNeeded, true);
  assert.equal(f.requests.length, 1);

  f.failPage(false);
  await f.click(retry);
  assert.deepEqual(f.rows(), [
    { id: "task-1", subject: "A", phase: "paused", pdfId, legacySource: null },
  ]);
  assert.equal(f.rowCount(), 1);
  assert.equal(
    f.requests.length,
    1,
    "empty-list Retry only checkpoints the received ID",
  );

  f.select(0);
  await f.click(retry);
  assert.deepEqual(f.submissionProgressCheckpoints[0], {
    phase: "paused",
    pdf_id: pdfId,
  });
  assert.equal(f.current.queue.storageRecoveryNeeded, false);
  assert.deepEqual(f.rows(), [
    {
      id: "task-1",
      subject: "A",
      phase: "submitted",
      pdfId,
      legacySource: null,
    },
  ]);
  assert.deepEqual(f.confirmations, []);
  assert.deepEqual(
    f.requests.filter(([method]) => method === "POST"),
    [["POST", "/backend-babel-pdf", "A"]],
  );
  assert.ok(
    f.requests
      .slice(1)
      .every(
        ([method, path, sub]) =>
          method === "GET" && path === `/pdf/${pdfId}/process` && sub === "A",
      ),
  );
});

test("another known-ID Retry reopens writes without letting Clear hide a rolled-back create checkpoint", async (t) => {
  const pdfId = "created-original-id";
  const newTaskId = "task-1";
  const post = ["POST", "/backend-babel-pdf", "A"];
  const ordinaryProgress = `/pdf/${originalPdfId}/process`;
  const f = await fixture(t, { submissionPdfId: pdfId, existingTask: true });
  f.failSubmittedCheckpoint("rollback");
  await f.current.enqueue({
    attachmentId: 1,
    attachmentFilename: "draft.pdf",
    targetLanguage: "zh-CN",
    translateMode: "dual",
  });
  await turn();
  await f.refresh();
  assert.deepEqual(f.requests, [post]);
  assert.deepEqual(
    f.rows().find((row) => row.id === newTaskId),
    {
      id: newTaskId,
      subject: "A",
      phase: "submitting",
      pdfId: null,
      legacySource: null,
    },
  );
  assert.equal(f.rowCount(), 2);
  assert.equal(f.current.queue.storageRecoveryNeeded, true);

  f.failSubmittedCheckpoint();
  f.selectTask(existingTaskId);
  await f.click(retry);
  assert.equal(
    f.rows().find((row) => row.id === existingTaskId).phase,
    "submitted",
    "B can write after its own storage retry",
  );
  assert.deepEqual(
    f.requests,
    [post, ["GET", ordinaryProgress, "A"]],
    "A still needs checkpoint recovery before polling resumes",
  );
  assert.equal(f.current.queue.hasActiveAttachment(2), true);

  await f.click(clear);
  assert.equal(f.rowCount(), 1);
  assert.equal(f.projected()[0].localTaskId, newTaskId);
  assert.equal(f.projected()[0].pdfId, pdfId);
  assert.equal(f.hidden(newTaskId), false);
  assert.equal(f.hidden(existingTaskId), true);
  assert.deepEqual(f.confirmations, ["oidc-clear-confirm"]);

  f.selectTask(newTaskId);
  await f.click(retry);
  await turn();
  assert.deepEqual(
    f.submissionProgressCheckpoints[0],
    { phase: "paused", pdf_id: pdfId },
    "A's original ID is durably checkpointed before its first query",
  );
  assert.equal(f.current.queue.storageRecoveryNeeded, false);
  assert.equal(f.rows().find((row) => row.id === newTaskId).phase, "submitted");
  assert.equal(f.hidden(existingTaskId), true);
  assert.ok(
    f.requests.filter(([, path]) => path === ordinaryProgress).length > 1,
    "B resumes background polling while hidden",
  );

  const beforeRestart = f.requests.length;
  await f.restart();
  assert.equal(f.rowCount(), 1);
  assert.equal(f.projected()[0].pdfId, pdfId);
  assert.equal(f.hidden(existingTaskId), true);
  assert.equal(
    f.current.queue.hasActiveAttachment(2),
    true,
    "the clear does not release B's attachment dedup",
  );
  f.completeSubmission();
  await turn();
  await f.refresh();
  assert.ok(
    f.requests
      .slice(beforeRestart)
      .some(
        ([method, path, sub]) =>
          method === "GET" && path === `/pdf/${pdfId}/process` && sub === "A",
      ),
  );
  assert.deepEqual(f.deliveries, [
    ["download", pdfId, "dual", "A"],
    ["import", pdfId, `${pdfId}_dual.pdf`, "A"],
  ]);
  assert.equal(f.rowCount(), 1);
  assert.equal(f.projected()[0].resultAttachmentId, 101);
  assert.deepEqual(
    f.rows().map((row) => row.id),
    [existingTaskId],
  );
  assert.deepEqual(
    f.requests.filter(([method]) => method === "POST"),
    [post],
  );
});

test("a committed create with a lost receipt is handed back to polling without reversing an earlier Clear", async (t) => {
  const pdfId = "created-original-id";
  const newTaskId = "task-1";
  const post = ["POST", "/backend-babel-pdf", "A"];
  const createGate = deferred();
  const f = await fixture(t, {
    submissionPdfId: pdfId,
    existingTask: true,
    createGate,
  });
  f.failSubmittedCheckpoint("receipt");
  await f.current.enqueue({
    attachmentId: 1,
    attachmentFilename: "draft.pdf",
    targetLanguage: "zh-CN",
    translateMode: "dual",
  });
  await turn();
  await f.refresh();
  assert.deepEqual(f.requests, [post]);
  assert.equal(f.rowCount(), 2);
  await f.click(clear);
  assert.equal(f.rowCount(), 0);
  assert.equal(f.hidden(newTaskId), true);
  assert.equal(f.hidden(existingTaskId), true);

  createGate.resolve();
  await turn();
  await f.refresh();
  assert.deepEqual(
    f.rows().find((row) => row.id === newTaskId),
    {
      id: newTaskId,
      subject: "A",
      phase: "submitted",
      pdfId,
      legacySource: null,
    },
  );
  assert.equal(
    f.hidden(newTaskId),
    true,
    "the original clear made it into the committed checkpoint",
  );
  assert.equal(
    f.rowCount(),
    1,
    "the unconfirmed checkpoint is actionable despite the earlier Clear",
  );
  assert.equal(f.projected()[0].pdfId, pdfId);
  assert.equal(f.projected()[0].status, "failed");
  assert.deepEqual(
    f.requests,
    [post],
    "no poll runs while the checkpoint is unconfirmed",
  );

  f.failSubmittedCheckpoint();
  f.completeSubmission();
  const reports = f.dialogs.length;
  f.selectTask(newTaskId);
  await f.click(retry);
  await turn();
  await f.refresh();
  assert.equal(f.current.queue.storageRecoveryNeeded, false);
  assert.equal(
    f.dialogs.length,
    reports,
    "Retry must not treat the now-hidden, confirmed ID as unavailable",
  );
  assert.deepEqual(f.requests, [post, ["GET", `/pdf/${pdfId}/process`, "A"]]);
  assert.deepEqual(f.submissionProgressCheckpoints, [
    { phase: "submitted", pdf_id: pdfId },
  ]);
  assert.deepEqual(f.deliveries, [
    ["download", pdfId, "dual", "A"],
    ["import", pdfId, `${pdfId}_dual.pdf`, "A"],
  ]);
  assert.equal(
    f.rowCount(),
    0,
    "the confirmed task can deliver in the background while hidden",
  );
  assert.equal(
    f.rows().find((row) => row.id === existingTaskId).phase,
    "paused",
  );
  assert.equal(f.hidden(existingTaskId), true);
  assert.deepEqual(f.deletes, [newTaskId]);
  assert.deepEqual(f.confirmations, ["oidc-clear-confirm"]);
});
