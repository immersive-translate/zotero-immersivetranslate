import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { sourceModule } from "./load-typescript.mjs";

const oidc = Object.fromEntries(
  await Promise.all(
    ["session-owner", "task-queue", "types"].map(async (name) => [
      `./${name}`,
      await import(await sourceModule(name)),
    ]),
  ),
);
const { OidcError } = oidc["./types"];
const binding = {
  environment: "test",
  issuer: "https://issuer.example",
  clientId: "fixture",
  sub: "A",
};
const warning = "oidc-new-confirm";
const turn = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const compiled = new Map();
function load(path, dependencies, globals) {
  if (!compiled.has(path)) {
    const source = readFileSync(
      new URL(`../src/${path}.ts`, import.meta.url),
      "utf8",
    );
    compiled.set(
      path,
      ts.transpileModule(source, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.CommonJS,
        },
      }).outputText,
    );
  }
  const exports = {};
  vm.runInNewContext(
    compiled.get(path),
    {
      ...globals,
      AbortController,
      Blob,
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

function checkpoint(id, phase, attachmentId, pdfId = null, sub = binding.sub) {
  return {
    id,
    owner: { environment: binding.environment, issuer: binding.issuer, sub },
    phase,
    pdfId,
    legacySource: null,
    details: {
      attachmentId,
      attachmentFilename: `source-${attachmentId}.pdf`,
      parentItemId: 100,
      libraryId: 1,
      targetLanguage: "zh-CN",
      hidden: false,
      error: null,
      results: { dual: { state: "notStarted" } },
    },
  };
}

function fixture(initial = [], { create } = {}) {
  const rows = new Map(initial.map((row) => [row.id, structuredClone(row)]));
  const requests = [],
    writes = [],
    charged = [],
    warnings = [],
    dialogs = [],
    errors = [];
  const timers = [],
    buttons = new Map();
  let current,
    observer,
    onMenuCommand,
    counter = 0,
    activeBinding = binding,
    loginSubject = "B";
  const prefs = {
    targetLanguage: "zh-CN",
    translateModel: "synthetic",
    translateMode: "dual",
    autoTranslate: true,
    enableShortcuts: true,
    shortcutTranslate: "Mod+Shift+B",
    shortcutTaskManager: "Mod+Shift+H",
  };
  const locale = { getString: (id, { args } = {}) => args?.code ?? id };
  const prefsApi = {
    getPref: (key) => prefs[key],
    setPref: (key, value) => {
      prefs[key] = value;
    },
  };
  const dialogApi = {
    showDialog: ({ message }) => {
      if (message) errors.push(message);
    },
  };
  const addon = {
    data: {
      alive: true,
      config: { addonRef: "fixture" },
      task: { translationTaskList: [] },
      prefsWindows: new Map(),
    },
  };
  const selected = new Set([1]);
  const parent = {
    id: 100,
    isRegularItem: () => true,
    getField: () => "",
    getAttachments: () => [1, 2, 3],
  };
  const items = new Map(
    [1, 2, 3].map((id) => [
      id,
      {
        id,
        libraryID: 1,
        parentID: parent.id,
        parentItemID: parent.id,
        attachmentFilename: `source-${id}.pdf`,
        isRegularItem: () => false,
        isPDFAttachment: () => true,
        getTags: () => [],
        fileExists: async () => true,
        getFilePathAsync: async () => `/fixture/source-${id}.pdf`,
      },
    ]),
  );
  items.set(parent.id, parent);
  const managerWindow = {
    confirm(text) {
      assert.fail(`Unexpected task-manager confirmation: ${text}`);
    },
    focus() {},
    close() {},
    addEventListener() {},
    setInterval() {},
    document: {
      querySelector: (id) => ({
        addEventListener(_type, listener) {
          buttons.set(id, listener);
        },
      }),
    },
  };
  const mainWindow = {
    confirm(text) {
      warnings.push(text);
      return f.acceptRepeat;
    },
    openDialog(_uri, _name, _features, args) {
      args._initPromise.resolve();
      return managerWindow;
    },
  };
  const Zotero = {
    isMac: false,
    Items: { get: (id) => items.get(id) },
    getMainWindow: () => mainWindow,
    getActiveZoteroPane: () => ({
      getSelectedItems: () => [...selected].map((id) => items.get(id)),
    }),
    Promise: {
      defer: deferred,
      delay() {
        const timer = deferred();
        timers.push(timer);
        return timer.promise;
      },
    },
    Notifier: {
      registerObserver(value) {
        observer = value;
        return "fixture-notifier";
      },
      unregisterObserver() {
        observer = undefined;
      },
    },
    logError: (error) => assert.fail(error),
  };
  class Dialog {
    addCell() {
      return this;
    }
    addButton() {
      return this;
    }
    setDialogData(data) {
      this.data = data;
      return this;
    }
    open() {
      this.data.unloadLock = deferred();
      dialogs.push(this);
      return this;
    }
    choose(action) {
      this.data._lastButtonId = action;
      this.data.unloadLock.resolve();
    }
  }
  class Table {
    treeInstance = { selection: { selected: new Set() } };
    setContainerId() {
      return this;
    }
    setProp() {
      return this;
    }
    render(index) {
      this.treeInstance.selection.selected =
        index === undefined ? new Set() : new Set([index]);
      return this;
    }
  }
  const globals = {
    addon,
    Zotero,
    ztoolkit: { log() {}, Dialog, VirtualizedTable: Table },
    IOUtils: { read: async () => new Uint8Array([1]) },
    crypto: { randomUUID: () => `new-${++counter}` },
  };
  const store = {
    async activeBinding() {
      return activeBinding;
    },
    async setBinding(value, valid) {
      valid();
      activeBinding = value;
    },
    async retryStorage(valid) {
      valid?.();
    },
    async page(owner, after) {
      return [...rows.values()]
        .filter(
          (row) =>
            oidc["./types"].sameOwner(row.owner, owner) && row.id > after,
        )
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, 100)
        .map((row) => structuredClone(row));
    },
    async save(task, valid, insert = false) {
      valid();
      assert.equal(
        rows.has(task.id),
        !insert,
        `unexpected write for ${task.id}`,
      );
      rows.set(task.id, structuredClone(task));
      writes.push([task.id, task.phase, insert]);
      return true;
    },
    async close() {},
  };
  class Api {
    async request(path, method, body) {
      requests.push([method, path]);
      if (path === "/pdf-upload-url" && method === "GET") {
        return {
          result: {
            preSignedURL: "https://upload.example/fixture",
            objectKey: "fixture",
          },
        };
      }
      if (path === "/backend-babel-pdf" && method === "POST") {
        charged.push(body.fileName);
        return create ? create() : `pdf-${charged.length}`;
      }
      if (/^\/pdf\/[^/]+\/process$/.test(path) && method === "GET") {
        return {
          status: "ok",
          overall_progress: 20,
          currentStageName: "working",
        };
      }
      assert.fail(`Unexpected request ${method} ${path}`);
    }
    async file() {}
  }
  const engineModule = load(
    "modules/oidc/engine",
    {
      ...oidc,
      "../../utils/prefs": prefsApi,
      "../../utils/dialog": dialogApi,
      "../../utils/locale": locale,
      "./network-warning": {},
      "./account-pane": {},
      "./release-config": {},
      "./host-adapter": {},
      "./state-store": {},
      "./api-client": { ZoteroApiClient: Api },
    },
    globals,
  );
  const host = {
    credentials: {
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
      async settled() {},
    },
  };
  const tokens = (sub) => ({
    sub,
    accessToken: "synthetic-access",
    refreshToken: "synthetic-refresh",
    nonce: "synthetic-nonce",
  });
  const protocol = {
    async refresh(owner) {
      return tokens(owner.sub);
    },
    async login() {
      return tokens(loginSubject);
    },
    async revoke() {},
    async cancel() {},
  };
  const wrappedEngine = { ...engineModule, engine: () => current };
  const manager = {};
  const task = load(
    "modules/translate/task",
    {
      "./task-manager": manager,
      "../oidc/engine": wrappedEngine,
      "../../utils/prefs": prefsApi,
      "../../utils/locale": locale,
      "../../utils/dialog": dialogApi,
      "../../utils/report": { report() {} },
      "./confirm-dialog": load(
        "modules/translate/confirm-dialog",
        {
          "../../config": { translateModels: [], translateModes: [] },
          "../../utils/locale": locale,
          "../../utils/prefs": prefsApi,
          "../language": { getLanguageOptions: () => [] },
        },
        globals,
      ),
    },
    globals,
  );
  Object.assign(
    manager,
    load(
      "modules/translate/task-manager",
      {
        "../../utils/window": { isWindowAlive: () => true },
        "../../../package.json": { config: addon.data.config },
        "../../utils/locale": locale,
        "../oidc/engine": wrappedEngine,
        "../../config": {},
        "../language": {},
        "../../utils/dialog": dialogApi,
        "./task": task,
        "../../utils/const": {},
        "./persistence": {},
      },
      globals,
    ),
  );
  const shortcuts = load(
    "modules/shortcuts",
    { "../utils/prefs": prefsApi },
    globals,
  );
  const notify = load(
    "modules/notify",
    {
      "../utils/prefs": prefsApi,
      "./oidc/engine": wrappedEngine,
      "./translate/task": task,
    },
    globals,
  );
  const menu = load(
    "modules/menu",
    {
      "zotero-plugin-toolkit": {
        UITool: class {
          createElement(_doc, _tag, { listeners }) {
            onMenuCommand = listeners[0].listener;
          }
        },
      },
      "../utils/locale": locale,
      "../utils/menu": {
        MENU_IDS: { itemTranslate: "translate" },
        removeMenuElement() {},
      },
    },
    globals,
  );
  addon.hooks = load(
    "hooks",
    {
      "./utils/locale": locale,
      "./modules/preference-window": {},
      "./modules/shortcuts": shortcuts,
      "./modules/menu": menu,
      "./modules/toolbar": {},
      "./modules/notify": notify,
      "./modules/translate/task": task,
      "./modules/oidc/engine": wrappedEngine,
      "./modules/oidc/protocol": {},
      "./modules/translate/task-manager": manager,
      "./modules/translate/store": {},
      "./utils/prefs": prefsApi,
      "./utils/menu": {},
    },
    globals,
  ).default;
  menu.registerMenu(
    { getElementById: () => ({ append() {} }) },
    new AbortController().signal,
  );
  const notifier = notify.registerNotifier();
  const start = () => {
    current = new engineModule.OidcEngine(host, store, binding, protocol);
    return current.restoreSession();
  };
  async function dispose() {
    manager.closeTaskManager();
    const done = current.dispose();
    for (const timer of timers.splice(0)) timer.resolve();
    await done;
  }
  const f = {
    rows,
    writes,
    requests,
    charged,
    warnings,
    dialogs,
    errors,
    start,
    selected,
    acceptRepeat: true,
    lease: () => current.session.capture(),
    rightClick: () => onMenuCommand(),
    shortcut: () =>
      shortcuts.onShortcutKeydown({ key: "B", ctrlKey: true, shiftKey: true }),
    added: (...ids) => observer.notify("add", "item", ids),
    completeStartup: (lease) => notifier.finishStartup(lease),
    async restart() {
      await dispose();
      await start();
    },
    async switchTo(sub) {
      await current.session.logout();
      loginSubject = sub;
      await current.session.login();
    },
    async retry(id) {
      await manager.showTaskManager();
      const index = addon.data.task.translationTaskList.findIndex(
        (row) => row.localTaskId === id,
      );
      assert.notEqual(index, -1, `expected projected row ${id}`);
      addon.data.task.tableHelper.render(index);
      await buttons.get("#retry")();
    },
    async dispose() {
      notifier.stop();
      for (const dialog of dialogs) dialog.choose("cancel");
      await dispose();
    },
  };
  return f;
}

for (const trigger of ["rightClick", "shortcut", "auto"]) {
  test(`${trigger}: recovered ambiguous submission requires a fresh charging confirmation`, async () => {
    const f = fixture([checkpoint("old", "submitting", 1)]);
    try {
      if (trigger === "auto") f.added(1); // The real observer buffers until restoration.
      await f.start();
      const source = structuredClone(f.rows.get("old"));
      assert.equal(source.phase, "submissionUnknown");
      const first =
        trigger === "auto" ? () => f.completeStartup(f.lease()) : f[trigger];
      const again = trigger === "auto" ? () => f.added(1) : f[trigger];
      const before = f.writes.length;
      f.acceptRepeat = false;
      first();
      await turn();
      assert.deepEqual(f.warnings, [`${warning}\n\nsource-1.pdf`]);
      assert.equal(f.dialogs.length, 0);
      assert.equal(f.writes.length, before);
      assert.deepEqual(f.charged, []);

      f.acceptRepeat = true;
      again();
      await turn();
      assert.equal(f.dialogs.length, 1);
      f.dialogs[0].choose("confirm");
      await turn();
      assert.equal(f.warnings.length, 2, "one warning per attempt");
      assert.deepEqual(f.charged, ["source-1.pdf"]);
      assert.deepEqual(
        f.rows.get("old"),
        source,
        "a confirmed new task does not consume the old one",
      );
    } finally {
      await f.dispose();
    }
  });
}

test("a delayed POST response does not authorize another charge after restarting", async () => {
  const response = deferred();
  const f = fixture([], { create: () => response.promise });
  try {
    await f.start();
    f.rightClick();
    await turn();
    assert.deepEqual(f.warnings, []);
    f.dialogs[0].choose("confirm");
    await turn();
    assert.deepEqual(f.charged, ["source-1.pdf"]);
    assert.equal(f.rows.get("new-1").phase, "submitting");

    const restart = f.restart();
    response.resolve("original-pdf");
    await restart;
    assert.equal(f.rows.get("new-1").phase, "submissionUnknown");
    assert.equal(f.rows.get("new-1").pdfId, null);
    const before = f.writes.length;
    f.acceptRepeat = false;
    f.rightClick();
    await turn();
    assert.deepEqual(f.warnings, [`${warning}\n\nsource-1.pdf`]);
    assert.equal(f.dialogs.length, 1);
    assert.equal(f.writes.length, before);
    assert.deepEqual(f.charged, ["source-1.pdf"]);
  } finally {
    response.resolve("original-pdf");
    await f.dispose();
  }
});

test("an earlier canceled, never-submitted row does not warn or replace the old row", async () => {
  const canceled = checkpoint("canceled", "paused", 1);
  const f = fixture([canceled]);
  try {
    await f.start();
    f.rightClick();
    await turn();
    assert.deepEqual(f.warnings, []);
    f.dialogs[0].choose("confirm");
    await turn();
    assert.deepEqual(f.charged, ["source-1.pdf"]);
    assert.deepEqual(f.rows.get("canceled"), canceled);
  } finally {
    await f.dispose();
  }
});

test("a mixed selection warns once and names only the attachments with uncertain submissions", async () => {
  const first = checkpoint("first", "submissionUnknown", 1);
  const second = checkpoint("second", "submissionUnknown", 2);
  const f = fixture([first, second]);
  try {
    await f.start();
    f.selected.clear();
    f.selected.add(100);
    f.rightClick();
    await turn();
    assert.deepEqual(f.warnings, [`${warning}\n\nsource-1.pdf\nsource-2.pdf`]);
    f.dialogs[0].choose("confirm");
    await turn();
    assert.deepEqual(f.charged, [
      "source-1.pdf",
      "source-2.pdf",
      "source-3.pdf",
    ]);
    assert.deepEqual(f.rows.get("first"), first);
    assert.deepEqual(f.rows.get("second"), second);
  } finally {
    await f.dispose();
  }
});

test("manager re-send warns once; canceling options does not enqueue, and known-ID recovery only queries the original", async () => {
  const f = fixture([
    checkpoint("old", "submissionUnknown", 1),
    checkpoint("known", "paused", 2, "already-submitted"),
  ]);
  try {
    await f.start();
    const old = structuredClone(f.rows.get("old"));
    const before = f.writes.length;
    const canceled = f.retry("old");
    await turn();
    assert.deepEqual(f.warnings, [`${warning}\n\nsource-1.pdf`]);
    f.dialogs[0].choose("cancel");
    await canceled;
    assert.equal(f.writes.length, before);
    assert.deepEqual(f.charged, []);

    await f.retry("known");
    assert.deepEqual(f.requests, [["GET", "/pdf/already-submitted/process"]]);
    assert.equal(f.warnings.length, 1);
    assert.equal(f.dialogs.length, 1);
    assert.deepEqual(f.charged, []);

    const approved = f.retry("old");
    await turn();
    f.dialogs[1].choose("confirm");
    await approved;
    await turn();
    assert.equal(f.warnings.length, 2);
    assert.deepEqual(f.charged, ["source-1.pdf"]);
    assert.deepEqual(f.rows.get("old"), old);
  } finally {
    await f.dispose();
  }
});

test("changing owners invalidates pending approval and old buffered events; the new owner's first translation has no charge warning", async () => {
  const f = fixture([checkpoint("old", "submissionUnknown", 1)]);
  try {
    f.added(1);
    await f.start();
    const originalLease = f.lease();
    f.rightClick();
    await turn();
    assert.equal(f.dialogs.length, 1);
    await f.switchTo("B");
    f.completeStartup(originalLease);
    f.dialogs[0].choose("confirm");
    await turn();
    assert.equal(
      f.dialogs.length,
      1,
      "an old buffered event must not open a dialog for the new owner",
    );
    assert.deepEqual(f.charged, []);
    assert.equal(f.writes.length, 0);

    f.shortcut();
    await turn();
    assert.equal(
      f.warnings.length,
      1,
      "the prior owner's row does not taint a first submission",
    );
    assert.equal(f.dialogs.length, 2);
    f.dialogs[1].choose("confirm");
    await turn();
    assert.deepEqual(f.charged, ["source-1.pdf"]);
    assert.equal(f.rows.get("new-1").owner.sub, "B");
  } finally {
    await f.dispose();
  }
});

test("signing back into the same account cannot reuse a previous session's approval", async () => {
  const f = fixture([checkpoint("old", "submissionUnknown", 1)]);
  try {
    await f.start();
    f.rightClick();
    await turn();
    assert.equal(f.warnings.length, 1);
    await f.switchTo("A");
    f.dialogs[0].choose("confirm");
    await turn();
    assert.deepEqual(f.charged, []);
    assert.equal(f.writes.length, 0);

    f.rightClick();
    await turn();
    assert.equal(f.warnings.length, 2);
    f.dialogs[1].choose("confirm");
    await turn();
    assert.deepEqual(f.charged, ["source-1.pdf"]);
  } finally {
    await f.dispose();
  }
});

for (const hadUnknown of [false, true]) {
  test(`a new unknown submission blocks enqueue after ${hadUnknown ? "repeat approval" : "first-time options"}`, async () => {
    const f = fixture(
      hadUnknown ? [checkpoint("old", "submissionUnknown", 1)] : [],
      {
        create() {
          throw new OidcError("business_response_unknown");
        },
      },
    );
    try {
      await f.start();
      f.selected.add(2);
      f.rightClick();
      await turn();
      f.selected.delete(2);
      f.shortcut();
      await turn();
      assert.equal(f.dialogs.length, 2);
      assert.deepEqual(
        f.warnings,
        hadUnknown ? Array(2).fill(`${warning}\n\nsource-1.pdf`) : [],
      );
      f.dialogs[1].choose("confirm");
      await turn();
      assert.deepEqual(f.charged, ["source-1.pdf"]);
      assert.equal(f.rows.get("new-1").phase, "submissionUnknown");

      const before = f.writes.length;
      f.dialogs[0].choose("confirm");
      await turn();
      assert.equal(
        f.writes.length,
        before,
        "the stale batch must not enqueue another attachment either",
      );
      assert.deepEqual(f.charged, ["source-1.pdf"]);
      assert.equal(
        f.errors.length,
        2,
        "the uncertain POST and the stale dialog each report the blocked operation",
      );
    } finally {
      await f.dispose();
    }
  });
}

test("manager retry of a cleanly canceled task skips repeat-billing warning unless another unknown submission exists", async () => {
  const clean = checkpoint("clean-cancel", "paused", 1);
  const f = fixture([clean]);
  try {
    await f.start();
    const retryClean = f.retry("clean-cancel");
    await turn();
    assert.deepEqual(f.warnings, []);
    assert.equal(f.dialogs.length, 1);
    f.dialogs[0].choose("confirm");
    await retryClean;
    await turn();
    assert.deepEqual(f.charged, ["source-1.pdf"]);
  } finally {
    await f.dispose();
  }

  const alsoUnknown = fixture([
    checkpoint("clean-cancel-2", "paused", 1),
    checkpoint("unknown-same-file", "submissionUnknown", 1),
  ]);
  try {
    await alsoUnknown.start();
    const retryWithUnknown = alsoUnknown.retry("clean-cancel-2");
    await turn();
    assert.deepEqual(alsoUnknown.warnings, [`${warning}\n\nsource-1.pdf`]);
    alsoUnknown.dialogs[0].choose("confirm");
    await retryWithUnknown;
    await turn();
    assert.deepEqual(alsoUnknown.charged, ["source-1.pdf"]);
  } finally {
    await alsoUnknown.dispose();
  }
});
