import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const turn = () => new Promise((resolve) => setImmediate(resolve));
function defer() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function moduleFixture(path, dependencies, bindings) {
  const output = ts.transpileModule(source(path), {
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
          `unexpected dependency: ${name}`,
        );
        return dependencies[name];
      },
    },
    { filename: path },
  );
  return exports;
}

test("UserInfo GET reaches the transport from the isolated plugin context", async () => {
  const issuer = "https://issuer.example";
  const endpoint = `${issuer}/oidc/userinfo`;
  const requests = [];
  const transport = async (url, init) => {
    requests.push([url, init.method]);
    return Response.json({ sub: "fixture-account" });
  };
  const realm = new Proxy(globalThis, {
    get: (globals, name) => (name === "fetch" ? transport : globals[name]),
  });
  const host = {
    Services: { appShell: { hiddenDOMWindow: realm } },
    Zotero: {},
    ChromeUtils: {},
    Components: {},
    IOUtils: {},
    PathUtils: {},
  };
  vm.runInNewContext(source("addon/bootstrap.js"), host);
  const sandbox = host.createAddonContext("jar:file:///fixture.xpi!/");
  // Importing the SDK from this test's Node realm would mask missing host APIs.
  const sdkPath = new URL(import.meta.resolve("oauth4webapi"));
  const sdkScript = ts.transpileModule(readFileSync(sdkPath, "utf8"), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText;
  const sdk = (sandbox.exports = {});
  vm.runInNewContext(sdkScript, sandbox, { filename: sdkPath.pathname });
  const server = { issuer, userinfo_endpoint: endpoint };
  const client = { client_id: "fixture-native-client" };
  const response = await sdk.userInfoRequest(server, client, "fixture-token");
  const claims = await sdk.processUserInfoResponse(
    server,
    client,
    "fixture-account",
    response,
  );
  assert.deepEqual(requests, [[endpoint, "GET"]]);
  assert.deepEqual(claims, { sub: "fixture-account" });
});

test("native Windows probe distinguishes absent leaves from uninspectable or non-plain entries", () => {
  const ctx = bootstrapFixture().scope();
  ctx.Zotero.isWin = true;
  let closed = 0;
  const library = {
    declare(name) {
      assert.equal(name, "GetFileAttributesW");
      return ([flags, error]) => {
        ctypes.winLastError = error;
        return flags;
      };
    },
    close: () => {
      closed++;
    },
  };
  const ctypes = { open: () => library, jschar: { ptr: {} }, winLastError: 0 };
  ctx.ChromeUtils.importESModule = () => ({ ctypes });
  const host = ctx.createAddonContext("fixture/").oidcHostPlatform;
  const probe = host.openWindowsPathProbe();
  assert.deepEqual(
    [
      [0x20, 0],
      [0x10, 0],
      [0x420, 0],
      [0x410, 0],
      [0x40, 0],
      [0xffffffff, 2],
      [0xffffffff, 3],
      [0xffffffff, 5],
      [0xffffffff, undefined],
    ].map((entry) => probe.type(entry)),
    [
      "regular",
      "directory",
      "uninspectable",
      "uninspectable",
      "uninspectable",
      "missing",
      "uninspectable",
      "uninspectable",
      "uninspectable",
    ],
  );
  probe.close();
  library.declare = () => {
    throw Error("missing entry point");
  };
  assert.equal(host.openWindowsPathProbe(), undefined);
  assert.equal(closed, 2);
});

const [
  APP_STARTUP,
  APP_SHUTDOWN,
  ADDON_ENABLE,
  ADDON_DISABLE,
  ADDON_INSTALL,
  ADDON_UNINSTALL,
  ADDON_UPGRADE,
  ADDON_DOWNGRADE,
] = [1, 2, 3, 4, 5, 6, 7, 8];

function bootstrapFixture() {
  const instances = [],
    chrome = [],
    errors = [],
    calls = [],
    notices = [];
  const listeners = new Set();
  const installs = [];
  const args = {
    id: "translation@fixture",
    version: "0.0.30",
    rootURI: "jar:file:///fixture.xpi!/",
  };
  const addon = { ...args, getResourceURI: () => ({ spec: args.rootURI }) };
  const Zotero = { logError: (error) => errors.push(error.message) };
  const AddonManager = {
    STATE_INSTALLING: 5,
    getAllInstalls: async () => installs,
    getAddonByID: async (id) => (id === addon.id ? addon : null),
    addInstallListener: (listener) => listeners.add(listener),
    removeInstallListener: (listener) => listeners.delete(listener),
  };
  const Services = {
    appShell: {
      hiddenDOMWindow: new Proxy(globalThis, {
        get: (obj, name) => obj[name] ?? Function,
      }),
    },
    io: { newURI: (value) => value },
    vc: { compare: (a, b) => a.localeCompare(b, "en", { numeric: true }) },
    prompt: {
      alert: (_window, title, message) => notices.push([title, message]),
    },
    scriptloader: {
      loadSubScriptWithOptions(url, { target, ignoreCache }) {
        assert.equal(url, `${args.rootURI}content/scripts/__addonRef__.js`);
        assert.equal(ignoreCache, true);
        const boot = defer(),
          cleanup = defer();
        const index = instances.length;
        const instance = {
          boot,
          cleanup,
          hooks: {
            onStartup(coldStart, hotReplacedVersion) {
              instance.coldStart = coldStart;
              instance.hotReplacedVersion = hotReplacedVersion;
              return boot.promise;
            },
            onShutdown(removePrefs) {
              calls.push(["stop", index, removePrefs]);
              return cleanup.promise;
            },
            onMainWindowLoad: (win) => calls.push(["load", index, win]),
            onMainWindowUnload: (win) => calls.push(["unload", index, win]),
          },
        };
        instances.push(instance);
        Zotero.__addonInstance__ = target.addon = instance;
      },
    },
  };
  function scope() {
    const context = {
      Zotero,
      Services,
      IOUtils: {},
      PathUtils: {},
      APP_STARTUP,
      APP_SHUTDOWN,
      ADDON_ENABLE,
      ADDON_DISABLE,
      ADDON_INSTALL,
      ADDON_UNINSTALL,
      ADDON_UPGRADE,
      ADDON_DOWNGRADE,
      ChromeUtils: { importESModule: () => ({ AddonManager }) },
      Localization: class {
        formatValueSync(key) {
          return key;
        }
      },
      Components: {
        classes: {
          "@mozilla.org/addons/addon-manager-startup;1": {
            getService: () => ({
              registerChrome() {
                const index = chrome.length;
                chrome.push(0);
                return {
                  destruct() {
                    chrome[index]++;
                  },
                };
              },
            }),
          },
        },
        interfaces: {},
      },
    };
    vm.runInNewContext(source("addon/bootstrap.js"), context, {
      filename: "addon/bootstrap.js",
    });
    return context;
  }
  function complete(previousVersion, installed = addon, receipt) {
    const existingAddon =
      previousVersion === null
        ? null
        : { id: addon.id, version: previousVersion };
    for (const listener of [...listeners])
      listener.onInstallEnded(receipt ?? { existingAddon }, installed);
  }
  return {
    args,
    addon,
    scope,
    complete,
    Zotero,
    Services,
    instances,
    chrome,
    errors,
    calls,
    notices,
    listeners,
    installs,
  };
}

test("cold bootstrap and normal enable start without UI readiness and own only their generation", async () => {
  const f = bootstrapFixture();
  const context = f.scope();
  const win = {};
  const reasons = [APP_STARTUP, ADDON_ENABLE, ADDON_INSTALL];
  for (const [index, reason] of reasons.entries()) {
    // Undoing a removal calls install/startup on the already-known scope.
    if (reason === ADDON_INSTALL) await context.install(f.args, reason);
    await context.startup(f.args, reason);
    assert.equal(f.listeners.size, 0);
    assert.equal(f.instances.length, index + 1);
    assert.equal(f.Zotero.__addonInstance__, f.instances[index]);
    assert.equal(f.instances[index].coldStart, reason === APP_STARTUP);
    await context.startup(f.args, reason);
    assert.equal(f.instances.length, index + 1);
    context.onMainWindowLoad({ window: win }, 9);
    context.onMainWindowUnload({ window: win }, 10);
    const stop = context.shutdown(
      f.args,
      index === 1 ? ADDON_UNINSTALL : ADDON_DISABLE,
    );
    assert.equal(context.shutdown(f.args, ADDON_DISABLE), stop);
    context.onMainWindowLoad({ window: win }, 9);
    assert.equal(f.chrome[index], 0);
    f.instances[index].cleanup.resolve();
    await stop;
    if (index === 1) context.uninstall(f.args, ADDON_UNINSTALL);
    assert.equal(f.chrome[index], 1);
    assert.equal(f.Zotero.__addonInstance__, undefined);
    f.instances[index].boot.reject(new Error("late obsolete startup"));
  }
  await turn();
  assert.deepEqual(f.errors, []);
  assert.deepEqual(
    f.calls,
    reasons.flatMap((_, i) => [
      ["load", i, win],
      ["unload", i, win],
      ["stop", i, false],
    ]),
  );
});

test("an empty predecessor after full removal, or a version alone, never certifies safe startup", async () => {
  for (const previous of [null, "0.0.25", "0.0.29", "0.0.30"]) {
    const f = bootstrapFixture();
    const context = f.scope();
    await context.install(f.args, ADDON_INSTALL);
    await context.startup(f.args, ADDON_INSTALL);
    assert.equal(f.instances.length, 0);
    f.complete("0.0.24", { ...f.addon, id: "other@fixture" });
    f.complete("0.0.24", {
      ...f.addon,
      getResourceURI: () => ({ spec: "jar:file:///other.xpi!/" }),
    });
    assert.equal(f.instances.length, 0);
    assert.equal(f.listeners.size, 1);
    f.complete(previous);
    assert.equal(f.listeners.size, 0);
    assert.equal(f.instances.length, 0);
    assert.equal(f.notices.length, 1);
    await context.startup(f.args, ADDON_ENABLE);
    assert.equal(f.instances.length, 0);
  }
});

test("only the transaction acknowledged after a successful drain inherits a trusted run", async () => {
  for (const scenario of ["drained", "different transaction", "failed drain"]) {
    const f = bootstrapFixture(),
      old = f.scope();
    await old.startup(f.args, APP_STARTUP);
    const receipt = { state: 5, existingAddon: f.addon, addon: f.addon };
    f.installs.push(receipt);
    const stopped = old.shutdown(f.args, ADDON_UPGRADE);
    if (scenario === "failed drain") {
      f.instances[0].cleanup.reject(new Error("incomplete shutdown"));
      await assert.rejects(stopped, /incomplete shutdown/);
    } else {
      f.instances[0].cleanup.resolve();
      await stopped;
    }
    const replacement = f.scope();
    await replacement.install(f.args, ADDON_INSTALL);
    await replacement.startup(f.args, ADDON_INSTALL);
    assert.equal(f.instances.length, 1);
    f.complete(
      null,
      f.addon,
      scenario === "different transaction" ? { ...receipt } : receipt,
    );
    assert.equal(f.instances.length, scenario === "drained" ? 2 : 1);
    if (scenario === "drained") assert.equal(f.instances[1].coldStart, false);
  }
});

test("legacy hot replacements are blocked before bundle load and only a new process clears the notice and gate", async () => {
  for (const [previous, earlyStartup] of [
    ["0.0.1", true],
    ["0.0.24", true],
    ["0.0.24", false],
  ]) {
    const f = bootstrapFixture();
    const context = f.scope();
    await context.install(f.args, ADDON_INSTALL);
    if (earlyStartup) {
      await context.startup(f.args, ADDON_INSTALL);
      await context.shutdown(f.args, ADDON_DISABLE);
      await context.startup(f.args, ADDON_ENABLE);
    }
    assert.deepEqual(f.chrome, []);
    f.complete(previous);
    assert.equal(f.listeners.size, 0);
    await context.shutdown(f.args, ADDON_DISABLE);
    await context.startup(f.args, ADDON_ENABLE);
    context.uninstall(f.args, ADDON_UNINSTALL);
    const reinstalled = f.scope();
    await reinstalled.install(f.args, ADDON_INSTALL);
    await reinstalled.startup(f.args, ADDON_INSTALL);
    assert.deepEqual(f.chrome, []);
    assert.equal(f.instances.length, 0);
    assert.deepEqual(f.notices, [
      ["Immersive Translate", "__addonRef__-oidc-restart-required"],
    ]);
  }
  const restarted = bootstrapFixture();
  await restarted.scope().startup(restarted.args, APP_STARTUP);
  assert.equal(restarted.instances.length, 1);
  assert.deepEqual(restarted.notices, []);
});

test("unsupported temporary installs do not wait for an XPI completion event or claim a restart will retain them", async () => {
  const f = bootstrapFixture();
  f.addon.temporarilyInstalled = true;
  const context = f.scope();
  await context.install(f.args, ADDON_INSTALL);
  await context.startup(f.args, ADDON_INSTALL);
  assert.equal(f.listeners.size, 0);
  assert.deepEqual(f.chrome, []);
  assert.deepEqual(f.notices, [
    ["Immersive Translate", "__addonRef__-oidc-temporary-install-unverified"],
  ]);
});

test("a cancelled or failed receipt blocks startup silently and detaches only its own listener", async () => {
  for (const event of ["onInstallCancelled", "onInstallFailed"]) {
    const f = bootstrapFixture();
    const context = f.scope();
    await context.install(f.args, ADDON_INSTALL);
    await context.startup(f.args, ADDON_INSTALL);
    assert.equal(f.listeners.size, 1);
    for (const listener of [...f.listeners])
      listener[event]({ addon: { ...f.addon, id: "other@fixture" } });
    assert.equal(f.listeners.size, 1);
    for (const listener of [...f.listeners])
      listener[event]({ addon: f.addon });
    assert.equal(f.listeners.size, 0);
    f.complete(null);
    await context.startup(f.args, ADDON_ENABLE);
    assert.deepEqual(f.notices, []);
    assert.equal(f.instances.length, 0);
  }
});

test("failure of the exact drained receipt blocks its incoming scope even if the candidate is now missing", async () => {
  const f = bootstrapFixture();
  const old = f.scope();
  await old.startup(f.args, APP_STARTUP);
  const receipt = { state: 5, existingAddon: f.addon, addon: f.addon };
  f.installs.push(receipt);
  const stopped = old.shutdown(f.args, ADDON_UPGRADE);
  f.instances[0].cleanup.resolve();
  await stopped;
  const replacement = f.scope();
  await replacement.install(f.args, ADDON_INSTALL);
  await replacement.startup(f.args, ADDON_INSTALL);
  delete receipt.addon;
  for (const listener of [...f.listeners]) listener.onInstallFailed(receipt);
  assert.equal(f.listeners.size, 0);
  await replacement.startup(f.args, ADDON_ENABLE);
  assert.equal(f.instances.length, 1);
  assert.deepEqual(f.notices, []);
});

test("application shutdown detaches a pending install listener and its deferred startup", async () => {
  const f = bootstrapFixture();
  const context = f.scope();
  await context.install(f.args, ADDON_INSTALL);
  await context.startup(f.args, ADDON_INSTALL);
  await context.shutdown(f.args, APP_SHUTDOWN);
  assert.equal(f.listeners.size, 0);
  f.complete(null);
  assert.equal(f.instances.length, 0);
});

function hooksFixture({ autoTranslate = false, drainError } = {}) {
  const hostReady = defer(),
    prefs = defer(),
    start = defer(),
    events = [];
  const business = [];
  let observer, reportStartupReady, activeLease, engineColdStart;
  const addon = { data: { alive: true, config: { addonRef: "fixture" } } };
  const makeItem = (
    id,
    {
      regular = false,
      pdf = false,
      parentID,
      translated = false,
      attachments = [],
    } = {},
  ) => ({
    id,
    parentID,
    parentItemID: parentID,
    translated,
    isRegularItem: () => regular,
    isPDFAttachment: () => pdf,
    getAttachments: () => attachments,
  });
  const items = new Map([
    [1, makeItem(1, { regular: true, attachments: [2, 4] })],
    [2, makeItem(2, { pdf: true, parentID: 1 })],
    [3, makeItem(3, { pdf: true })],
    [4, makeItem(4, { pdf: true, parentID: 1, translated: true })],
    [5, makeItem(5)],
    [6, makeItem(6, { regular: true })],
    [7, makeItem(7, { regular: true })],
    [8, makeItem(8, { regular: true, attachments: [4, 5, 99] })],
    [9, makeItem(9, { pdf: true, parentID: 5 })],
    [10, makeItem(10, { pdf: true, parentID: 99 })],
  ]);
  const service = {
    queue: { restoring: true },
    session: {
      status: "NeedsLogin",
      error: null,
      capture() {
        if (!activeLease) throw new Error("login_required");
        return activeLease;
      },
      assert(lease) {
        if (lease !== activeLease) throw new Error("stale_session");
      },
    },
    get accountAction() {
      return service.session.status === "NeedsLogin" ? "login" : "logout";
    },
    requireReady() {
      business.push("login-required");
      return false;
    },
  };
  function changeAccount(sub) {
    activeLease = { binding: { sub } };
    service.session.status = "Ready";
    service.queue.restoring = false;
  }
  const prefModule = {
    getPref: (key) => key === "autoTranslate" && autoTranslate,
  };
  const taskModule = {
    shouldSkipAttachment: (item) => item.translated,
    addTasksToQueueByIds(ids, lease) {
      assert.equal(lease, activeLease);
      business.push(["tasks", lease.binding.sub, Array.from(ids)]);
    },
  };
  const engineModule = {
    startEngine: (_factory, coldStart, ready) => {
      engineColdStart = coldStart;
      reportStartupReady = ready;
      events.push("startEngine");
      return start.promise;
    },
    engine() {
      business.push("engine");
      return service;
    },
    disposeEngine() {
      events.push("disposeEngine");
      if (drainError) return Promise.reject(drainError);
    },
    notifyOidcError: () => events.push("startupError"),
  };
  const notifyModule = moduleFixture(
    "src/modules/notify.ts",
    {
      "../utils/prefs": prefModule,
      "./oidc/engine": engineModule,
      "./translate/task": taskModule,
    },
    {
      addon,
      Zotero: {
        Items: {
          get(id) {
            business.push(["item", id]);
            return items.get(id);
          },
        },
        Notifier: {
          registerObserver(callback, types) {
            assert.deepEqual(Array.from(types), ["item"]);
            observer = callback;
            events.push("registerNotifier");
            return "fixture-observer";
          },
          unregisterObserver(id) {
            assert.equal(id, "fixture-observer");
            observer = undefined;
            events.push("removeNotifier");
          },
        },
      },
    },
  );
  const mainWindow = (name) =>
    Object.assign(new EventTarget(), {
      name,
      closed: false,
      document: { name, querySelector: () => null },
      MozXULElement: { insertFTLIfNeeded: () => events.push(`locale:${name}`) },
    });
  const makeWindowMount = (kind) => (doc, signal) => {
    events.push(`${kind}:${doc.name}`);
    signal.addEventListener("abort", () =>
      events.push(`abort:${kind}:${doc.name}`),
    );
  };
  const a = mainWindow("a"),
    b = mainWindow("b");
  const progressWindows = [];
  const hooks = moduleFixture(
    "src/hooks.ts",
    {
      "./utils/locale": {
        initLocale: () => events.push("initLocale"),
        getString: (key, opts) =>
          opts?.args?.version ? `${key}:${opts.args.version}` : key,
      },
      "./modules/preference-window": {
        registerPrefs: () => {
          events.push("registerPrefs");
          return prefs.promise;
        },
        registerPrefsScripts: (win) => events.push(`settings:${win.name}`),
        disposePrefsScripts: () => events.push("disposePrefs"),
      },
      "./modules/shortcuts": {
        onShortcutKeydown: (event) =>
          events.push(`key:${event.currentTarget.name}`),
        registerReaderShortcuts: () => {
          events.push("registerReader");
          return () => events.push("removeReader");
        },
      },
      "./modules/menu": {
        registerMenu: makeWindowMount("item"),
        registerWindowMenu: makeWindowMount("view"),
      },
      "./modules/toolbar": {
        registerToolbar: makeWindowMount("toolbar"),
        removeToolbar: (doc) => events.push(`removeToolbar:${doc.name}`),
      },
      "./modules/notify": notifyModule,
      "./modules/translate/task": taskModule,
      "./modules/oidc/engine": engineModule,
      "./modules/oidc/protocol": {},
      "./modules/translate/task-manager": {
        closeTaskManager: () => events.push("closeManager"),
      },
      "./modules/translate/store": {
        initTasks: () => events.push("initTasks"),
      },
      "./utils/prefs": prefModule,
      "./utils/menu": {
        removeKnownMenuElements: (doc) =>
          events.push(`removeMenus:${doc.name}`),
      },
    },
    {
      addon,
      rootURI: "jar:file:///fixture.xpi!/",
      ztoolkit: { unregisterAll: () => events.push("unregisterToolkit") },
      Zotero: {
        Promise: { defer },
        initializationPromise: hostReady.promise,
        unlockPromise: Promise.resolve(),
        uiReadyPromise: Promise.resolve(),
        getMainWindows: () => [a],
        PreferencePanes: {
          unregister: (id) => events.push(`unregisterPane:${id}`),
        },
        ProgressWindow: class {
          constructor(options) {
            this.record = { options: { ...options }, shown: false };
            progressWindows.push(this.record);
          }
          changeHeadline(title, icon) {
            this.record.title = title;
            this.record.icon = icon;
          }
          addDescription(text) {
            this.record.description = text;
          }
          show() {
            this.record.shown = true;
          }
          startCloseTimer(ms) {
            this.record.closeMs = ms;
          }
        },
        logError: (error) => events.push(`error:${error.message}`),
      },
    },
  ).default;
  return {
    hooks,
    events,
    progressWindows,
    hostReady,
    prefs,
    start,
    a,
    b,
    business,
    changeAccount,
    get engineColdStart() {
      return engineColdStart;
    },
    notify(ids, event = "add", type = "item") {
      return observer?.notify(event, type, ids);
    },
    restore(sub) {
      changeAccount(sub);
      reportStartupReady(activeLease);
    },
    signOut(error = null) {
      activeLease = undefined;
      service.session.status = "NeedsLogin";
      service.session.error = error;
    },
    setAutoTranslate(enabled) {
      autoTranslate = enabled;
    },
  };
}

test("startup forwards the native cold-start flag to the engine without inferring it from readiness", async () => {
  for (const coldStart of [true, false]) {
    const f = hooksFixture();
    f.hostReady.resolve();
    f.prefs.resolve("fixture-pane");
    f.start.resolve();
    await f.hooks.onStartup(coldStart);
    assert.equal(f.engineColdStart, coldStart);
    await f.hooks.onShutdown();
  }
});

test("shutdown releases startup before Zotero readiness and prevents late registration", async () => {
  const f = hooksFixture();
  const startup = f.hooks.onStartup();
  f.hooks.onMainWindowLoad(f.a);
  await f.hooks.onShutdown();
  await startup;
  f.hostReady.resolve();
  await turn();
  assert.deepEqual(f.events, [
    "disposeEngine",
    "closeManager",
    "disposePrefs",
    "unregisterToolkit",
  ]);
});

test("a real engine shutdown failure still cleans up the UI but cannot certify hot replacement", async () => {
  const f = hooksFixture({ drainError: new Error("store close failed") });
  await assert.rejects(f.hooks.onShutdown(), /shutdown was not confirmed/);
  assert.ok(f.events.includes("unregisterToolkit"));
});

test("native shutdown waits for pending pane registration; a startup rollback unregisters its own pane", async () => {
  for (const rollback of [false, true]) {
    const f = hooksFixture();
    const startup = f.hooks.onStartup();
    f.hostReady.resolve();
    await turn();
    assert.ok(f.events.includes("registerPrefs"));
    let stopped = false;
    const stop = f.hooks.onShutdown(rollback).then(() => {
      stopped = true;
    });
    await turn();
    assert.equal(stopped, false);
    f.prefs.resolve("fixture-pane");
    await Promise.all([stop, startup]);
    assert.equal(
      f.events.some((event) => event.startsWith("locale:")),
      false,
    );
    assert.equal(f.events.includes("unregisterPane:fixture-pane"), rollback);
  }
});

test("windows register once, closing one leaves the other active, and shutdown detaches the early notifier", async () => {
  const f = hooksFixture();
  const startup = f.hooks.onStartup();
  f.hostReady.resolve();
  f.prefs.resolve("fixture-pane");
  await turn();
  f.hooks.onMainWindowLoad(f.a);
  f.hooks.onMainWindowLoad(f.b);
  f.hooks.onMainWindowLoad(f.b);
  for (const name of ["a", "b"]) {
    for (const kind of ["locale", "item", "view", "toolbar"]) {
      assert.equal(
        f.events.filter((event) => event === `${kind}:${name}`).length,
        1,
      );
    }
  }
  f.hooks.onMainWindowUnload(f.a);
  f.hooks.onMainWindowLoad(f.a);
  f.a.dispatchEvent(new Event("keydown"));
  f.b.dispatchEvent(new Event("keydown"));
  assert.deepEqual(
    f.events.filter((event) => event.startsWith("key:")),
    ["key:b"],
  );
  assert.equal(f.events.includes("unregisterToolkit"), false);
  const stop = f.hooks.onShutdown();
  assert.equal(f.hooks.onShutdown(), stop);
  await stop;
  f.b.dispatchEvent(new Event("keydown"));
  f.start.resolve();
  await startup;
  assert.deepEqual(
    f.events.filter((event) => event.startsWith("key:")),
    ["key:b"],
  );
  for (const name of ["a", "b"]) {
    for (const kind of [
      "abort:item",
      "abort:view",
      "abort:toolbar",
      "removeToolbar",
      "removeMenus",
    ]) {
      assert.equal(
        f.events.filter((event) => event === `${kind}:${name}`).length,
        1,
      );
    }
  }
  assert.equal(
    f.events.filter((event) => event === "registerNotifier").length,
    1,
  );
  assert.equal(
    f.events.filter((event) => event === "removeNotifier").length,
    1,
  );
  assert.equal(f.events.includes("removeReader"), true);
  assert.equal(f.events.includes("closeManager"), true);
});

test("a registered item observer is removed exactly once at shutdown", async () => {
  const f = hooksFixture();
  f.hostReady.resolve();
  f.prefs.resolve("fixture-pane");
  f.start.resolve();
  await f.hooks.onStartup();
  assert.equal(
    f.events.filter((event) => event === "registerNotifier").length,
    1,
  );
  await f.hooks.onShutdown();
  await f.hooks.onShutdown();
  assert.equal(
    f.events.filter((event) => event === "removeNotifier").length,
    1,
  );
});

test("startup captures before preferences finish and consumes eligible adds once under the restored account", async () => {
  const f = hooksFixture({ autoTranslate: true });
  const startup = f.hooks.onStartup();
  f.hostReady.resolve();
  await turn();
  assert.ok(f.events.includes("registerNotifier"));
  assert.equal(f.events.includes("startEngine"), false);
  assert.equal(f.notify([1, 2, 3, 4, 5, 99]), undefined);
  f.notify([6], "modify");
  f.notify([7], "add", "file");
  f.prefs.resolve("fixture-pane");
  await turn();
  f.notify([1, 2]);
  assert.deepEqual(f.business, []);
  f.restore("account-a");
  f.start.resolve();
  await startup;
  assert.deepEqual(f.business, [
    "engine",
    ["item", 1],
    ["item", 2],
    ["item", 3],
    ["item", 4],
    ["item", 5],
    ["item", 99],
    ["tasks", "account-a", [1, 2]],
  ]);
  f.changeAccount("account-b");
  f.notify([6]);
  assert.deepEqual(f.business.at(-1), ["tasks", "account-b", [6]]);
  await f.hooks.onShutdown();
});

test("auto-translate disabled at capture or replay performs no business I/O or enqueue", async () => {
  for (const enabledAtCapture of [false, true]) {
    const f = hooksFixture({ autoTranslate: enabledAtCapture });
    const startup = f.hooks.onStartup();
    f.hostReady.resolve();
    f.prefs.resolve("fixture-pane");
    await turn();
    f.notify([1]);
    f.setAutoTranslate(!enabledAtCapture);
    f.restore("account-a");
    f.start.resolve();
    await startup;
    assert.deepEqual(f.business, []);
    f.setAutoTranslate(false);
    f.notify([2]);
    assert.deepEqual(f.business, []);
    f.setAutoTranslate(true);
    f.notify([6]);
    assert.deepEqual(f.business, [
      "engine",
      ["item", 6],
      ["tasks", "account-a", [6]],
    ]);
    await f.hooks.onShutdown();
  }
});

test("startup events never replay after failed restore, shutdown, or a replacement account", async () => {
  for (const outcome of ["failed", "signed-out", "stopped", "replaced"]) {
    const f = hooksFixture({ autoTranslate: true });
    const startup = f.hooks.onStartup();
    f.hostReady.resolve();
    f.prefs.resolve("fixture-pane");
    await turn();
    f.notify([1]);
    if (outcome === "failed") {
      f.restore("account-a");
      f.start.reject(new Error("restore failed"));
    } else {
      if (outcome === "stopped") {
        f.restore("account-a");
        await f.hooks.onShutdown();
      } else if (outcome === "replaced") {
        f.restore("account-a");
        f.changeAccount("account-b");
      }
      f.start.resolve();
    }
    await startup;
    assert.deepEqual(f.business, outcome === "replaced" ? ["engine"] : []);
    if (outcome === "stopped") {
      assert.equal(
        f.events.filter((event) => event === "removeNotifier").length,
        1,
      );
    } else {
      f.changeAccount("account-b");
      f.notify([6]);
      assert.deepEqual(f.business.slice(-3), [
        "engine",
        ["item", 6],
        ["tasks", "account-b", [6]],
      ]);
      await f.hooks.onShutdown();
    }
  }
});

test("signed-out notifications prompt only for eligible additions and never replay on login", async () => {
  const f = hooksFixture({ autoTranslate: true });
  const startup = f.hooks.onStartup();
  f.hostReady.resolve();
  f.prefs.resolve("fixture-pane");
  await turn();
  f.notify([2]); // Startup additions must not prompt or replay after signed-out startup.
  f.start.resolve();
  await startup;
  assert.deepEqual(f.business, []);

  f.setAutoTranslate(false);
  f.notify([1, 2]);
  assert.deepEqual(f.business, []);
  f.setAutoTranslate(true);
  f.notify([3, 4, 5, 6, 8, 9, 10, 99]);
  assert.equal(f.business.includes("login-required"), false);
  f.business.length = 0;
  f.notify([2]);
  assert.equal(
    f.business.filter((entry) => entry === "login-required").length,
    1,
  );
  f.business.length = 0;
  f.notify([1]);
  assert.equal(
    f.business.filter((entry) => entry === "login-required").length,
    1,
  );

  f.business.length = 0;
  f.changeAccount("account-a");
  await turn();
  assert.deepEqual(f.business, []);
  f.notify([2]);
  assert.deepEqual(f.business, [
    "engine",
    ["item", 2],
    ["tasks", "account-a", [2]],
  ]);

  f.business.length = 0;
  f.signOut();
  f.notify([2]);
  assert.equal(
    f.business.filter((entry) => entry === "login-required").length,
    1,
  );
  f.business.length = 0;
  f.signOut("logout_not_persisted");
  f.notify([2]);
  assert.equal(f.business.includes("login-required"), false);
  await f.hooks.onShutdown();
});

function engineFixture() {
  const opened = defer(),
    restored = defer(),
    queueDisposed = defer(),
    events = [];
  const { startEngine, disposeEngine, engine } = moduleFixture(
    "src/modules/oidc/engine.ts",
    {
      "../../utils/prefs": {},
      "../../utils/dialog": {},
      "../../utils/locale": {},
      "./network-warning": {},
      "./account-pane": {},
      "./release-config": { releaseConfiguration: () => ({}) },
      "./types": { OidcError: Error },
      "./host-adapter": {
        OidcHostAdapter: class {
          database() {
            events.push("database");
            return {};
          }
          cleanStartupDownloads() {
            events.push("cleanStartupDownloads");
          }
        },
      },
      "./state-store": {
        OidcStateStore: class {
          open() {
            events.push("open");
            return opened.promise;
          }
          close() {
            events.push("close");
          }
        },
      },
      "./session-owner": {
        OidcSessionOwner: class {
          startup() {
            events.push("restore");
            return restored.promise;
          }
          dispose() {
            events.push("disposeSession");
            restored.resolve();
          }
        },
      },
      "./api-client": { ZoteroApiClient: class {} },
      "./task-queue": {
        OidcTaskQueue: class {
          dispose() {
            events.push("disposeQueue");
            return queueDisposed.promise;
          }
        },
      },
    },
    { addon: { data: { prefsWindows: new Map() } } },
  );
  const start = (coldStart = true) =>
    startEngine(() => {
      events.push("protocol");
      return {};
    }, coldStart);
  return { start, disposeEngine, engine, opened, queueDisposed, events };
}

test("shutdown waits for SQLite open and closes it without publishing a stale service", async () => {
  const f = engineFixture();
  const starting = f.start();
  await turn();
  assert.deepEqual(f.events, ["database", "open"]);
  const stopping = f.disposeEngine();
  assert.equal(stopping, f.disposeEngine());
  assert.throws(f.engine, /engine_unavailable/);
  f.opened.resolve();
  await Promise.all([starting, stopping]);
  assert.deepEqual(f.events, ["database", "open", "close"]);
  await f.start();
  assert.equal(f.events.length, 3);
});

test("shutdown invalidates a published session and drains the queue before SQLite closes", async () => {
  const f = engineFixture();
  f.opened.resolve();
  const starting = f.start();
  assert.equal(f.start(), starting);
  await turn();
  assert.ok(f.engine().session);
  const stopping = f.disposeEngine();
  assert.throws(f.engine, /engine_unavailable/);
  await turn();
  assert.deepEqual(f.events, [
    "database",
    "open",
    "cleanStartupDownloads",
    "protocol",
    "restore",
    "disposeSession",
    "disposeQueue",
  ]);
  f.queueDisposed.resolve();
  await Promise.all([starting, stopping]);
  assert.equal(f.events.at(-1), "close");
  assert.equal(f.events.filter((event) => event === "close").length, 1);
});

test("hot engine startup opens the store and restores its session without sweeping past downloads", async () => {
  const f = engineFixture();
  f.opened.resolve();
  const starting = f.start(false);
  await turn();
  assert.deepEqual(f.events, ["database", "open", "protocol", "restore"]);
  f.queueDisposed.resolve();
  await Promise.all([starting, f.disposeEngine()]);
  assert.equal(f.events.at(-1), "close");
});

test("a task manager window is owned before DOM initialization", async () => {
  const opened = [];
  const task = {};
  const addon = { data: { alive: true, task } };
  const { showTaskManager, closeTaskManager } = moduleFixture(
    "src/modules/translate/task-manager.ts",
    {
      "../../utils/window": { isWindowAlive: (win) => win && !win.closed },
      "../../../package.json": { config: { addonRef: "fixture" } },
      "../../utils/locale": {},
      "../oidc/engine": {},
      "../../config": {},
      "../language": {},
      "../../utils/dialog": {},
      "./task": {},
      "../../utils/const": {},
      "./persistence": {},
    },
    {
      addon,
      Zotero: {
        Promise: { defer },
        getMainWindow: () => ({
          openDialog(_uri, _name, _features, args) {
            const win = Object.assign(new EventTarget(), {
              closed: false,
              focused: 0,
              focus() {
                this.focused++;
              },
              close() {
                this.closed = true;
                this.dispatchEvent(new Event("unload"));
              },
            });
            opened.push({ win, args });
            return win;
          },
        }),
      },
    },
  );
  const pending = showTaskManager();
  await showTaskManager();
  assert.equal(opened.length, 1);
  assert.equal(task.window, opened[0].win);
  assert.equal(opened[0].win.focused, 1);
  addon.data.alive = false;
  closeTaskManager();
  assert.equal(opened[0].win.closed, true);
  await pending;
  opened[0].args._initPromise.resolve();
  await showTaskManager();
  assert.equal(task.window, undefined);
  assert.equal(task.tableHelper, undefined);
  assert.equal(opened.length, 1);
});

test("task manager ignores Gecko's initial about:blank unload and still renders table and binds real unload", async () => {
  const buttons = new Map();
  const makeButton = (id) => {
    const el = Object.assign(new EventTarget(), { id });
    buttons.set(id, el);
    return el;
  };
  let rendered = 0,
    intervals = 0;
  const rows = [
    {
      localTaskId: "t1",
      attachmentFilename: "paper.pdf",
      status: "translating",
      stage: "uploading",
      progress: 25,
    },
  ];
  const task = { translationTaskList: rows };
  const addon = { data: { alive: true, task } };
  let opened;
  const { showTaskManager } = moduleFixture(
    "src/modules/translate/task-manager.ts",
    {
      "../../utils/window": { isWindowAlive: (win) => win && !win.closed },
      "../../../package.json": { config: { addonRef: "fixture" } },
      "../../utils/locale": { getString: (k) => k },
      "../oidc/engine": {
        engine: () => ({
          session: { capture: () => ({}), assert() {} },
          queue: { restoring: false },
        }),
        notifyOidcError() {},
        oidcErrorMessage: (c) => c,
      },
      "../../config": {
        getTranslateModeLabel: (v) => v,
        getTranslateModelLabel: (v) => v,
      },
      "../language": { getLanguageName: (v) => v },
      "../../utils/dialog": { showDialog() {} },
      "./task": {},
      "../../utils/const": {},
      "./persistence": {},
    },
    {
      addon,
      ztoolkit: {
        VirtualizedTable: class {
          setContainerId() {
            return this;
          }
          setProp() {
            return this;
          }
          render() {
            rendered++;
            this.treeInstance = { selection: { selected: new Map() } };
            return this;
          }
        },
      },
      Zotero: {
        locale: "zh-CN",
        Promise: { defer },
        getMainWindow: () => ({
          openDialog(_uri, _name, _features, args) {
            const win = Object.assign(new EventTarget(), {
              closed: false,
              location: { href: "about:blank" },
              document: { querySelector: (sel) => makeButton(sel.slice(1)) },
              setInterval() {
                intervals++;
                return 1;
              },
              focus() {},
              close() {
                this.closed = true;
                this.dispatchEvent(new Event("unload"));
              },
            });
            opened = { win, args };
            return win;
          },
        }),
      },
    },
  );
  const pending = showTaskManager();
  // Simulate Gecko unloading the initial about:blank document while navigating to taskManager.xhtml.
  opened.win.dispatchEvent(new Event("unload"));
  assert.equal(task.window, opened.win);
  opened.win.location.href = "chrome://fixture/content/taskManager.xhtml";
  opened.args._initPromise.resolve();
  await pending;
  assert.equal(
    rendered,
    1,
    "VirtualizedTable renders after about:blank unload",
  );
  assert.equal(intervals, 1, "500ms refresh timer starts");
  assert.equal(buttons.has("refresh"), true, "button listeners attach");
  // Real close after initialization cleans up task.window and tableHelper.
  opened.win.close();
  assert.equal(task.window, undefined);
  assert.equal(task.tableHelper, undefined);
});

test("reader shortcut teardown detaches existing frames and ignores a reader that initializes later", async () => {
  const mounted = new EventTarget(),
    late = new EventTarget(),
    lateInit = defer(),
    actions = [];
  const readers = [
    { _initPromise: Promise.resolve(), _iframeWindow: mounted },
    { _initPromise: lateInit.promise, _iframeWindow: late },
  ];
  const addon = {
    data: { alive: true, config: { addonID: "fixture" } },
    hooks: { onShortcuts: (action) => actions.push(action) },
  };
  let callback;
  const { registerReaderShortcuts } = moduleFixture(
    "src/modules/shortcuts.ts",
    {
      "../utils/prefs": {
        getPref: (key) =>
          ({
            enableShortcuts: true,
            shortcutTranslate: "Mod+Shift+B",
            shortcutTaskManager: "Mod+Shift+H",
          })[key],
      },
    },
    {
      addon,
      Components: { utils: { isDeadWrapper: () => false } },
      Zotero: {
        isMac: false,
        logError(error) {
          throw error;
        },
        Reader: {
          _readers: readers,
          registerEventListener(name, handler, id) {
            assert.equal(name, "renderToolbar");
            assert.equal(id, "fixture");
            callback = handler;
          },
          unregisterEventListener(name, handler) {
            assert.equal(name, "renderToolbar");
            assert.equal(handler, callback);
            callback = undefined;
          },
        },
      },
    },
  );
  const keydown = (frame) =>
    frame.dispatchEvent(
      Object.assign(new Event("keydown"), {
        key: "B",
        ctrlKey: true,
        shiftKey: true,
      }),
    );
  const stop = registerReaderShortcuts();
  await turn();
  keydown(mounted);
  assert.deepEqual(actions, ["translate"]);
  stop();
  assert.equal(callback, undefined);
  lateInit.resolve();
  await turn();
  keydown(mounted);
  keydown(late);
  assert.deepEqual(actions, ["translate"]);
});

test("restart prompt offers Restart Zotero Now and restarts only when confirmed (not on later or temporary installs)", async () => {
  for (const mode of ["zotero-quit", "services-startup", "later"]) {
    const f = bootstrapFixture();
    const prompts = [];
    const quits = [];
    Object.assign(f.Services.prompt, {
      BUTTON_POS_0: 1,
      BUTTON_POS_1: 256,
      BUTTON_TITLE_IS_STRING: 127,
      BUTTON_POS_0_DEFAULT: 0,
      confirmEx(_win, title, message, _flags, btn0, btn1) {
        prompts.push([title, message, btn0, btn1]);
        return mode === "later" ? 1 : 0;
      },
    });
    if (mode === "zotero-quit") {
      f.Zotero.Utilities = {
        Internal: { quit: (restart) => quits.push(["zotero", restart]) },
      };
    } else {
      f.Services.startup = {
        eAttemptQuit: 2,
        eRestart: 16,
        quit: (flags) => quits.push(["services", flags]),
      };
    }
    const context = f.scope();
    await context.install(f.args, ADDON_INSTALL);
    await context.startup(f.args, ADDON_INSTALL);
    f.complete(null);
    assert.deepEqual(prompts, [
      [
        "Immersive Translate",
        "__addonRef__-oidc-restart-required",
        "__addonRef__-oidc-restart-now",
        "__addonRef__-oidc-restart-later",
      ],
    ]);
    assert.deepEqual(f.notices, []);
    if (mode === "zotero-quit") assert.deepEqual(quits, [["zotero", true]]);
    else if (mode === "services-startup")
      assert.deepEqual(quits, [["services", 18]]);
    else assert.deepEqual(quits, []);
  }

  const temp = bootstrapFixture();
  let confirmCalls = 0;
  Object.assign(temp.Services.prompt, {
    BUTTON_POS_0: 1,
    BUTTON_POS_1: 256,
    BUTTON_TITLE_IS_STRING: 127,
    BUTTON_POS_0_DEFAULT: 0,
    confirmEx() {
      confirmCalls++;
      return 0;
    },
  });
  temp.addon.temporarilyInstalled = true;
  const tempScope = temp.scope();
  await tempScope.install(temp.args, ADDON_INSTALL);
  assert.equal(confirmCalls, 0);
  assert.deepEqual(temp.notices, [
    ["Immersive Translate", "__addonRef__-oidc-temporary-install-unverified"],
  ]);
});

test("hot replacement forwards installed version to hooks and shows a ProgressWindow notice, while cold startup stays silent", async () => {
  const f = bootstrapFixture();
  const old = f.scope();
  await old.startup(f.args, APP_STARTUP);
  assert.equal(f.instances[0].hotReplacedVersion, undefined);
  const receipt = { state: 5, existingAddon: f.addon, addon: f.addon };
  f.installs.push(receipt);
  const stopped = old.shutdown(f.args, ADDON_UPGRADE);
  f.instances[0].cleanup.resolve();
  await stopped;
  const replacement = f.scope();
  await replacement.install(f.args, ADDON_INSTALL);
  await replacement.startup(f.args, ADDON_INSTALL);
  f.complete(null, f.addon, receipt);
  assert.equal(f.instances.length, 2);
  assert.equal(f.instances[1].coldStart, false);
  assert.equal(f.instances[1].hotReplacedVersion, f.args.version);

  const coldHooks = hooksFixture();
  const coldBoot = coldHooks.hooks.onStartup(true);
  coldHooks.hostReady.resolve();
  coldHooks.prefs.resolve("pane-1");
  coldHooks.start.resolve();
  await coldBoot;
  assert.deepEqual(coldHooks.progressWindows, []);

  const hotHooks = hooksFixture();
  const hotBoot = hotHooks.hooks.onStartup(false, "0.0.25-beta.1");
  hotHooks.hostReady.resolve();
  hotHooks.prefs.resolve("pane-2");
  hotHooks.start.resolve();
  await hotBoot;
  assert.deepEqual(hotHooks.progressWindows, [
    {
      options: { closeOnClick: true },
      title: "Immersive Translate",
      icon: "jar:file:///fixture.xpi!/content/icons/favicon@16x16.png",
      description: "oidc-install-updated:0.0.25-beta.1",
      shown: true,
      closeMs: 4000,
    },
  ]);
});

test("reinstalling while Add-ons Manager still holds a pending uninstall clears only this addon before restart", async () => {
  const f = bootstrapFixture();
  const staleSelf = { id: f.args.id, version: "0.0.25-beta.0" };
  const otherAddon = { id: "other-plugin@example", version: "1.0.0" };
  const pendingUninstallAddons = new Set([staleSelf, otherAddon]);
  const removedBars = [];
  const addonList = {
    pendingUninstallAddons,
    removePendingUninstallBar(entry) {
      removedBars.push(entry);
    },
  };
  const addonsDoc = {
    documentURI: "chrome://mozapps/content/extensions/aboutaddons.html",
    querySelectorAll: (selector) =>
      selector === "addon-list" ? [addonList] : [],
  };
  const viewerWin = {
    document: {
      documentURI: "chrome://zotero/content/standalone/basicViewer.xhtml",
      querySelectorAll: (selector) =>
        selector === "browser" ? [{ contentDocument: addonsDoc }] : [],
    },
  };
  f.Services.wm = {
    getEnumerator: () => [viewerWin],
  };

  const context = f.scope();
  await context.install(f.args, ADDON_INSTALL);
  await context.startup(f.args, ADDON_INSTALL);
  f.complete(staleSelf.version);

  assert.equal(pendingUninstallAddons.has(staleSelf), false);
  assert.equal(pendingUninstallAddons.has(otherAddon), true);
  assert.deepEqual(removedBars, [staleSelf]);
  assert.equal(f.notices.length, 1);
});
