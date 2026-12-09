import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { sourceModule } from "./load-typescript.mjs";

const types = await import(await sourceModule("types"));
const { OidcError } = types;
const { OidcTaskQueue } = await import(await sourceModule("task-queue"));
const { OidcSessionOwner } = await import(await sourceModule("session-owner"));
const binding = {
  environment: "test",
  issuer: "https://issuer.example",
  clientId: "test",
  sub: "A",
};
const progressDone = {
  status: "ok",
  overall_progress: 100,
  currentStageName: "done",
};
const progressRunning = {
  status: "ok",
  overall_progress: 20,
  currentStageName: "working",
};
const turn = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function checkpoint(id, phase, options = {}) {
  return {
    id,
    phase,
    owner: { ...binding, sub: options.sub ?? binding.sub },
    pdfId: options.pdfId ?? null,
    legacySource: null,
    details: {
      attachmentId: options.attachmentId ?? 1,
      parentItemId: null,
      libraryId: 1,
      attachmentFilename: `${id}.pdf`,
      targetLanguage: "zh-CN",
      hidden: options.hidden ?? false,
      error: null,
      results: {
        dual: options.imported
          ? { state: "imported", attachmentId: 123 }
          : { state: "notStarted" },
      },
    },
  };
}
function sessionFixture() {
  let generation = 1,
    sub = binding.sub,
    authenticated = true;
  let controller = new AbortController();
  return {
    capture() {
      if (!authenticated) throw new OidcError("login_required");
      return {
        generation,
        signal: controller.signal,
        binding: { ...binding, sub },
      };
    },
    assert(lease) {
      if (
        !authenticated ||
        lease.signal.aborted ||
        lease.generation !== generation ||
        lease.binding.sub !== sub
      ) {
        throw new OidcError("stale_session");
      }
    },
    move(nextSubject) {
      controller.abort();
      controller = new AbortController();
      generation++;
      authenticated = nextSubject !== null;
      sub = nextSubject;
    },
  };
}
function queueFixture(initial, overrides = {}) {
  const session = sessionFixture();
  const rows = new Map(initial.map((task) => [task.id, structuredClone(task)]));
  const events = [],
    timers = [];
  let visible = [],
    finished = [],
    n = 0,
    failure,
    activeBinding = binding;
  let tail = Promise.resolve();
  function serial(work) {
    const next = tail.then(work);
    tail = next.catch(() => undefined);
    return next;
  }
  const store = {
    async activeBinding() {
      return activeBinding;
    },
    setBinding(value, valid) {
      return serial(() => {
        valid();
        activeBinding = value;
      });
    },
    page(owner, after) {
      return serial(async () => {
        await overrides.beforePage?.(owner, after);
        if (failure) throw failure;
        return [...rows.values()]
          .filter((row) => row.owner.sub === owner.sub && row.id > after)
          .sort((a, b) => a.id.localeCompare(b.id))
          .slice(0, 100)
          .map((row) => structuredClone(row));
      });
    },
    save(task, valid, insert) {
      return serial(async () => {
        valid();
        if (failure) throw failure;
        await overrides.beforeSave?.(task, insert);
        valid();
        if (failure) throw failure;
        assert.equal(
          rows.has(task.id),
          !insert,
          `unexpected write for ${task.id}`,
        );
        rows.set(task.id, structuredClone(task));
        return true;
      });
    },
    hide(ids, pause, valid) {
      return serial(() => {
        valid();
        overrides.onHide?.(ids);
        for (const id of ids) {
          const row = rows.get(id);
          if (!row || row.phase.startsWith("legacy")) continue;
          row.details.hidden = true;
          if (pause.includes(id)) row.phase = "paused";
          events.push(`hidden:${id}`);
        }
      });
    },
    finish(task, abandoned, valid, unconfirmedInsert) {
      return serial(async () => {
        valid();
        if (failure) throw failure;
        await overrides.beforeFinish?.(task);
        valid();
        if (failure) throw failure;
        assert.ok(rows.has(task.id) || (abandoned && unconfirmedInsert));
        if (task.legacySource)
          rows.set(task.id, {
            ...structuredClone(task),
            phase: abandoned ? "legacyAbandoned" : "legacyCompleted",
            details: null,
          });
        else rows.delete(task.id);
        events.push(`${abandoned ? "abandon" : "finish"}:${task.id}`);
      });
    },
    retryStorage(valid) {
      return serial(() => {
        valid();
        events.push("storage-retry");
        failure = undefined;
      });
    },
  };
  const operations = {
    async prepare(task) {
      events.push(`prepare:${task.id}`);
      await overrides.prepare?.(task);
      return {};
    },
    async create() {
      events.push("create");
      return "new-pdf";
    },
    async progress(pdfId) {
      events.push(`progress:${pdfId}`);
      return overrides.progress?.(pdfId) ?? progressDone;
    },
    async download(task) {
      events.push(`download:${task.id}`);
      await overrides.download?.(task);
      return `/${task.id}.pdf`;
    },
    async import(task) {
      events.push(`import:${task.id}`);
      return 123;
    },
    async postprocess(id) {
      events.push(`postprocess:${id}`);
    },
    async cleanup(path) {
      events.push(`cleanup:${path}`);
    },
    diagnoseProjectionFailure() {
      events.push("projection-diagnostic");
      overrides.diagnoseProjectionFailure?.();
    },
    report(code) {
      events.push(`report:${code}`);
    },
    delay(ms) {
      const delay = deferred();
      timers.push(delay);
      events.push(`delay:${ms}`);
      return delay.promise;
    },
    project(tasks, _progress, _stages, _preparing, completed) {
      overrides.project?.(tasks, completed);
      visible = structuredClone(tasks);
      finished = [...completed];
    },
    id: () => `new-${++n}`,
  };
  const queue =
    overrides.createQueue?.(store, operations) ??
    new OidcTaskQueue(store, session, operations);
  const wake = async () => {
    while (timers.length) timers.shift().resolve();
    await turn();
  };
  return {
    queue,
    rows,
    events,
    session,
    wake,
    get visible() {
      return visible;
    },
    get finished() {
      return finished;
    },
    failStorage() {
      failure = new OidcError("state_full");
    },
    async dispose() {
      const done = queue.dispose();
      await wake();
      await done;
    },
  };
}

