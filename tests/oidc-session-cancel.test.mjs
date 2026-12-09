import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { sourceModule } from "./load-typescript.mjs";

const config = {
  environment: "test",
  issuer: "https://issuer.example/oidc",
  clientId: "fixture",
  apiBase: "https://api.example/zotero",
};
const engineFile = new URL("../src/modules/oidc/engine.ts", import.meta.url);
const engineSource = ts.transpileModule(await readFile(engineFile, "utf8"), {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
  },
}).outputText;
const modules = Object.fromEntries(
  await Promise.all(
    ["session-owner", "api-client", "state-store", "task-queue", "types"].map(
      async (name) => [`./${name}`, await import(await sourceModule(name))],
    ),
  ),
);
const { OidcStateStore } = modules["./state-store"];
const { OidcCredentialStore, credentialRealm } = await import(
  await sourceModule("credential-store")
);

function pause() {
  let reached, resume;
  const entered = new Promise((resolve) => {
    reached = resolve;
  });
  const pending = new Promise((resolve) => {
    resume = resolve;
  });
  return {
    entered,
    wait() {
      reached();
      return pending;
    },
    resume,
  };
}

async function fixture(t, boundary) {
  const gate = pause();
  const directory = await mkdtemp(join(tmpdir(), "imt-oidc-cancel-"));
  const path = join(directory, "state.sqlite");
  const logins = new Map(),
    refreshes = [],
    revocations = [];
  let current, view;
  const exports = {};
  const dependencies = {
    ...modules,
    "../../utils/prefs": {},
    "../../utils/dialog": {},
    "../../utils/locale": { getString: (key) => key },
    "./network-warning": {},
    "./host-adapter": {},
    "./release-config": {},
    "./account-pane": {
      renderAccountPane(_document, next) {
        view = next;
      },
    },
  };
  const window = { document: {}, closed: false };
  const addon = {
    data: {
      task: {},
      prefsWindows: new Map([[window, { pane: null, listeners: [] }]]),
    },
  };
  t.after(async () => {
    gate.resume();
    try {
      await current?.dispose();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  vm.runInNewContext(
    engineSource,
    {
      addon,
      exports,
      require(name) {
        assert.ok(
          Object.hasOwn(dependencies, name),
          `unexpected engine dependency: ${name}`,
        );
        return dependencies[name];
      },
    },
    { filename: engineFile.pathname },
  );

  function openStore() {
    const db = new DatabaseSync(path);
    let savingBinding = false;
    return new OidcStateStore({
      async queryAsync(sql, params = []) {
        const rows = db.prepare(sql).all(...params);
        if (
          sql.startsWith("UPDATE oidc_meta SET active_binding_json=") &&
          params[0] !== null
        )
          savingBinding = true;
        return rows;
      },
      async valueQueryAsync(sql, params = []) {
        const row = db.prepare(sql).get(...params);
        return row ? Object.values(row)[0] : null;
      },
      async executeTransaction(work) {
        savingBinding = false;
        db.exec("BEGIN");
        let result;
        try {
          result = await work();
          // `work` returned after both validity checks, but the DB has not yet committed.
          if (savingBinding && boundary === "commit") await gate.wait();
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        if (savingBinding && boundary === "receipt") await gate.wait();
        return result;
      },
      async closeDatabase() {
        db.close();
      },
    });
  }

  const tokens = (sub) => ({
    sub,
    accessToken: `access-${sub}`,
    refreshToken: `refresh-${sub}`,
    nonce: "fixture-nonce",
  });
  async function reopen(sub = "account-A") {
    await current?.dispose();
    const credentials = new OidcCredentialStore(
      {
        findLogins() {
          return [...logins.values()];
        },
        async addLoginAsync(record) {
          logins.set(record.username, record);
          if (boundary === "credential") await gate.wait();
        },
        modifyLogin(_previous, record) {
          logins.set(record.username, record);
        },
        removeLogin(record) {
          logins.delete(record.username);
        },
      },
      (binding, password) => ({
        origin: new URL(binding.issuer).origin,
        formActionOrigin: null,
        httpRealm: credentialRealm(binding),
        username: binding.sub,
        password,
      }),
    );
    const store = openStore();
    current = new exports.OidcEngine({ credentials }, store, config, {
      async login() {
        return tokens(sub);
      },
      async refresh(binding) {
        refreshes.push(binding.sub);
        return tokens(binding.sub);
      },
      async cancel() {},
      async revoke(token) {
        revocations.push(token);
      },
    });
    await store.open();
    await current.restoreSession();
    return current;
  }

  function subjectOnDisk() {
    const reader = new DatabaseSync(path, { readOnly: true });
    try {
      const { active_binding_json: pointer } = reader
        .prepare("SELECT active_binding_json FROM oidc_meta WHERE singleton=1")
        .get();
      return pointer === null ? null : JSON.parse(pointer).sub;
    } finally {
      reader.close();
    }
  }

  async function holdSignIn(engine) {
    const signingIn = engine.performAccountAction("login");
    await Promise.race([
      gate.entered,
      signingIn.then(() =>
        assert.fail(`sign-in settled before the ${boundary} gate`),
      ),
    ]);
    return { signingIn };
  }

  return {
    gate,
    reopen,
    holdSignIn,
    subjectOnDisk,
    logins,
    refreshes,
    revocations,
    get view() {
      return view;
    },
  };
}

test("cancel before binding handoff survives a late credential receipt and engine reopen", async (t) => {
  const f = await fixture(t, "credential");
  const engine = await f.reopen();
  const { signingIn } = await f.holdSignIn(engine);
  assert.equal(f.view.action, "cancel");
  assert.equal(f.logins.has("account-A"), true);
  await engine.performAccountAction("cancel");
  assert.equal(f.view.action, "login");
  f.gate.resume();
  await signingIn;
  assert.equal(f.subjectOnDisk(), null);

  const rebuilt = await f.reopen("account-B");
  assert.equal(rebuilt.accountAction, "login");
  assert.throws(() => rebuilt.session.capture(), /login_required/);
  assert.deepEqual(f.refreshes, []);
  await rebuilt.performAccountAction("login");
  assert.equal(rebuilt.session.capture().binding.sub, "account-B");
  assert.equal(f.subjectOnDisk(), "account-B");
  const restored = await f.reopen();
  assert.equal(restored.session.capture().binding.sub, "account-B");
  assert.deepEqual(f.refreshes, ["account-B"]);
});

for (const boundary of ["commit", "receipt"]) {
  test(`cancel is withdrawn through the SQLite ${boundary} delay, without breaking logout`, async (t) => {
    const f = await fixture(t, boundary);
    const engine = await f.reopen();
    const { signingIn } = await f.holdSignIn(engine);
    assert.equal(f.subjectOnDisk(), boundary === "commit" ? null : "account-A");
    assert.equal(f.view.status, "oidc-session-CommittingSignIn");
    assert.equal(f.view.action, undefined);
    assert.equal(f.view.signedIn, false);
    await engine.performAccountAction("cancel");
    await assert.rejects(engine.session.cancelLogin(), /stale_session/);
    assert.equal(engine.session.status, "CommittingSignIn");
    f.gate.resume();
    await signingIn;
    assert.equal(engine.session.capture().binding.sub, "account-A");
    assert.equal(f.subjectOnDisk(), "account-A");

    const rebuilt = await f.reopen();
    assert.equal(rebuilt.session.capture().binding.sub, "account-A");
    assert.deepEqual(f.refreshes, ["account-A"]);
    assert.equal(rebuilt.accountAction, "logout");
    await rebuilt.performAccountAction("logout");
    assert.equal(f.subjectOnDisk(), null);
    assert.equal(f.logins.has("account-A"), false);
    assert.deepEqual(f.revocations, ["refresh-account-A"]);
    const signedOut = await f.reopen();
    assert.equal(signedOut.accountAction, "login");
    assert.deepEqual(f.refreshes, ["account-A"]);
  });
}
