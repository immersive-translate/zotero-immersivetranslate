import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import { sourceModule } from "./load-typescript.mjs";

const accountPaneModule = await import(await sourceModule("account-pane"));
const { bindAccountPane, renderAccountPane } = accountPaneModule;
const sessionModule = await import(await sourceModule("session-owner"));
const { OidcSessionOwner } = sessionModule;
const markup = await readFile(
  new URL("../addon/content/preferences.xhtml", import.meta.url),
  "utf8",
);
const ids = [...markup.matchAll(/\bid="(oidc-[^"]+)"/g)].map(
  (match) => match[1],
);
const actions = ["login", "cancel", "logout", "retry-logout"];
const paneID = "plugin-pane-account-test";

test("membership messages use static localizable markup and locale-aware dates", async () => {
  for (const name of ["pro", "max", "none", "unavailable", "expires"]) {
    assert.match(
      markup,
      new RegExp(
        `id="oidc-membership-${name}"[^>]*data-l10n-id="pref-oidc-membership-${name}"`,
      ),
    );
  }
  for (const locale of ["en-US", "zh-CN"]) {
    const messages = await readFile(
      new URL(`../addon/locale/${locale}/preferences.ftl`, import.meta.url),
      "utf8",
    );
    for (const name of ["pro", "max", "none", "unavailable", "expires"]) {
      assert.match(
        messages,
        new RegExp(`^pref-oidc-membership-${name} = .+`, "m"),
      );
    }
    assert.match(
      messages,
      /pref-oidc-membership-expires = .*DATETIME\(\$date,/,
    );
  }
});

function pane({
  shown = true,
  registerWindow,
  onEnter = () => {},
  onSearchShow = () => {},
  onExpiry = () => {},
} = {}) {
  const timers = new Map();
  let nextTimer = 0;
  const window = Object.assign(new EventTarget(), { closed: false });
  window.setTimeout = (callback, delay) => {
    const id = ++nextTimer;
    timers.set(id, { callback, delay });
    return id;
  };
  window.clearTimeout = (id) => timers.delete(id);
  const doc = Object.assign(new EventTarget(), {
    activeElement: null,
    defaultView: window,
    hidden: false,
    querySelector: () => null,
  });
  window.document = doc;
  const root = new EventTarget();
  const container = {
    hidden: true,
    classList: { contains: (name) => name === "pane-container" },
  };
  root.parentElement = container;
  const navigation = new EventTarget();
  navigation.value = null;
  const nodes = new Map(
    ids.map((id) => [
      id,
      Object.assign(new EventTarget(), {
        textContent: "",
        hidden: true,
        attributes: {},
        getAttribute(name) {
          return this.attributes[name] ?? null;
        },
        removeAttribute(name) {
          delete this.attributes[name];
          if (name === "hidden") this.hidden = false;
          if (name === "src") delete this.src;
        },
        setAttribute(name, value) {
          this.attributes[name] = value;
          if (name === "hidden") this.hidden = value === "true";
        },
        focus() {
          doc.activeElement = this;
        },
        async decode() {},
      }),
    ]),
  );
  const account = nodes.get("oidc-account");
  account.parentElement = root;
  account.isConnected = true;
  doc.getElementById = (id) =>
    id === "prefs-navigation" ? navigation : (nodes.get(id) ?? null);
  const select = (id) => {
    navigation.value = id;
    navigation.dispatchEvent(new Event("select"));
  };
  const show = () => {
    container.hidden = false;
    root.dispatchEvent(new Event("showing"));
  };
  const showSearch = () => {
    // Zotero clears the sidebar selection, unhides the container, then
    // dispatches showing on its direct child before filtering the results.
    navigation.value = null;
    show();
  };
  let controller;
  if (registerWindow) {
    registerWindow(window);
  } else {
    controller = new AbortController();
    bindAccountPane(doc, account, controller.signal, {
      paneID,
      onEnter,
      onSearchShow,
      onExpiry,
    });
  }
  if (shown) {
    select(paneID);
    show();
  }
  return {
    window,
    doc,
    root,
    container,
    controller,
    select,
    show,
    showSearch,
    timers,
    node: (id) => nodes.get(`oidc-${id}`),
    available: () =>
      actions.filter((action) => !nodes.get(`oidc-${action}`).hidden),
    render: (view) => renderAccountPane(doc, view),
  };
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const ready = (profile) => ({
  status: "Signed in",
  action: "logout",
  signedIn: true,
  profile,
});

const sessionConfig = {
  issuer: "https://issuer.example/oidc",
  clientId: "fixture",
  environment: "test",
};

class MemorySessionStore {
  binding = null;
  async open() {}
  async close() {}
  async activeBinding() {
    return this.binding;
  }
  async retryStorage() {}
  async setBinding(binding, valid) {
    valid();
    this.binding = binding;
  }
  async page() {
    return [];
  }
}

function memoryCredentials() {
  let credential;
  return {
    read() {
      return credential;
    },
    async save(_binding, saved, valid) {
      valid();
      credential = saved;
    },
    async remove(_binding, valid) {
      valid();
      credential = undefined;
    },
    async settled() {},
  };
}

function sessionWithLogin(
  login,
  refresh = async () => {
    throw new Error("Unexpected token refresh");
  },
  membership,
) {
  return new OidcSessionOwner(
    sessionConfig,
    new MemorySessionStore(),
    memoryCredentials(),
    {
      async cancel() {},
      async revoke() {},
      login,
      refresh,
      membership,
    },
  );
}

async function moduleFixture(path, dependencies, globals) {
  const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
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
      ...globals,
      exports,
      AbortController,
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

async function preferencesFixture(t, protocol) {
  const config = { addonID: "account-test@fixture", addonRef: "account-test" };
  const windows = new Map();
  const globals = {
    addon: {
      data: {
        alive: true,
        config,
        prefsWindows: windows,
        task: { translationTaskList: [] },
      },
    },
    Zotero: { PreferencePanes: { register: async () => paneID } },
    rootURI: "fixture/",
    ztoolkit: { UI: { replaceElement() {} } },
  };
  const locale = { getString: (key) => key };
  const preferences = { getPref: () => undefined };
  const engineModule = await moduleFixture(
    "src/modules/oidc/engine.ts",
    {
      ...Object.fromEntries(
        await Promise.all(
          ["api-client", "task-queue", "types"].map(async (name) => [
            `./${name}`,
            await import(await sourceModule(name)),
          ]),
        ),
      ),
      "./account-pane": accountPaneModule,
      "./session-owner": sessionModule,
      "./host-adapter": {
        OidcHostAdapter: class {
          credentials = memoryCredentials();
          async database() {
            return {};
          }
        },
      },
      "./state-store": { OidcStateStore: MemorySessionStore },
      "./release-config": {
        releaseConfiguration: () => ({
          ...sessionConfig,
          apiBase: "https://api.example/zotero",
        }),
      },
      "./network-warning": {},
      "../../utils/dialog": {},
      "../../utils/locale": locale,
      "../../utils/prefs": preferences,
    },
    globals,
  );
  const prefs = await moduleFixture(
    "src/modules/preference-window.ts",
    {
      "../../package.json": { config },
      "../utils/locale": locale,
      "../utils/prefs": preferences,
      "./language": { getLanguages: () => [] },
      "../config": {
        translateModes: [],
        translateModels: [],
        dualModeOptions: [],
        fontFamilyOptions: [],
        ocrWorkaroundOptions: [],
        layoutModelOptions: [],
      },
      "./oidc/account-pane": accountPaneModule,
      "./oidc/engine": engineModule,
      "./shortcuts": {},
    },
    globals,
  );

  t.after(async () => {
    prefs.disposePrefsScripts();
    await engineModule.disposeEngine();
  });
  await engineModule.startEngine(() => protocol, false);
  await prefs.registerPrefs();
  return {
    session: engineModule.engine().session,
    registerWindow: prefs.registerPrefsScripts,
    windows,
  };
}

function sessionPane(session, { onEnter, onExpiry }) {
  const project = () =>
    account.render(
      session.status === "Ready"
        ? ready(session.profile)
        : {
            status: "",
            action: session.status === "NeedsLogin" ? "login" : undefined,
          },
    );
  const account = pane({
    shown: false,
    onEnter: () => {
      project();
      onEnter();
    },
    onSearchShow: project,
    onExpiry,
  });
  session.onChanged = session.onProfileChanged = project;
  return account;
}

test("refreshes on selected showing and native reactivation, not preload, search or focus", () => {
  let entries = 0;
  const { doc, node, select, show, showSearch, render, root, controller } =
    pane({
      shown: false,
      onEnter: () => entries++,
    });
  const activate = () => doc.defaultView.dispatchEvent(new Event("activate"));
  const deactivate = () =>
    doc.defaultView.dispatchEvent(new Event("deactivate"));

  // The pane's load hook binds while preloading or hovering. Search makes it
  // visible and sends the same wrapper event, but no navigation item is selected.
  render(ready({ displayName: "Not yet rendered" }));
  assert.equal(node("account-name").textContent, "");
  showSearch();
  activate();
  assert.equal(entries, 0);

  select(paneID);
  activate();
  assert.equal(entries, 0, "selection needs its wrapper showing first");
  show();
  activate();
  assert.equal(entries, 1, "showing and activation are one initial entry");
  render(ready({ displayName: "Cached" }));
  render(ready({ displayName: "Changed by a session notification" }));
  show();
  doc.defaultView.dispatchEvent(new Event("focus"));
  assert.equal(entries, 1);

  deactivate();
  activate();
  activate();
  assert.equal(entries, 2, "return from another window refreshes once");
  select("different-pane");
  deactivate();
  activate();
  show();
  render({ status: "", action: "login" });
  assert.equal(
    node("account-name").textContent,
    "Changed by a session notification",
  );
  assert.equal(node("logout").hidden, false);
  assert.equal(entries, 2, "unrelated pane activity does not refresh");
  select(paneID);
  show();
  assert.equal(entries, 3, "re-entering the pane refreshes once");

  root.dispatchEvent(new Event("unload"));
  deactivate();
  activate();
  select(paneID);
  show();
  controller.abort();
  assert.equal(entries, 3);
});

test("counts showing before initial activation as a single entry", () => {
  let entries = 0;
  const { doc, show } = pane({ onEnter: () => entries++ });
  assert.equal(entries, 1);
  doc.defaultView.dispatchEvent(new Event("activate"));
  show();
  assert.equal(entries, 1);
});

test("re-renders the same pane across login, recovery, Ready and sign-out failure", () => {
  const { doc, node, available, render } = pane();
  render({ status: "", action: "login" });
  assert.deepEqual(available(), ["login"]);
  assert.equal(node("account-summary").hidden, true);
  node("login").focus();

  render({ status: "Waiting for browser sign-in", action: "cancel" });
  assert.deepEqual(available(), ["cancel"]);
  assert.equal(doc.activeElement, node("cancel"));

  render({
    status: "Signed in. Restoring translation tasks…",
    signedIn: true,
    profile: { displayName: "陈小明" },
  });
  assert.deepEqual(available(), []);
  assert.equal(doc.activeElement, node("account-heading"));
  assert.equal(node("account-name").textContent, "陈小明");
  assert.equal(node("avatar-initial").textContent, "陈");

  render(ready({ displayName: "<Example>", maskedEmail: "e•••@•••.example" }));
  assert.deepEqual(available(), ["logout"]);
  assert.equal(node("account-name").textContent, "<Example>");
  assert.equal(node("account-email").textContent, "e•••@•••.example");

  const maskedEmail = "•••@•••.example";
  render(ready({ displayName: maskedEmail, maskedEmail }));
  assert.equal(node("account-name").hidden, true);
  assert.equal(node("account-email").textContent, maskedEmail);
  assert.equal(node("avatar-initial").textContent, "");

  render(ready());
  assert.equal(node("status").textContent, "Signed in");
  assert.equal(node("account-error").textContent, "");
  assert.equal(node("account-name").hidden, true);
  assert.equal(node("account-email").hidden, true);
  assert.equal(node("avatar-initial").textContent, "");

  render({
    status: "",
    action: "retry-logout",
    error: "Sign-out was not saved.",
    profile: { displayName: "Must not leak" },
  });
  assert.deepEqual(available(), ["retry-logout"]);
  assert.equal(node("account-error").textContent, "Sign-out was not saved.");
  assert.equal(node("account-name").textContent, "");
  assert.equal(node("account-email").textContent, "");
  assert.equal(node("avatar").hidden, true);
});

test("renders only current validated membership and clears it on sign-out or account change", () => {
  const { node, render, timers } = pane();
  const details = node("membership-details");
  const pro = node("membership-pro");
  const max = node("membership-max");
  const expires = node("membership-expires");
  const future = new Date(Date.now() + 60_000).toISOString();
  render(
    ready({
      displayName: "First",
      membership: { tier: "pro", expiresAt: future },
    }),
  );
  assert.equal(pro.hidden, false);
  assert.equal(max.hidden, true);
  assert.equal(expires.hidden, false);
  assert.equal(
    JSON.parse(expires.getAttribute("data-l10n-args")).date,
    Date.parse(future),
  );
  assert.equal(timers.size, 1);

  expires.textContent = "Old localized date";
  const secondFuture = new Date(Date.parse(future) + 60_000).toISOString();
  render(
    ready({
      displayName: "Second",
      membership: { tier: "max", expiresAt: secondFuture },
    }),
  );
  assert.equal(expires.textContent, "");
  assert.equal(
    JSON.parse(expires.getAttribute("data-l10n-args")).date,
    Date.parse(secondFuture),
  );
  assert.equal(pro.hidden, true);
  assert.equal(max.hidden, false);
  assert.equal(timers.size, 1);
  expires.textContent = "Second localized date";
  render(ready({ membership: { tier: "none", expiresAt: null } }));
  assert.equal(pro.hidden, true);
  assert.equal(max.hidden, true);
  assert.equal(node("membership-none").hidden, false);
  assert.equal(expires.hidden, true);
  assert.equal(expires.getAttribute("data-l10n-args"), null);
  assert.equal(expires.textContent, "");
  assert.equal(timers.size, 0);

  for (const membership of [
    undefined,
    null,
    { tier: "pro" },
    { tier: "pro", expiresAt: "invalid" },
    { tier: "max", expiresAt: new Date(Date.now() - 1).toISOString() },
    { tier: "none" },
    { tier: "none", expiresAt: future },
    { tier: "unknown", expiresAt: null },
  ]) {
    render(ready({ membership }));
    assert.equal(pro.hidden, true);
    assert.equal(max.hidden, true);
    assert.equal(node("membership-unavailable").hidden, false);
    assert.equal(expires.hidden, true);
  }
  render({
    status: "",
    action: "login",
    profile: { membership: { tier: "pro", expiresAt: future } },
  });
  assert.equal(pro.hidden, true);
  assert.equal(max.hidden, true);
  assert.equal(details.hidden, true);
  assert.equal(node("membership-unavailable").hidden, true);
  assert.equal(expires.getAttribute("data-l10n-args"), null);
});

test("background refresh failure clears a search-only account and all live settings windows", async (t) => {
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  const expiresAt = Date.now() + 1000;
  const profile = {
    displayName: "Alice",
    maskedEmail: "a•••@•••.example",
    picture: "https://lh3.googleusercontent.com/alice",
    membership: { tier: "pro", expiresAt: new Date(expiresAt).toISOString() },
  };
  const readProfile = t.mock.fn(async () => profile);
  const refresh = t.mock.fn(async () => {
    throw new Error("Rejected refresh credential");
  });
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(new Uint8Array([1]), {
        headers: { "Content-Type": "image/png" },
      }),
  );
  const { session, registerWindow, windows } = await preferencesFixture(t, {
    async cancel() {},
    async login() {
      return {
        sub: "A",
        accessToken: "fixture-access",
        refreshToken: "fixture-refresh",
        nonce: "fixture-nonce",
        userInfoChecked: true,
        profile,
        readProfile,
      };
    },
    refresh,
    async membership() {
      return profile.membership;
    },
  });
  await session.login();
  await nextTurn();

  const search = pane({ shown: false, registerWindow });
  search.showSearch();
  assert.deepEqual(search.available(), ["logout"]);
  assert.equal(search.node("account-name").textContent, "Alice");
  assert.equal(search.node("account-name").hidden, false);
  assert.equal(search.node("account-email").textContent, profile.maskedEmail);
  assert.equal(search.node("avatar").hidden, false);
  assert.equal(search.node("avatar-initial").textContent, "A");
  assert.equal(search.node("avatar-image").hidden, true);
  assert.equal(search.node("membership-pro").hidden, false);
  assert.equal(search.node("membership-details").hidden, false);
  const expiry = search.node("membership-expires");
  assert.equal(expiry.hidden, false);
  assert.equal(
    JSON.parse(expiry.getAttribute("data-l10n-args")).date,
    expiresAt,
  );
  expiry.textContent = "Alice's localized expiry";
  await nextTurn();
  assert.equal(
    readProfile.mock.callCount(),
    0,
    "search alone does not request UserInfo",
  );
  assert.equal(
    fetch.mock.callCount(),
    0,
    "search alone does not request an avatar",
  );

  const selected = pane({ registerWindow });
  await nextTurn();
  assert.deepEqual(selected.available(), ["logout"]);
  assert.equal(selected.node("avatar-image").hidden, false);
  assert.match(selected.node("avatar-image").src, /^blob:/);
  assert.equal(
    readProfile.mock.callCount(),
    1,
    "only selected entry requests UserInfo",
  );
  assert.equal(
    fetch.mock.callCount(),
    1,
    "only selected entry requests an avatar",
  );

  const lease = session.capture();
  await assert.rejects(
    session.refresh(lease, session.accessToken(lease)),
    /login_required/,
  );
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(session.status, "NeedsLogin");
  assert.equal(session.profile, undefined);
  // Neither window receives another UI event between the failure and these assertions.
  for (const { node, available, timers } of [search, selected]) {
    assert.deepEqual(available(), ["login"]);
    for (const id of [
      "account-name",
      "account-email",
      "avatar-initial",
      "membership-expires",
    ]) {
      assert.equal(node(id).textContent, "", id);
    }
    for (const id of [
      "account-name",
      "account-email",
      "avatar",
      "avatar-image",
      "membership-pro",
      "membership-max",
      "membership-details",
      "membership-expires",
    ]) {
      assert.equal(node(id).hidden, true, id);
    }
    assert.equal(node("avatar-image").src, undefined);
    assert.equal(
      node("membership-expires").getAttribute("data-l10n-args"),
      null,
    );
    assert.equal(timers.size, 0);
  }

  selected.window.dispatchEvent(new Event("unload"));
  let unloadedDocumentReads = 0;
  Object.defineProperty(selected.window, "document", {
    get() {
      unloadedDocumentReads++;
      return selected.doc;
    },
  });
  await session.login();
  assert.equal(unloadedDocumentReads, 0);
  assert.deepEqual([...windows.keys()], [search.window]);
  assert.deepEqual(search.available(), ["logout"]);
  assert.equal(search.node("account-name").textContent, "Alice");
  assert.deepEqual(selected.available(), ["login"]);
  await nextTurn();
  assert.equal(
    readProfile.mock.callCount(),
    1,
    "session notifications do not request additional UserInfo",
  );
  assert.equal(
    fetch.mock.callCount(),
    1,
    "session notifications do not request additional avatars",
  );
});

test("first search showing clears the hidden account after background token refresh fails", async (t) => {
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  const expiresAt = Date.now() + 1000;
  const profile = {
    displayName: "Alice",
    maskedEmail: "a•••@•••.example",
    picture: "https://lh3.googleusercontent.com/alice",
    membership: { tier: "pro", expiresAt: new Date(expiresAt).toISOString() },
  };
  const refresh = t.mock.fn(async () => {
    throw new Error("Rejected refresh credential");
  });
  const readProfile = t.mock.fn(async () => profile);
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(new Uint8Array([1]), {
        headers: { "Content-Type": "image/png" },
      }),
  );
  const session = sessionWithLogin(
    async () => ({
      sub: "A",
      accessToken: "fixture-access",
      refreshToken: "fixture-refresh",
      nonce: "fixture-nonce",
      userInfoChecked: true,
      profile,
      readProfile,
    }),
    refresh,
    async () => profile.membership,
  );
  const refreshProfile = t.mock.fn(() => session.refreshProfile());
  const { node, container, select, show, showSearch, available } = sessionPane(
    session,
    {
      onEnter: refreshProfile,
      onExpiry: refreshProfile,
    },
  );
  await session.login();
  select(paneID);
  show();
  await nextTurn();
  const expiry = node("membership-expires");
  assert.deepEqual(available(), ["logout"]);
  assert.equal(node("account-name").textContent, "Alice");
  assert.equal(node("account-email").textContent, profile.maskedEmail);
  assert.equal(node("avatar-image").hidden, false);
  assert.equal(node("membership-pro").hidden, false);
  assert.equal(expiry.hidden, false);
  assert.equal(
    JSON.parse(expiry.getAttribute("data-l10n-args")).date,
    expiresAt,
  );
  expiry.textContent = "Alice's localized expiry";

  select("different-pane");
  container.hidden = true;
  const lease = session.capture();
  await assert.rejects(
    session.refresh(lease, session.accessToken(lease)),
    /login_required/,
  );
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(session.status, "NeedsLogin");
  assert.equal(session.profile, undefined);
  assert.equal(
    node("account-name").textContent,
    "Alice",
    "hidden session notification did not repaint the DOM",
  );

  showSearch();
  assert.deepEqual(available(), ["login"]);
  for (const id of ["account-name", "account-email", "avatar-initial"]) {
    assert.equal(node(id).textContent, "");
  }
  for (const id of [
    "avatar",
    "avatar-image",
    "membership-pro",
    "membership-max",
    "membership-details",
    "membership-expires",
  ]) {
    assert.equal(node(id).hidden, true);
  }
  assert.equal(node("avatar-image").src, undefined);
  assert.equal(expiry.textContent, "");
  assert.equal(expiry.getAttribute("data-l10n-args"), null);
  await nextTurn();
  assert.equal(
    refreshProfile.mock.callCount(),
    1,
    "only selected entry requested a profile refresh",
  );
  assert.equal(readProfile.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 1, "search made no avatar request");
});

test("visible search expires a paid membership locally and ignores an earlier search timer", async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const expiresAt = now + 1000;
  const profile = {
    displayName: "Bob",
    picture: "https://avatars.githubusercontent.com/bob",
    membership: { tier: "max", expiresAt: new Date(expiresAt).toISOString() },
  };
  const readProfile = t.mock.fn(async () => profile);
  const fetch = t.mock.method(globalThis, "fetch", () => {
    throw new Error("Unexpected avatar fetch");
  });
  const session = sessionWithLogin(
    async () => ({
      sub: "B",
      accessToken: "fixture-access",
      refreshToken: "fixture-refresh",
      nonce: "fixture-nonce",
      userInfoChecked: true,
      profile,
      readProfile,
    }),
    undefined,
    async () => profile.membership,
  );
  const refreshProfile = t.mock.fn(() => session.refreshProfile());
  const { node, container, select, showSearch, available, timers } =
    sessionPane(session, {
      onEnter: refreshProfile,
      onExpiry: refreshProfile,
    });
  await session.login();
  await nextTurn();
  assert.equal(node("account-name").textContent, "");
  showSearch();
  assert.deepEqual(available(), ["logout"]);
  assert.equal(node("account-name").textContent, "Bob");
  assert.equal(node("membership-max").hidden, false);
  const expiry = node("membership-expires");
  assert.equal(expiry.hidden, false);
  assert.equal(
    JSON.parse(expiry.getAttribute("data-l10n-args")).date,
    expiresAt,
  );
  const [[oldID, oldTimer]] = timers;

  select("different-pane");
  container.hidden = true;
  assert.equal(timers.size, 0);
  showSearch();
  assert.equal(timers.size, 1);
  const [[id, timer]] = timers;
  assert.notEqual(id, oldID);
  assert.equal(timer.delay, 1000);
  expiry.textContent = "Bob's localized expiry";

  // No host event or session notification occurs when the fake clock reaches expiry.
  now = expiresAt;
  oldTimer.callback();
  assert.equal(timers.get(id), timer);
  assert.equal(node("membership-max").hidden, false);
  assert.equal(expiry.textContent, "Bob's localized expiry");
  timers.delete(id);
  timer.callback();
  assert.equal(node("membership-max").hidden, true);
  assert.equal(node("membership-pro").hidden, true);
  assert.equal(expiry.hidden, true);
  assert.equal(expiry.textContent, "");
  assert.equal(expiry.getAttribute("data-l10n-args"), null);
  assert.equal(node("membership-details").hidden, false);
  assert.equal(node("membership-unavailable").hidden, false);
  assert.equal(node("membership-none").hidden, true);
  assert.equal(node("account-name").textContent, "Bob");
  assert.deepEqual(available(), ["logout"]);
  assert.equal(timers.size, 0);
  await nextTurn();
  assert.equal(refreshProfile.mock.callCount(), 0);
  assert.equal(readProfile.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("a search result clears account A on sign-out and shows B despite late A UserInfo", async (t) => {
  const clock = t.mock.method(Date, "now", () => 1_800_000_000_000);
  const expiryA = Date.now() + 1000;
  const expiryB = expiryA + 1000;
  const profiles = {
    A: {
      displayName: "Alice",
      maskedEmail: "a•••@•••.example",
      picture: "https://lh3.googleusercontent.com/alice",
      membership: { tier: "pro", expiresAt: new Date(expiryA).toISOString() },
    },
    B: {
      displayName: "Bob",
      maskedEmail: "b•••@•••.example",
      picture: "https://avatars.githubusercontent.com/bob",
      membership: { tier: "max", expiresAt: new Date(expiryB).toISOString() },
    },
  };
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(new Uint8Array([1]), {
        headers: { "Content-Type": "image/png" },
      }),
  );
  let finishA;
  const lateA = new Promise((resolve) => {
    finishA = resolve;
  });
  let signalA;
  let subject = "A";
  const session = sessionWithLogin(
    async () => ({
      sub: subject,
      accessToken: "fixture-access",
      refreshToken: "fixture-refresh",
      nonce: "fixture-nonce",
      userInfoChecked: true,
      profile: profiles[subject],
      readProfile(_token, _sub, signal) {
        assert.equal(subject, "A");
        signalA = signal;
        return lateA;
      },
    }),
    undefined,
    async (_token, sub) => profiles[sub].membership,
  );
  const refreshes = [];
  let readingA;
  const { doc, node, container, select, show, showSearch, available, timers } =
    sessionPane(session, {
      onEnter: () => {
        refreshes.push("entry");
        readingA = session.refreshProfile();
      },
      onExpiry: () => refreshes.push("expiry"),
    });

  await session.login();
  select(paneID);
  show();
  await nextTurn();
  const [oldTimer] = timers.values();
  assert.ok(oldTimer);
  assert.ok(signalA);
  assert.deepEqual(available(), ["logout"]);
  assert.equal(node("account-name").textContent, "Alice");
  assert.equal(node("avatar-initial").textContent, "A");
  assert.equal(node("account-email").textContent, profiles.A.maskedEmail);
  assert.equal(node("avatar-image").hidden, false);
  assert.equal(node("membership-pro").hidden, false);
  const expiry = node("membership-expires");
  assert.equal(JSON.parse(expiry.getAttribute("data-l10n-args")).date, expiryA);
  expiry.textContent = "Alice's localized expiry";

  showSearch();
  doc.defaultView.dispatchEvent(new Event("activate"));
  assert.deepEqual(available(), ["logout"]);
  const signingOut = session.logout();
  assert.equal(node("account-name").textContent, "");
  assert.equal(node("account-email").textContent, "");
  assert.equal(node("avatar-initial").textContent, "");
  assert.equal(node("avatar").hidden, true);
  assert.equal(node("avatar-image").hidden, true);
  assert.equal(node("avatar-image").src, undefined);
  assert.equal(node("membership-pro").hidden, true);
  assert.equal(node("membership-max").hidden, true);
  assert.equal(node("membership-details").hidden, true);
  assert.equal(expiry.getAttribute("data-l10n-args"), null);
  assert.equal(expiry.textContent, "");
  assert.equal(signalA.aborted, true);
  await signingOut;
  assert.deepEqual(available(), ["login"]);
  clock.mock.mockImplementation(() => expiryA);
  select("different-pane");
  container.hidden = true;

  subject = "B";
  await session.login();
  await nextTurn();
  assert.deepEqual(
    available(),
    ["login"],
    "B's hidden sign-in leaves the previous view alone",
  );
  showSearch();
  assert.equal(node("account-name").textContent, "Bob");
  finishA({ ...profiles.A, displayName: "Late Alice" });
  await readingA;
  assert.equal(session.capture().binding.sub, "B");
  const currentTimers = [...timers];
  oldTimer.callback();
  assert.deepEqual(
    [...timers],
    currentTimers,
    "the former selected timer cannot affect B's search period",
  );
  assert.deepEqual(available(), ["logout"]);
  assert.equal(node("account-name").textContent, "Bob");
  assert.equal(node("account-email").textContent, profiles.B.maskedEmail);
  assert.equal(node("avatar-initial").textContent, "B");
  assert.equal(node("avatar").hidden, false);
  assert.equal(node("avatar-image").hidden, true);
  assert.equal(node("membership-pro").hidden, true);
  assert.equal(node("membership-max").hidden, false);
  assert.equal(JSON.parse(expiry.getAttribute("data-l10n-args")).date, expiryB);
  assert.deepEqual(refreshes, ["entry"]);
  assert.equal(fetch.mock.callCount(), 1);
});

test("switching accounts in search drops an in-flight avatar and defers the new avatar until selection", async (t) => {
  const a = {
    displayName: "Alice",
    picture: "https://lh3.googleusercontent.com/alice",
  };
  const b = {
    displayName: "Bob",
    picture: "https://avatars.githubusercontent.com/bob",
  };
  const raster = () =>
    new Response(new Uint8Array([1]), {
      headers: { "Content-Type": "image/png" },
    });
  let finishA;
  const fetch = t.mock.method(globalThis, "fetch", (url) =>
    url === a.picture
      ? new Promise((resolve) => {
          finishA = resolve;
        })
      : Promise.resolve(raster()),
  );
  const { doc, node, select, show, showSearch, render } = pane();
  render(ready(a));
  showSearch();
  // A new account projection arrives while the search result is already visible.
  render(ready(b));

  assert.equal(node("avatar-initial").textContent, "B");
  assert.equal(fetch.mock.calls[0].arguments[1].signal.aborted, true);
  finishA(raster());
  await nextTurn();
  assert.equal(node("avatar-image").src, undefined);
  assert.equal(node("avatar-image").hidden, true);
  assert.equal(fetch.mock.callCount(), 1);

  select(paneID);
  doc.defaultView.dispatchEvent(new Event("activate"));
  render(ready(b));
  assert.equal(
    fetch.mock.callCount(),
    1,
    "selection without showing cannot start a fetch",
  );
  show();
  render(ready(b));
  await nextTurn();
  assert.deepEqual(
    fetch.mock.calls.map(({ arguments: [url] }) => url),
    [a.picture, b.picture],
  );
  assert.equal(node("avatar-image").hidden, false);
});

test("explicit null expiry keeps the paid badge, hides the entire details row and cancels even a due timer", (t) => {
  const now = 1_800_000_000_000;
  const clock = t.mock.method(Date, "now", () => now);
  let refreshes = 0;
  const { node, render, timers } = pane({ onExpiry: () => refreshes++ });
  const expires = node("membership-expires");
  render(
    ready({
      membership: {
        tier: "pro",
        expiresAt: new Date(now + 1000).toISOString(),
      },
    }),
  );
  assert.equal(timers.size, 1);
  const previous = [...timers.values()][0];
  expires.textContent = "Old localized date";
  clock.mock.mockImplementation(() => now + 1000);

  for (const tier of ["max", "pro"]) {
    render(ready({ membership: { tier, expiresAt: null } }));
    assert.equal(node("membership-pro").hidden, tier !== "pro");
    assert.equal(node("membership-max").hidden, tier !== "max");
    assert.equal(node("membership-details").hidden, true);
    assert.equal(node("membership-unavailable").hidden, true);
    assert.equal(node("membership-none").hidden, true);
    assert.equal(expires.hidden, true);
    assert.equal(expires.getAttribute("data-l10n-args"), null);
    assert.equal(expires.textContent, "");
    assert.equal(timers.size, 0);
  }
  previous.callback();
  assert.equal(refreshes, 0);
  assert.equal(node("membership-pro").hidden, false);

  render({ status: "", action: "login" });
  assert.equal(node("membership-pro").hidden, true);
  assert.equal(node("membership-max").hidden, true);
  assert.equal(node("membership-details").hidden, true);
  assert.equal(timers.size, 0);
});

test("uses session expiry validation and preserves a future sub-millisecond remainder", (t) => {
  const now = 1_800_000_000_000;
  const clock = t.mock.method(Date, "now", () => now);
  const { node, render, timers } = pane();
  const prefix = new Date(now).toISOString().slice(0, -1);
  const show = (expiresAt) =>
    render(ready({ membership: { tier: "pro", expiresAt } }));

  show(`${prefix}0001Z`);
  assert.equal(node("membership-pro").hidden, false);
  assert.equal(
    JSON.parse(node("membership-expires").getAttribute("data-l10n-args")).date,
    now,
  );
  assert.equal(timers.size, 1);
  const [id, timer] = [...timers.entries()][0];
  assert.equal(timer.delay, 1);
  timers.delete(id);
  clock.mock.mockImplementation(() => now + 1);
  timer.callback();
  assert.equal(node("membership-pro").hidden, true);
  assert.equal(node("membership-unavailable").hidden, false);
  assert.equal(timers.size, 0);

  for (const invalid of [
    "2099-06-01",
    "2099-06-01T12:00:00+00:00",
    "2099-02-30T12:00:00Z",
    "2099-06-01T12:00:00.12345678Z",
  ]) {
    show(invalid);
    assert.equal(node("membership-pro").hidden, true);
    assert.equal(node("membership-unavailable").hidden, false);
    assert.equal(timers.size, 0);
  }
});

test("refreshes once at the actual visible expiry, not at a max-delay chunk or on unload", (t) => {
  const clock = t.mock.method(Date, "now", () => 1_800_000_000_000);
  let refreshes = 0;
  const { doc, node, render, timers } = pane({
    onExpiry: () => {
      assert.equal(node("membership-pro").hidden, true);
      assert.equal(node("membership-unavailable").hidden, false);
      refreshes++;
    },
  });
  const expiry = Date.now() + 2_147_483_647 + 1000;
  const profile = {
    membership: { tier: "pro", expiresAt: new Date(expiry).toISOString() },
  };
  render(ready(profile));
  assert.equal([...timers.values()][0].delay, 2_147_483_647);
  let [id, timer] = [...timers.entries()][0];
  timers.delete(id);
  clock.mock.mockImplementation(() => expiry - 1000);
  timer.callback();
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, 1000);
  assert.equal(refreshes, 0);
  [id, timer] = [...timers.entries()][0];
  timers.delete(id);
  clock.mock.mockImplementation(() => expiry);
  // A notification can project the already-expired cached claim before its timer.
  render(ready());
  assert.equal(refreshes, 0);
  timer.callback();
  assert.equal(node("membership-pro").hidden, true);
  assert.equal(node("membership-unavailable").hidden, false);
  assert.equal(timers.size, 0);
  assert.equal(refreshes, 1);
  timer.callback();
  render(ready(profile));
  assert.equal(refreshes, 1);
  clock.mock.mockImplementation(() => expiry - 1000);
  render(ready(profile));
  assert.equal(timers.size, 1);
  const later = [...timers.values()][0];
  doc.defaultView.dispatchEvent(new Event("unload"));
  assert.equal(timers.size, 0);
  clock.mock.mockImplementation(() => expiry);
  later.callback();
  assert.equal(refreshes, 1);
});

test("does not update or request at hidden expiry and refreshes only on return", (t) => {
  const clock = t.mock.method(Date, "now", () => 1_800_000_000_000);
  const expiry = Date.now() + 1000;
  const profile = {
    membership: { tier: "max", expiresAt: new Date(expiry).toISOString() },
  };
  const refreshes = [];
  const account = pane({
    shown: false,
    onEnter: () => {
      account.render(ready(profile));
      refreshes.push("enter");
    },
    onExpiry: () => refreshes.push("expiry"),
  });
  const { doc, node, container, select, show, timers } = account;
  select(paneID);
  show();
  const timer = [...timers.values()][0];
  assert.equal(node("membership-max").hidden, false);
  assert.deepEqual(refreshes, ["enter"]);

  // Test the timeout's DOM guard even if the host hid the container before a
  // selection notification was received.
  container.hidden = true;
  timers.clear();
  clock.mock.mockImplementation(() => expiry);
  timer.callback();
  assert.equal(node("membership-max").hidden, false);
  assert.deepEqual(refreshes, ["enter"]);

  select("different-pane");
  select(paneID);
  show();
  assert.equal(node("membership-max").hidden, true);
  assert.deepEqual(refreshes, ["enter", "enter"]);
  assert.equal(timers.size, 0);

  clock.mock.mockImplementation(() => expiry - 1000);
  account.render(ready(profile));
  const inactiveTimer = [...timers.values()][0];
  doc.defaultView.dispatchEvent(new Event("deactivate"));
  assert.equal(
    timers.size,
    1,
    "losing keyboard focus alone does not hide a pane",
  );
  doc.hidden = true;
  timers.clear();
  clock.mock.mockImplementation(() => expiry);
  inactiveTimer.callback();
  assert.equal(node("membership-max").hidden, false);
  assert.deepEqual(refreshes, ["enter", "enter"]);
  doc.hidden = false;
  doc.defaultView.dispatchEvent(new Event("activate"));
  assert.equal(node("membership-max").hidden, true);
  assert.deepEqual(refreshes, ["enter", "enter", "enter"]);
});

test("a selected, visible pane expires even when its window loses focus", (t) => {
  const clock = t.mock.method(Date, "now", () => 1_800_000_000_000);
  const expiry = Date.now() + 1000;
  let refreshes = 0;
  const { doc, node, render, timers } = pane({ onExpiry: () => refreshes++ });
  render(
    ready({
      membership: { tier: "max", expiresAt: new Date(expiry).toISOString() },
    }),
  );
  doc.defaultView.dispatchEvent(new Event("deactivate"));
  const [[id, timer]] = timers;
  timers.delete(id);
  clock.mock.mockImplementation(() => expiry);
  timer.callback();
  assert.equal(node("membership-max").hidden, true);
  assert.equal(refreshes, 1);
});

test("pane abort cancels avatar and timer without touching a replacement pane", async (t) => {
  let finish;
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const old = pane();
  old.render(
    ready({
      membership: {
        tier: "pro",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      picture: "https://lh3.googleusercontent.com/example",
    }),
  );
  const timer = [...old.timers.values()][0];
  const image = old.node("avatar-image");
  const signal = fetch.mock.calls[0].arguments[1].signal;
  old.controller.abort();
  assert.equal(signal.aborted, true);
  assert.equal(old.timers.size, 0);

  const replacement = pane();
  const nextController = new AbortController();
  let lookups = 0;
  old.doc.getElementById = (id) => {
    lookups++;
    return replacement.doc.getElementById(id);
  };
  bindAccountPane(old.doc, replacement.node("account"), nextController.signal, {
    paneID,
    onEnter: () => {},
    onSearchShow: () => {},
    onExpiry: () => {},
  });
  replacement.show();
  renderAccountPane(
    old.doc,
    ready({ membership: { tier: "none", expiresAt: null } }),
  );
  lookups = 0;
  timer.callback();
  finish(
    new Response(new Uint8Array([1]), {
      headers: { "Content-Type": "image/png" },
    }),
  );
  await nextTurn();
  assert.equal(lookups, 0);
  assert.equal(image.hidden, true);
  assert.equal(replacement.node("membership-none").hidden, false);
  assert.equal(replacement.node("membership-pro").hidden, true);
  nextController.abort();
});

test("rejects unapproved avatar destinations without fetching", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => {
    throw new Error("Unexpected fetch");
  });
  const { node, render } = pane();
  for (const picture of [
    "https://127.0.0.1/avatar",
    "https://localhost/avatar",
    "https://s.immersivetranslate.com.example.invalid/avatar",
    "https://s.immersivetranslate.com:444/avatar",
    "https://name:password@avatars.githubusercontent.com/avatar",
    "http://lh3.googleusercontent.com/avatar",
    "blob:https://s.immersivetranslate.com/example",
    "data:image/png,example",
  ]) {
    render(ready({ displayName: "Example", picture }));
    assert.equal(node("avatar-initial").textContent, "E");
    assert.equal(node("avatar-image").hidden, true);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("fetches permitted raster avatars anonymously and discards late results on sign-out", async (t) => {
  const first = "https://lh3.googleusercontent.com/example";
  const second = "https://avatars.githubusercontent.com/example";
  const raster = () =>
    new Response(new Uint8Array([1, 2, 3]), {
      headers: { "Content-Type": "image/png" },
    });
  let finishSecond;
  const fetch = t.mock.method(globalThis, "fetch", (url) => {
    if (url === first) return Promise.resolve(raster());
    assert.equal(url, second);
    return new Promise((resolve) => {
      finishSecond = resolve;
    });
  });
  const { node, render } = pane();
  render(ready({ displayName: "Example", picture: first }));
  render(ready({ displayName: "Example", picture: first }));
  await nextTurn();
  assert.equal(fetch.mock.callCount(), 1);
  const [, options] = fetch.mock.calls[0].arguments;
  assert.equal(options.credentials, "omit");
  assert.equal(options.referrerPolicy, "no-referrer");
  assert.equal(options.redirect, "error");
  assert.equal(options.cache, "no-store");
  assert.match(node("avatar-image").src, /^blob:/);
  assert.equal(node("avatar-image").hidden, false);

  render(ready({ displayName: "Example", picture: second }));
  assert.equal(node("avatar-image").hidden, true);
  render({ status: "", action: "login" });
  assert.equal(fetch.mock.calls[1].arguments[1].signal.aborted, true);
  finishSecond(raster());
  await nextTurn();
  assert.equal(node("avatar-image").hidden, true);
  assert.equal(node("avatar-image").src, undefined);
});

test("keeps the initial when an avatar cannot be decoded", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(new Uint8Array([1]), {
        headers: { "Content-Type": "image/jpeg" },
      }),
  );
  const { node, render } = pane();
  node("avatar-image").decode = async () => {
    throw new Error("Invalid raster");
  };
  render(
    ready({
      displayName: "Example",
      picture: "https://s.immersivetranslate.com/example",
    }),
  );
  await nextTurn();
  assert.equal(node("avatar-initial").textContent, "E");
  assert.equal(node("avatar-image").hidden, true);
  assert.equal(node("avatar-image").src, undefined);
});