test("clear binds the initiating lease and IDs before its confirmation", async () => {
  const old = checkpoint("old", "paused");
  const other = checkpoint("other", "paused", { sub: "B" });
  const f = queueFixture([old, other]);
  try {
    await f.queue.ready();
    const lease = f.session.capture();
    await assert.rejects(
      f.queue.clear(lease, () => {
        f.session.move(null);
        f.queue.changed();
        f.session.move("B");
        return true;
      }),
      /stale_session/,
    );
    assert.equal(
      f.events.some((event) => event.startsWith("hidden:")),
      false,
    );
    assert.equal(
      f.rows.get("old").details.hidden || f.rows.get("other").details.hidden,
      false,
    );
    await f.queue.ready();
    await assert.rejects(f.queue.recoverStorage(lease), /stale_session/);
    assert.equal(f.events.includes("storage-retry"), false);
  } finally {
    await f.dispose();
  }

  const g = queueFixture([old], { progress: () => progressRunning });
  try {
    await g.queue.ready();
    let added;
    await g.queue.clear(g.session.capture(), () => {
      added = g.queue.enqueue(
        checkpoint("source", "paused", { attachmentId: 2 }).details,
      );
      return true;
    });
    await added;
    await turn();
    assert.equal(g.rows.get("old").details.hidden, true);
    assert.equal(g.rows.get("new-1").details.hidden, false);
  } finally {
    await g.dispose();
  }
});

test("restore reveals interrupted hidden preparation without reviving canceled or cleared paused work", async () => {
  const f = queueFixture([
    checkpoint("interrupted", "preparing", { hidden: true }),
    checkpoint("cleared", "paused", { hidden: true }),
    checkpoint("cancelled", "paused"),
  ]);
  try {
    await f.queue.ready();
    assert.deepEqual(
      f.visible.map((task) => task.id),
      ["cancelled", "interrupted"],
    );
    assert.equal(
      f.rows.get("interrupted").details.error,
      "manual_new_task_required",
    );
    assert.equal(f.rows.get("interrupted").details.hidden, false);
    assert.equal(f.rows.get("cleared").phase, "paused");
    assert.equal(f.rows.get("cleared").details.hidden, true);
    assert.equal(f.rows.get("cancelled").details.error, null);
    assert.deepEqual(f.events, []);
  } finally {
    await f.dispose();
  }
});

test("successful known-ID recovery wakes work waiting behind a write failure", async () => {
  const prep = deferred();
  const f = queueFixture(
    [checkpoint("known", "paused", { pdfId: "known-pdf" })],
    {
      prepare(task) {
        if (task.id === "new-1") return prep.promise;
      },
      progress: () => progressRunning,
    },
  );
  try {
    await f.queue.ready();
    await f.queue.enqueue(
      checkpoint("source", "paused", { attachmentId: 2 }).details,
    );
    await f.queue.enqueue(
      checkpoint("source", "paused", { attachmentId: 3 }).details,
    );
    f.failStorage();
    prep.resolve();
    await turn();
    assert.deepEqual(
      f.events.filter(
        (event) => event.startsWith("prepare:") || event === "create",
      ),
      ["prepare:new-1"],
    );
    await f.queue.resume("known", () =>
      assert.fail("known ID has no unconfirmed import"),
    );
    await turn();
    assert.ok(f.events.includes("prepare:new-2"));
    assert.equal(f.events.filter((event) => event === "create").length, 1);
  } finally {
    prep.resolve();
    await f.dispose();
  }
});

test("failed local finish preserves confirmed attachments and retry performs only local finish", async () => {
  let failOnce = true;
  const f = queueFixture(
    [
      checkpoint("old", "submitted", { pdfId: "known-pdf" }),
      checkpoint("pending-finish", "paused", {
        pdfId: "other-pdf",
        imported: true,
        attachmentId: 2,
      }),
      checkpoint("ordinary", "paused", { attachmentId: 3 }),
    ],
    {
      beforeFinish() {
        if (failOnce) {
          failOnce = false;
          f.failStorage();
        }
      },
      onHide(ids) {
        assert.ok(
          !ids.includes("old"),
          "completed projection has no durable row to hide",
        );
      },
    },
  );
  try {
    await f.queue.ready();
    await turn();
    assert.equal(f.rows.get("old").details.results.dual.attachmentId, 123);
    const paused = f.visible.find((task) => task.id === "old");
    assert.equal(paused.phase, "paused");
    assert.equal(paused.details.error, "state_full");
    assert.equal(paused.details.results.dual.attachmentId, 123);
    assert.deepEqual(f.finished, []);
    await f.queue.clear(
      f.session.capture(),
      () => true,
      new Set(["old", "pending-finish"]),
    );
    assert.deepEqual(f.visible.map((task) => task.id).sort(), [
      "old",
      "ordinary",
      "pending-finish",
    ]);
    const before = f.events.length;
    await f.queue.resume("old", () =>
      assert.fail(
        "confirmed attachment does not need a re-import confirmation",
      ),
    );
    assert.deepEqual(f.events.slice(before), ["storage-retry", "finish:old"]);
    assert.equal(f.rows.has("old"), false);
    assert.deepEqual(f.finished, ["old"]);
    assert.equal(
      f.visible.find((task) => task.id === "old").details.results.dual
        .attachmentId,
      123,
    );
    assert.equal(f.events.filter((event) => event === "import:old").length, 1);
    assert.equal(f.events.includes("create"), false);
    await f.queue.clear();
    assert.deepEqual(
      f.visible.map((task) => task.id),
      ["pending-finish"],
    );
    assert.equal(f.rows.get("pending-finish").details.hidden, false);
    assert.equal(f.rows.get("ordinary").details.hidden, true);
    assert.deepEqual(f.finished, []);
  } finally {
    await f.dispose();
  }
});

test("restored all-imported active checkpoints finish locally even when progress is unavailable", async () => {
  const f = queueFixture(
    [
      checkpoint("old", "awaitingDelivery", {
        pdfId: "known-pdf",
        imported: true,
      }),
    ],
    {
      progress: () =>
        assert.fail("no remote progress needed after confirmed import"),
    },
  );
  try {
    await f.queue.ready();
    await turn();
    assert.deepEqual(f.finished, ["old"]);
    assert.deepEqual(f.events, ["finish:old"]);
  } finally {
    await f.dispose();
  }
});

test("a projection failure after import cannot downgrade its checkpoint or cause re-import after restart", async () => {
  const blockedFinish = deferred();
  const imported = { state: "imported", attachmentId: 123 };
  const f = queueFixture(
    [checkpoint("old", "submitted", { pdfId: "known-pdf" })],
    {
      beforeFinish: () => blockedFinish.promise,
      project(tasks) {
        if (
          tasks.some((task) => task.details.results.dual.state === "imported")
        ) {
          throw new Error("another task's UI projection failed");
        }
      },
      diagnoseProjectionFailure() {
        throw new Error("the diagnostic sink is unavailable");
      },
    },
  );
  try {
    await f.queue.ready();
    await turn();
    assert.equal(f.rows.get("old").pdfId, "known-pdf");
    assert.equal(f.rows.get("old").phase, "awaitingDelivery");
    assert.deepEqual(f.rows.get("old").details.results.dual, imported);
    assert.ok(
      f.events.includes("postprocess:123"),
      "an already confirmed import can still be postprocessed",
    );
    assert.equal(
      f.events.filter((event) => event === "projection-diagnostic").length,
      1,
    );
    assert.equal(
      f.events.some((event) => event.startsWith("report:")),
      false,
    );

    const stopping = f.dispose();
    blockedFinish.resolve();
    await stopping;
    const restarted = queueFixture([...f.rows.values()]);
    try {
      await restarted.queue.ready();
      await turn();
      assert.deepEqual(restarted.events, ["finish:old"]);
      assert.deepEqual(restarted.visible[0].details.results.dual, imported);
    } finally {
      await restarted.dispose();
    }
  } finally {
    blockedFinish.resolve();
    await f.dispose();
  }
});

test("a projection failure after finish does not rewrite a legacy terminal row or permit retry", async () => {
  const task = checkpoint("old", "submitted", { pdfId: "known-pdf" });
  task.legacySource = "selected-source";
  const f = queueFixture([task], {
    project(_tasks, completed) {
      if (completed.has("old"))
        throw new Error("display failed after durable finish");
    },
  });
  try {
    await f.queue.ready();
    await turn();
    f.queue.changed(); // additional publication of the same broken projection
    assert.equal(f.rows.get("old").phase, "legacyCompleted");
    assert.equal(f.rows.get("old").pdfId, "known-pdf");
    assert.equal(f.rows.get("old").legacySource, "selected-source");
    assert.equal(f.rows.get("old").details, null);
    assert.equal(
      f.events.filter((event) => event === "projection-diagnostic").length,
      1,
    );
    assert.equal(
      f.events.some((event) => event.startsWith("report:")),
      false,
    );
    await assert.rejects(
      f.queue.resume("old", () =>
        assert.fail("must not retry a finished task"),
      ),
      /task_already_delivered/,
    );
    assert.equal(f.events.filter((event) => event === "import:old").length, 1);

    const restarted = queueFixture([...f.rows.values()]);
    try {
      await restarted.queue.ready();
      await turn();
      assert.deepEqual(restarted.events, []);
      assert.equal(restarted.rows.get("old").phase, "legacyCompleted");
    } finally {
      await restarted.dispose();
    }
  } finally {
    await f.dispose();
  }
});

test("slow downloads never occupy progress slots, and the delivery limit survives logout and shutdown", async () => {
  const slow = deferred();
  const tasks = Array.from({ length: 8 }, (_, i) =>
    checkpoint(`task-${i}`, "submitted", { pdfId: `pdf-${i}` }),
  );
  const f = queueFixture(tasks, { download: () => slow.promise });
  try {
    await f.queue.ready();
    await turn();
    assert.deepEqual(
      f.events.filter((event) => event.startsWith("progress:")),
      tasks.slice(0, 6).map((row) => `progress:${row.pdfId}`),
    );
    assert.equal(
      f.events.filter((event) => event.startsWith("download:")).length,
      6,
    );
    await f.wake();
    assert.deepEqual(
      f.events.filter((event) => event.startsWith("progress:")),
      tasks.map((row) => `progress:${row.pdfId}`),
    );
    assert.equal(
      f.events.filter((event) => event.startsWith("download:")).length,
      6,
      "later complete results wait for a delivery slot",
    );
    f.session.move(null);
    f.queue.changed();
    f.session.move("B");
    const readied = f.queue.ready();
    slow.resolve();
    await f.wake();
    await readied;
    assert.deepEqual(f.visible, []);
    assert.equal(
      f.events.filter((event) => event.startsWith("download:")).length,
      6,
    );
    assert.equal(
      f.events.some((event) =>
        /^(import|postprocess|finish|report):/.test(event),
      ),
      false,
    );
    assert.equal(
      f.events.filter((event) => event.startsWith("cleanup:")).length,
      6,
    );
  } finally {
    slow.resolve();
    await f.dispose();
  }

  const closingDownload = deferred();
  const g = queueFixture(tasks, { download: () => closingDownload.promise });
  try {
    await g.queue.ready();
    await turn();
    await g.wake();
    const stopping = g.dispose();
    closingDownload.resolve();
    await stopping;
    assert.equal(
      g.events.filter((event) => event.startsWith("download:")).length,
      6,
    );
    assert.equal(
      g.events.some((event) =>
        /^(import|postprocess|finish|report):/.test(event),
      ),
      false,
    );
  } finally {
    closingDownload.resolve();
    await g.dispose();
  }
});

function moduleFixture(path, dependencies, bindings) {
  const source = readFileSync(
    new URL(`../src/modules/${path}.ts`, import.meta.url),
    "utf8",
  );
  const output = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText;
  const exports = {};
  vm.runInNewContext(
    output,
    {
      ...bindings,
      AbortController,
      exports,
      require(name) {
        assert.ok(
          Object.hasOwn(dependencies, name),
          `Unexpected dependency ${name}`,
        );
        return dependencies[name];
      },
    },
    { filename: path },
  );
  return exports;
}

function engineFixture(adopt) {
  const session = sessionFixture();
  const addon = {
    data: { task: { translationTaskList: [] }, prefsWindows: new Map() },
  };
  const { OidcEngine } = moduleFixture(
    "oidc/engine",
    {
      "../../utils/prefs": {},
      "../../utils/dialog": {},
      "../../utils/locale": {},
      "./network-warning": {},
      "./account-pane": {},
      "./release-config": {},
      "./types": types,
      "./host-adapter": {},
      "./state-store": {},
      "./api-client": { ZoteroApiClient: class {} },
      "./session-owner": {
        OidcSessionOwner: class {
          constructor() {
            return session;
          }
        },
      },
      "./task-queue": {
        OidcTaskQueue: class {
          constructor(_store, _session, operations) {
            this.project = operations.project;
          }
          adopt = adopt;
        },
      },
    },
    {
      addon,
      Zotero: {
        Items: { get: (id) => (id === 1 ? { libraryID: 1 } : undefined) },
      },
    },
  );
  return {
    engine: new OidcEngine({ credentials: {} }, {}, binding, {}),
    session,
    addon,
  };
}
const legacy = (pdfId, attachmentId = 1) => ({
  pdfId,
  attachmentId,
  attachmentFilename: "old.pdf",
  targetLanguage: "zh-CN",
  translateMode: "dual",
});

test("a batch reports each source across a six-item boundary, independently of malformed, missing and failing records", async () => {
  const visited = [];
  const f = engineFixture(async (_details, pdfId, legacySource, lease) => {
    f.session.assert(lease);
    visited.push(pdfId);
    assert.equal(JSON.parse(legacySource)[0], binding.environment);
    if (pdfId === "unavailable") throw new OidcError("guard_unavailable");
    return pdfId !== "duplicate";
  });
  const values = [
    legacy("first"),
    "{",
    legacy("unavailable"),
    legacy(undefined),
    legacy("missing", 2),
    legacy("duplicate"),
    JSON.stringify(legacy("after-six")),
    legacy("last"),
  ];
  const results = await f.engine.adoptLegacy(
    values.map((value, i) => ({ source: `item-${i}`, read: () => value })),
    f.session.capture(),
  );
  assert.deepEqual(structuredClone(results), [
    { source: "item-0", status: "adopted" },
    { source: "item-1", status: "failed", code: "legacy_metadata_invalid" },
    { source: "item-2", status: "failed", code: "guard_unavailable" },
    { source: "item-3", status: "not_attempted", code: "no_pdf_id" },
    { source: "item-4", status: "failed", code: "attachment_missing" },
    { source: "item-5", status: "already_adopted" },
    { source: "item-6", status: "adopted" },
    { source: "item-7", status: "adopted" },
  ]);
  assert.deepEqual(visited, [
    "first",
    "unavailable",
    "duplicate",
    "after-six",
    "last",
  ]);
});

test("a session replacement stops unstarted legacy items without reading the source or starting original requests", async () => {
  const running = deferred();
  const started = [],
    read = [];
  const f = engineFixture(async (_details, pdfId, _source, lease) => {
    started.push(pdfId);
    await running.promise;
    f.session.assert(lease);
    return true;
  });
  const pending = f.engine.adoptLegacy(
    Array.from({ length: 7 }, (_, i) => ({
      source: `source-${i}`,
      read: () => {
        read.push(i);
        return legacy(`pdf-${i}`);
      },
    })),
    f.session.capture(),
  );
  assert.equal(started.length, 6);
  f.session.move("B");
  running.resolve();
  const results = structuredClone(await pending);
  assert.deepEqual(read, [0, 1, 2, 3, 4, 5]);
  for (let i = 0; i < 6; i++)
    assert.deepEqual(results[i], {
      source: `source-${i}`,
      status: "failed",
      code: "stale_session",
    });
  assert.deepEqual(results[6], {
    source: "source-6",
    status: "not_attempted",
    code: "stale_session",
  });
});

test("task projection distinguishes a durable attachment from successful local completion", () => {
  const task = checkpoint("old", "paused", { pdfId: "id", imported: true });
  const f = engineFixture();
  f.engine.queue.project([task], new Map(), new Map(), new Set(), new Set());
  let [row] = f.addon.data.task.translationTaskList;
  assert.equal(row.status, "failed");
  assert.equal(row.stage, "deliveredPendingFinish");
  assert.equal(row.resultAttachmentId, 123);
  f.engine.queue.project(
    [task],
    new Map(),
    new Map(),
    new Set(),
    new Set(["old"]),
  );
  [row] = f.addon.data.task.translationTaskList;
  assert.equal(row.status, "success");
  assert.equal(row.stage, "completed");
});

async function managerFixture(
  session,
  queue,
  rows,
  {
    current = { session, queue },
    addon = { data: { alive: true, task: { translationTaskList: rows } } },
    retryNewTask,
    openResult,
  } = {},
) {
  const buttons = new Map(),
    errors = [],
    confirmations = [];
  const win = {
    addEventListener() {},
    setInterval() {},
    confirm(text) {
      confirmations.push(text);
      return true;
    },
    document: {
      querySelector(id) {
        return {
          addEventListener(_type, listener) {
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
  const engine = current;
  const { showTaskManager } = moduleFixture(
    "translate/task-manager",
    {
      "../../utils/window": { isWindowAlive: () => true },
      "../../../package.json": { config: { addonRef: "fixture" } },
      "../../utils/locale": { getString: (id) => id },
      "../oidc/engine": {
        engine: () => engine,
        notifyOidcError: (error) => errors.push(error.classification),
      },
      "../../config": {},
      "../language": {},
      "../../utils/dialog": { showDialog() {} },
      "./task": { retryNewTask },
      "../../utils/const": {},
      "./persistence": {},
    },
    {
      addon,
      Zotero: {
        Items: { get: (id) => ({ id }) },
        Reader: { open: openResult },
        Promise: { defer: deferred },
        getMainWindow: () => ({
          openDialog(_url, _name, _flags, args) {
            args._initPromise.resolve();
            return win;
          },
        }),
      },
      ztoolkit: { VirtualizedTable: Table },
    },
  );
  await showTaskManager();
  return {
    addon,
    table: addon.data.task.tableHelper,
    buttons,
    confirmations,
    errors,
  };
}

function recoveryFixture(initial, overrides = {}) {
  const window = { document: {} };
  const addon = {
    data: {
      alive: true,
      task: { translationTaskList: [] },
      prefsWindows: new Map([[window, { pane: null, listeners: [] }]]),
    },
  };
  const confirmations = [],
    offered = [];
  let current, view;
  const attachment = (id) => ({
    id,
    libraryID: 1,
    attachmentFilename: `source-${id}.pdf`,
    isRegularItem: () => false,
    isPDFAttachment: () => true,
    getTags: () => [],
    fileExists: async () => true,
    getFilePathAsync: async () => "/source.pdf",
  });
  const f = queueFixture(initial, {
    ...overrides,
    createQueue(store, operations) {
      const { OidcEngine } = moduleFixture(
        "oidc/engine",
        {
          "../../utils/prefs": {},
          "../../utils/dialog": { showDialog() {} },
          "../../utils/locale": { getString: (id) => id },
          "./network-warning": {},
          "./account-pane": {
            renderAccountPane(_doc, next) {
              view = next;
            },
          },
          "./release-config": {},
          "./types": types,
          "./host-adapter": {},
          "./state-store": {},
          "./api-client": { ZoteroApiClient: class {} },
          "./session-owner": { OidcSessionOwner },
          "./task-queue": {
            OidcTaskQueue: class extends OidcTaskQueue {
              constructor(state, session, projection) {
                super(state, session, {
                  ...operations,
                  project(...args) {
                    operations.project(...args);
                    projection.project(...args);
                  },
                });
              }
            },
          },
        },
        { addon, Zotero: { Items: { get: attachment } } },
      );
      const credentials = {
        read: () => ({
          refreshToken: "synthetic-refresh",
          nonce: "synthetic-nonce",
        }),
        async save(_binding, _credential, valid) {
          valid();
        },
        async remove(_binding, valid) {
          valid();
        },
      };
      const protocol = {
        async refresh() {
          return {
            sub: binding.sub,
            accessToken: "synthetic-access",
            refreshToken: "synthetic-refresh",
          };
        },
        async revoke() {},
      };
      current = new OidcEngine({ credentials }, store, binding, protocol);
      return current.queue;
    },
  });
  const { retryNewTask } = moduleFixture(
    "translate/task",
    {
      "./task-manager": {},
      "../oidc/engine": {},
      "../../utils/prefs": { getPref: () => "dual" },
      "./confirm-dialog": {
        showConfirmationDialog() {
          return offered.shift() ?? { action: "confirm" };
        },
      },
      "../../utils/locale": { getString: (id) => id },
      "../../utils/dialog": {},
      "../../utils/report": { report: () => confirmations.push("translation") },
    },
    {
      Zotero: {
        Items: { get: attachment },
        getMainWindow: () => ({
          confirm(text) {
            confirmations.push(text);
            return true;
          },
        }),
      },
      ztoolkit: { log() {} },
    },
  );
  return {
    queue: f.queue,
    rows: f.rows,
    events: f.events,
    current,
    addon,
    offered,
    confirmations,
    failStorage: f.failStorage,
    wake: f.wake,
    dispose: f.dispose,
    get view() {
      return view;
    },
    enqueue(attachmentId) {
      return current.enqueue({
        attachmentId,
        attachmentFilename: attachment(attachmentId).attachmentFilename,
        targetLanguage: "zh-CN",
        translateMode: "dual",
        translateModel: "synthetic",
      });
    },
    async manager(openResult) {
      const manager = await managerFixture(current.session, current.queue, [], {
        current,
        addon,
        retryNewTask,
        openResult,
      });
      return {
        ...manager,
        select(id) {
          const index = addon.data.task.translationTaskList.findIndex(
            (task) => task.localTaskId === id,
          );
          assert.ok(index >= 0, `expected visible task ${id}`);
          manager.table.treeInstance.selection.selected = new Set([index]);
        },
      };
    },
  };
}

test("the task-manager Retry action can replace a failed first INSERT only after translation confirmation", async () => {
  const f = recoveryFixture([], { progress: () => progressRunning });
  try {
    await f.current.restoreSession();
    f.failStorage();
    await assert.rejects(f.enqueue(7), /state_full/);
    assert.equal(f.rows.size, 0);
    assert.equal(f.queue.hasActiveAttachment(7), false);
    assert.deepEqual(f.events, ["report:state_full"]);
    const manager = await f.manager();
    manager.select("new-1");
    f.offered.push({ action: "cancel" });
    await manager.buttons.get("#retry")();
    assert.equal(f.rows.size, 0);
    assert.equal(
      manager.table.props.getRowCount(),
      1,
      "reload keeps the same failed draft for retry or abandonment",
    );
    const repeatWarning = "oidc-new-confirm\n\nsource-7.pdf";
    assert.deepEqual(f.confirmations, [repeatWarning]);
    manager.select("new-1");
    await manager.buttons.get("#retry")();
    await turn();
    assert.deepEqual(manager.errors, []);
    assert.deepEqual(manager.confirmations, []);
    assert.deepEqual(f.confirmations, [
      repeatWarning,
      repeatWarning,
      "translation",
    ]);
    assert.equal(f.rows.get("new-2").pdfId, "new-pdf");
    assert.deepEqual(
      f.addon.data.task.translationTaskList
        .map((row) => row.localTaskId)
        .join(","),
      "new-2",
    );
    assert.deepEqual(
      f.events.filter(
        (event) => event.startsWith("prepare:") || event === "create",
      ),
      ["prepare:new-2", "create"],
    );
  } finally {
    await f.dispose();
  }
});

test("the task-manager Retry leaves a delivered result openable without recreating it", async () => {
  const f = recoveryFixture([]);
  try {
    await f.current.restoreSession();
    await f.enqueue(1);
    await turn();
    assert.equal(f.addon.data.task.translationTaskList[0]?.status, "success");
    assert.equal(
      f.rows.has("new-1"),
      false,
      "the finished result is intentionally only a session projection",
    );
    const business = () =>
      f.events.filter((event) =>
        /^(prepare:|create$|progress:|download:|import:)/.test(event),
      );
    const delivered = business();
    assert.ok(delivered.includes("create"));
    assert.ok(delivered.includes("import:new-1"));

    f.failStorage();
    await assert.rejects(f.enqueue(2), /state_full/);
    const opened = [];
    const manager = await f.manager((id) => opened.push(id));
    const recovery = manager.buttons.get("#retry")(); // No selection: retry only storage.
    await f.wake();
    await recovery;
    assert.deepEqual(manager.errors, []);
    const completed = f.addon.data.task.translationTaskList.find(
      (row) => row.localTaskId === "new-1",
    );
    assert.equal(completed?.status, "success");
    assert.equal(completed.stage, "completed");
    assert.equal(completed.progress, 100);
    manager.select("new-1");
    manager.buttons.get("#view-pdf")();
    assert.deepEqual(opened, [123]);
    await manager.buttons.get("#retry")();
    assert.deepEqual(manager.errors, ["task_already_delivered"]);
    assert.deepEqual(manager.confirmations, []);
    assert.deepEqual(business(), delivered);

    await f.queue.ready(); // A cold reload deliberately does not restore in-memory history.
    assert.equal(f.addon.data.task.translationTaskList.length, 0);
  } finally {
    await f.dispose();
  }
});

test("same-session recovery preserves a completed result only across a compatible legacy tombstone", async () => {
  const old = checkpoint("legacy", "awaitingDelivery", {
    pdfId: "old-pdf",
    imported: true,
  });
  old.legacySource = "legacy-source";
  const f = queueFixture([old, checkpoint("other", "paused", { sub: "B" })]);
  try {
    await f.queue.ready();
    await turn();
    assert.equal(f.rows.get("legacy").phase, "legacyCompleted");
    const failedInsert = async (attachmentId) => {
      f.failStorage();
      await assert.rejects(
        f.queue.enqueue(
          checkpoint("source", "paused", { attachmentId }).details,
        ),
        /state_full/,
      );
      await f.queue.recoverStorage();
    };
    await failedInsert(2);
    assert.deepEqual(
      f.finished,
      ["legacy"],
      "the matching terminal marker does not conflict with the completed result",
    );
    f.rows.set("legacy", { ...old, phase: "paused" });
    await failedInsert(3);
    assert.deepEqual(
      f.finished,
      [],
      "a durable active checkpoint supersedes the old projection",
    );
    assert.equal(
      f.visible.find((task) => task.id === "legacy").phase,
      "paused",
    );
    f.session.move("B");
    f.queue.changed();
    await f.queue.ready();
    assert.deepEqual(
      f.visible.map((task) => task.id),
      ["other"],
    );
    assert.deepEqual(f.finished, []);
    assert.equal(
      f.events.some((event) =>
        /^(prepare:|create|progress:|download:|import:)/.test(event),
      ),
      false,
    );
  } finally {
    await f.dispose();
  }
});

test("the task-manager Abandon action removes a failed draft and wakes durable queued work without a known ID", async () => {
  const prep = deferred();
  const f = recoveryFixture([], {
    prepare: (task) => (task.id === "new-1" ? prep.promise : undefined),
    progress: () => progressRunning,
  });
  try {
    await f.current.restoreSession();
    await f.enqueue(1);
    await f.enqueue(2);
    f.failStorage();
    await assert.rejects(f.enqueue(3), /state_full/);
    assert.equal(f.rows.has("new-3"), false);
    prep.resolve();
    await turn();
    assert.equal(f.events.includes("create"), false);
    const manager = await f.manager();
    manager.select("new-3");
    await manager.buttons.get("#abandon")();
    await turn();
    assert.deepEqual(manager.errors, []);
    assert.deepEqual(manager.confirmations, ["oidc-abandon-confirm"]);
    assert.equal(f.rows.has("new-3"), false);
    assert.equal(
      f.addon.data.task.translationTaskList.some(
        (row) => row.localTaskId === "new-3",
      ),
      false,
    );
    assert.equal(f.rows.get("new-1").phase, "paused");
    assert.equal(f.rows.get("new-2").pdfId, "new-pdf");
    assert.equal(f.events.filter((event) => event === "create").length, 1);
  } finally {
    prep.resolve();
    await f.dispose();
  }
});

for (const failure of ["page read", "checkpoint write"]) {
  test(`task-manager Retry remains usable after a post-probe second-page ${failure} failure`, async () => {
    const cursors = [];
    const initial = Array.from({ length: 100 }, (_, index) =>
      checkpoint(`item-${String(index).padStart(2, "0")}`, "paused"),
    );
    initial.push(
      checkpoint("other-owner", "submitted", { sub: "B", pdfId: "other-pdf" }),
    );
    let broken = false;
    const f = recoveryFixture(initial, {
      beforePage(_owner, after) {
        cursors.push(after);
        if (broken && failure === "page read" && after === "item-99")
          f.failStorage();
      },
      beforeSave(task, insert) {
        if (
          broken &&
          failure === "checkpoint write" &&
          !insert &&
          task.id === "zz-rewrite"
        )
          f.failStorage();
      },
      progress: () => progressRunning,
    });
    try {
      await f.current.restoreSession();
      const lease = f.current.session.capture();
      f.failStorage();
      await assert.rejects(f.enqueue(7), /state_full/);
      f.rows.set(
        "zz-known",
        checkpoint("zz-known", "submitted", { pdfId: "original-pdf" }),
      );
      f.rows.set("zz-rewrite", checkpoint("zz-rewrite", "submitting"));
      const manager = await f.manager();
      manager.select("new-1");
      broken = true;
      for (let attempt = 1; attempt <= 2; attempt++) {
        await manager.buttons.get("#retry")();
        assert.equal(f.queue.restoring, true);
        assert.equal(f.queue.storageRecoveryNeeded, true);
        assert.equal(
          manager.table.props.getRowCount(),
          0,
          "a failed load exposes neither its first nor its second page",
        );
        assert.equal(f.addon.data.task.translationTaskList.length, 0);
        assert.equal(f.view.action, "logout");
        f.current.session.assert(lease);
        await assert.rejects(f.enqueue(8), /session_restoring/);
        assert.equal(
          f.events.some((event) =>
            /^(prepare:|create|progress:|download:)/.test(event),
          ),
          false,
        );
        assert.equal(f.rows.get("zz-rewrite").phase, "submitting");
        assert.equal(
          f.events.filter((event) => event === "storage-retry").length,
          attempt,
        );
      }
      assert.deepEqual(manager.errors, ["state_full", "state_full"]);
      assert.deepEqual(manager.confirmations, []);
      assert.deepEqual(
        f.confirmations,
        [],
        "a failed storage recovery never reaches charge confirmation",
      );
      broken = false;
      await manager.buttons.get("#retry")();
      await turn();
      assert.equal(manager.table.props.getRowCount(), 103);
      assert.equal(f.queue.restoring || f.queue.storageRecoveryNeeded, false);
      assert.equal(f.view.error, undefined);
      assert.equal(f.rows.get("zz-rewrite").phase, "submissionUnknown");
      assert.equal(f.rows.get("zz-known").pdfId, "original-pdf");
      assert.equal(f.events.includes("progress:original-pdf"), true);
      assert.equal(f.events.includes("progress:other-pdf"), false);
      assert.equal(f.events.includes("create"), false);
      assert.deepEqual(
        cursors,
        Array.from({ length: 4 }, () => ["", "item-99"]).flat(),
      );
    } finally {
      await f.dispose();
    }
  });
}

test("the account pane can sign out of a validated session even when startup task recovery fails", async () => {
  const f = recoveryFixture(
    [checkpoint("other-owner", "paused", { sub: "B" })],
    {
      beforePage() {
        f.failStorage();
      },
    },
  );
  try {
    const replayed = [];
    await f.current.restoreSession(() => replayed.push("startup work"));
    const lease = f.current.session.capture();
    assert.equal(f.view.signedIn, true);
    assert.equal(f.view.error, "oidc-storage-error");
    assert.equal(f.view.action, "logout");
    assert.deepEqual(replayed, []);
    await f.current.performAccountAction(f.view.action);
    assert.throws(() => f.current.session.assert(lease), /stale_session/);
    assert.equal(f.view.signedIn, false);
    assert.equal(f.view.action, "login");
    assert.equal(f.addon.data.task.translationTaskList.length, 0);
    assert.equal(f.events.includes("create"), false);
  } finally {
    await f.dispose();
  }
});

test("signing out while Retry is reading its next page immediately invalidates the old projection", async () => {
  let hold = false;
  const entered = deferred(),
    release = deferred();
  const initial = Array.from({ length: 100 }, (_, index) =>
    checkpoint(`item-${String(index).padStart(2, "0")}`, "paused"),
  );
  const f = recoveryFixture(initial, {
    async beforePage(_owner, after) {
      if (hold && after) {
        entered.resolve();
        await release.promise;
      }
    },
  });
  try {
    await f.current.restoreSession();
    const lease = f.current.session.capture();
    f.failStorage();
    await assert.rejects(f.enqueue(7), /state_full/);
    const manager = await f.manager();
    hold = true;
    const retrying = manager.buttons.get("#retry")();
    await entered.promise;
    assert.equal(f.addon.data.task.translationTaskList.length, 0);
    assert.equal(f.view.action, "logout");
    const signingOut = f.current.performAccountAction(f.view.action);
    assert.throws(() => f.current.session.assert(lease), /stale_session/);
    release.resolve();
    await Promise.all([retrying, signingOut]);
    assert.equal(f.view.action, "login");
    assert.equal(f.addon.data.task.translationTaskList.length, 0);
    assert.equal(manager.table.props.getRowCount(), 0);
    assert.equal(
      f.events.some((event) =>
        /^(prepare:|create|progress:|download:)/.test(event),
      ),
      false,
    );
  } finally {
    release.resolve();
    await f.dispose();
  }
});

test("task manager cannot turn a stale row index into an action on a different task", async () => {
  const session = sessionFixture(),
    clicked = [];
  const a = { localTaskId: "a", parentItemTitle: "A" },
    b = { localTaskId: "b", parentItemTitle: "B" };
  const queue = {
    async cancel(id, lease) {
      session.assert(lease);
      clicked.push(id);
      return true;
    },
  };
  const { addon, table, buttons } = await managerFixture(session, queue, [
    a,
    b,
  ]);
  table.treeInstance.selection.selected = new Set([0]);
  addon.data.task.translationTaskList = [b, a];
  assert.equal(table.props.getRowString(0), "A");
  await buttons.get("#cancel")();
  assert.deepEqual(clicked, ["a"]);
  assert.deepEqual([...table.treeInstance.selection.selected], [1]);
  addon.data.task.translationTaskList = [b];
  await buttons.get("#cancel")();
  assert.deepEqual(clicked, ["a"]);
  session.move("A"); // same account in a different generation cannot reuse the rendered row
  addon.data.task.translationTaskList = [b, a];
  await buttons.get("#cancel")();
  assert.deepEqual(clicked, ["a"]);
});

test("clear from the real task-manager handler will not target an unrendered task or a replacement account", async () => {
  const a = { localTaskId: "a", parentItemTitle: "A" };
  const additional = {
    localTaskId: "additional",
    parentItemTitle: "New A task",
  };
  const b = { localTaskId: "b", parentItemTitle: "B" };
  const f = queueFixture([
    checkpoint("a", "paused"),
    checkpoint("additional", "paused"),
    checkpoint("b", "paused", { sub: "B" }),
  ]);
  try {
    await f.queue.ready();
    const sameAccount = await managerFixture(f.session, f.queue, [a]);
    sameAccount.addon.data.task.translationTaskList = [a, additional];
    await sameAccount.buttons.get("#clearQueue")();
    assert.deepEqual(sameAccount.confirmations, ["oidc-clear-confirm"]);
    assert.deepEqual(f.events, ["hidden:a"]);
    assert.equal(f.rows.get("additional").details.hidden, false);

    const replaced = await managerFixture(f.session, f.queue, [additional]);
    f.session.move(null);
    f.queue.changed();
    f.session.move("B");
    await f.queue.ready();
    replaced.addon.data.task.translationTaskList = [b];
    assert.equal(
      replaced.table.props.getRowString(0),
      "New A task",
      "the manager has not rendered the new account",
    );
    await replaced.buttons.get("#clearQueue")();
    assert.deepEqual(replaced.confirmations, []);
    assert.deepEqual(replaced.errors, ["stale_session"]);
    assert.deepEqual(f.events, ["hidden:a"]);
    assert.equal(f.rows.get("b").details.hidden, false);
  } finally {
    await f.dispose();
  }
});

test("the legacy picker and outcomes identify the same entries without exposing raw keys or paths", async () => {
  const session = sessionFixture();
  const values = new Map([
    [
      "internal-a",
      JSON.stringify({
        ...legacy("first"),
        attachmentFilename: "/private/folder/shared.pdf",
      }),
    ],
    ["internal-bad", "{"],
    [
      "internal-b",
      {
        ...legacy("last"),
        attachmentFilename: "C:\\private\\folder\\shared.pdf",
      },
    ],
  ]);
  const prompts = [],
    summaries = [],
    selected = [];
  const engine = {
    session,
    requireReady: () => true,
    async adoptLegacy(batch, lease) {
      session.assert(lease);
      return batch.map(({ source, read }) => {
        try {
          selected.push(read().pdfId);
          return { source, status: "adopted" };
        } catch (error) {
          return { source, status: "failed", code: error.classification };
        }
      });
    },
  };
  const { selectLegacyBatch } = moduleFixture(
    "translate/persistence",
    {
      "./store": {
        getTaskKeys: () => [...values.keys()],
        getTaskText: (key) => values.get(key),
      },
      "../oidc/engine": {
        engine: () => engine,
        notifyOidcError: (error) => assert.fail(error),
      },
      "../oidc/types": types,
      "../../utils/locale": {
        getString: (key, options) =>
          options ? `${options.args.source} ${key}` : key,
      },
    },
    { addon: { data: { config: { prefsPrefix: "fixture" } } } },
  );
  await selectLegacyBatch(
    {
      prompt(text) {
        prompts.push(text);
        return "1,2,3";
      },
      confirm() {
        values.set(
          "internal-a",
          JSON.stringify(legacy("unapproved-replacement")),
        );
        return true;
      },
      alert(text) {
        summaries.push(text);
      },
    },
    () => true,
  );
  assert.deepEqual(selected, ["first", "last"]);
  for (const text of [...prompts, ...summaries]) {
    assert.match(text, /1: shared\.pdf \(zh-CN\)/);
    assert.match(text, /2: oidc-legacy-item-unidentified/);
    assert.match(text, /3: shared\.pdf \(zh-CN\)/);
    assert.doesNotMatch(text, /internal-|private|folder/);
  }
  assert.match(
    summaries[0],
    /2: oidc-legacy-item-unidentified oidc-legacy-failed/,
  );
});

test("no-ID retry rechecks its original task after the normal translation confirmation", async () => {
  const f = queueFixture([checkpoint("old", "paused")]);
  const confirm = deferred(),
    effects = [];
  const current = {
    session: f.session,
    queue: f.queue,
    enqueue: () => effects.push("enqueue"),
    recoverTaskStorage: (lease) => f.queue.recoverStorage(lease),
  };
  const attachment = {
    id: 1,
    attachmentFilename: "source.pdf",
    isRegularItem: () => false,
    isPDFAttachment: () => true,
    getTags: () => [],
    fileExists: async () => true,
    getFilePathAsync: async () => "/source.pdf",
  };
  const { retryNewTask } = moduleFixture(
    "translate/task",
    {
      "./task-manager": { showTaskManager: () => effects.push("task-manager") },
      "../oidc/engine": { engine: () => current },
      "../../utils/prefs": { getPref: () => "dual" },
      "./confirm-dialog": {
        showConfirmationDialog() {
          effects.push("confirm");
          return confirm.promise;
        },
      },
      "../../utils/locale": { getString: (id) => id },
      "../../utils/dialog": {},
      "../../utils/report": { report: () => effects.push("report") },
    },
    {
      Zotero: {
        Items: { get: () => attachment },
        getMainWindow: () => ({ confirm: () => true }),
      },
      ztoolkit: { log() {} },
    },
  );
  try {
    await f.queue.ready();
    const result = assert.rejects(
      retryNewTask(current, "old", f.session.capture(), () => true),
      /task_unavailable/,
    );
    await turn();
    assert.deepEqual(effects, ["confirm"]);
    await f.queue.clear();
    confirm.resolve({ action: "confirm" });
    await result;
    assert.deepEqual(effects, ["confirm"]);
    assert.equal(f.events.includes("create"), false);
  } finally {
    confirm.resolve({ action: "cancel" });
    await f.dispose();
  }
});

test("a progress failure waiting for a delivery transaction does not stop the next query batch", async () => {
  const finish = deferred();
  const tasks = Array.from({ length: 13 }, (_, index) => {
    const suffix = String(index).padStart(2, "0");
    return checkpoint(`task-${suffix}`, "submitted", {
      pdfId: `pdf-${suffix}`,
    });
  });
  const f = queueFixture(tasks, {
    beforeFinish: () => finish.promise,
    progress(pdfId) {
      if (pdfId === "pdf-00") return progressDone;
      if (pdfId === "pdf-06") throw new OidcError("guard_unavailable");
      return progressRunning;
    },
  });
  try {
    await f.queue.ready();
    await turn();
    assert.ok(f.events.includes("import:task-00"));
    await f.wake();
    assert.ok(f.events.includes("progress:pdf-06"));
    assert.equal(
      f.events.includes("report:guard_unavailable"),
      false,
      "the pause record is behind the unfinished delivery",
    );
    await f.wake();
    assert.ok(f.events.includes("progress:pdf-12"));
  } finally {
    finish.resolve();
    await f.dispose();
  }
});

test("null progress status is pending, not a completed or failed translation", async () => {
  const f = queueFixture(
    [checkpoint("old", "submitted", { pdfId: "known-pdf" })],
    {
      progress: () => ({ ...progressDone, status: null }),
    },
  );
  try {
    await f.queue.ready();
    await turn();
    assert.equal(f.rows.get("old").phase, "submitted");
    assert.deepEqual(f.events, ["progress:known-pdf", "delay:3000"]);
  } finally {
    await f.dispose();
  }
});
