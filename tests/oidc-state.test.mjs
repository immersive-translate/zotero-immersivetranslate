import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceModule } from "./load-typescript.mjs";
const { OidcStateStore } = await import(await sourceModule("state-store"));
const { OidcError } = await import(await sourceModule("types"));
const owner = {
  environment: "test",
  issuer: "https://issuer.example/oidc",
  sub: "Account-A",
};
const binding = { ...owner, clientId: "synthetic-client" };
const task = (id, overrides = {}) => ({
  id,
  owner,
  phase: "submitted",
  pdfId: "known-pdf",
  legacySource: null,
  details: {
    attachmentId: 7,
    parentItemId: 3,
    libraryId: 1,
    attachmentFilename: "original.pdf",
    targetLanguage: "zh-CN",
    results: {
      dual: { state: "notStarted" },
      translation: { state: "imported", attachmentId: 88 },
    },
    hidden: false,
    error: null,
  },
  ...overrides,
});
async function fixture(t, setup) {
  const directory = await mkdtemp(join(tmpdir(), "imt-oidc-sqlite-fixture-"));
  const databasePath = join(directory, "state.sqlite");
  let db = new DatabaseSync(databasePath);
  let failure;
  function prepare(sql) {
    // Zotero's Sqlite.sys.mjs rejects literal LIKE patterns before SQLite sees the query.
    if (/\bLIKE\b\s(?![@:?])/i.test(sql))
      throw new Error("Please enter a LIKE clause with bindings");
    return db.prepare(sql);
  }
  function failQuery(sql) {
    const error =
      typeof failure === "function"
        ? failure(sql)
        : /^(INSERT|UPDATE|DELETE)/.test(sql) && failure;
    if (error) throw new Error(error);
  }
  const adapter = {
    async queryAsync(sql, params = []) {
      failQuery(sql);
      return prepare(sql).all(...params);
    },
    async valueQueryAsync(sql, params = []) {
      failQuery(sql);
      const row = prepare(sql).get(...params);
      return row ? Object.values(row)[0] : null;
    },
    async executeTransaction(work) {
      db.exec("BEGIN");
      try {
        const result = await work();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    async closeDatabase() {
      db.close();
    },
  };
  setup?.(db);
  let store = new OidcStateStore(adapter);
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    get store() {
      return store;
    },
    get db() {
      return db;
    },
    fail(value) {
      failure = value;
    },
    async reopen() {
      await store.close();
      db = new DatabaseSync(databasePath);
      store = new OidcStateStore(adapter);
      await store.open();
    },
  };
}

test("own SQLite schema, pragmas, exact owner and paged task rows", async (t) => {
  const { store, db } = await fixture(t);
  await store.open();
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1);
  assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
  assert.equal(db.prepare("PRAGMA synchronous").get().synchronous, 2);
  assert.equal(db.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 0);
  await store.setBinding(binding, () => {});
  assert.deepEqual(await store.activeBinding(), binding);
  await store.save(task("a"), () => {}, true);
  await store.save(task("b"), () => {}, true);
  await store.save(
    task("other", { owner: { ...owner, sub: "account-a" } }),
    () => {},
    true,
  );
  assert.deepEqual(
    (await store.page(owner, "", 1)).map((row) => row.id),
    ["a"],
  );
  assert.deepEqual(
    (await store.page(owner, "a", 1)).map((row) => row.id),
    ["b"],
  );
  assert.deepEqual(
    (await store.page({ ...owner, sub: "account-a" })).map((row) => row.id),
    ["other"],
  );
});

test("generation change before commit rolls back pointer and preserves future store usability", async (t) => {
  const { store } = await fixture(t);
  await store.open();
  await store.setBinding(binding, () => {});
  let checks = 0;
  await assert.rejects(
    store.setBinding(null, () => {
      if (++checks === 2) throw new OidcError("stale_session");
    }),
    /stale_session/,
  );
  assert.deepEqual(await store.activeBinding(), binding);
  await store.setBinding(null, () => {});
  assert.equal(await store.activeBinding(), null);
});

for (const abandoned of [false, true]) {
  test(`legacy ${abandoned ? "abandonment" : "completion"} survives reopen and prevents readoption; normal row is removed`, async (t) => {
    const f = await fixture(t);
    await f.store.open();
    const legacy = task("legacy", { legacySource: "stable-selected-source" });
    await f.store.save(legacy, () => {}, true);
    await f.store.finish(legacy, abandoned, () => {});
    const fresh = task("fresh");
    await f.store.save(fresh, () => {}, true);
    await f.store.finish(fresh, abandoned, () => {});
    await f.reopen();
    const row = f.db
      .prepare("SELECT * FROM oidc_tasks WHERE local_task_id='legacy'")
      .get();
    assert.equal(row.phase, abandoned ? "legacyAbandoned" : "legacyCompleted");
    assert.equal(row.details_json, "{}");
    assert.equal(row.pdf_id, "known-pdf");
    assert.equal(row.legacy_source, "stable-selected-source");
    assert.equal(
      await f.store.save(
        task("duplicate", { legacySource: "stable-selected-source" }),
        () => {},
        true,
      ),
      false,
    );
    assert.equal(
      f.db
        .prepare(
          "SELECT local_task_id FROM oidc_tasks WHERE local_task_id='fresh'",
        )
        .get(),
      undefined,
    );
  });
}

test("clear transaction cannot hide unknown delivery or overwrite known PDF/results", async (t) => {
  const { store } = await fixture(t);
  await store.open();
  const known = task("known");
  const pending = task("pending");
  pending.details.results.dual = { state: "importPending" };
  const preparing = task("preparing", { phase: "preparing", pdfId: null });
  await store.save(known, () => {}, true);
  await store.save(pending, () => {}, true);
  await store.save(preparing, () => {}, true);
  await store.hide(["known", "pending", "preparing"], ["preparing"], () => {});
  const rows = new Map((await store.page(owner)).map((row) => [row.id, row]));
  assert.equal(rows.get("known").details.hidden, true);
  assert.equal(rows.get("known").pdfId, "known-pdf");
  assert.deepEqual(rows.get("known").details.results.translation, {
    state: "imported",
    attachmentId: 88,
  });
  assert.equal(rows.get("pending").details.hidden, false);
  assert.equal(rows.get("pending").details.results.dual.state, "importPending");
  assert.equal(rows.get("preparing").phase, "paused");
});

test("unknown existing schema is retained instead of recreated", async (t) => {
  const { store, db } = await fixture(t, (db) => {
    db.exec(
      "CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES('keep'); PRAGMA user_version=2",
    );
  });
  await assert.rejects(store.open(), /state_schema_invalid/);
  assert.equal(db.prepare("SELECT value FROM sentinel").get().value, "keep");
  assert.equal(
    db.prepare("SELECT name FROM sqlite_master WHERE name='oidc_tasks'").get(),
    undefined,
  );
});

for (const failure of ["SQLITE_FULL", "SQLITE_BUSY", "SQLITE_IOERR"]) {
  for (const operation of ["save", "abandon"]) {
    test(`${failure} during ${operation} preserves the committed row and permits explicit retry`, async (t) => {
      const f = await fixture(t);
      await f.store.open();
      const original = task("original", { legacySource: "retained-source" });
      await f.store.save(original, () => {}, true);
      const changed = task("original", {
        legacySource: "retained-source",
        phase: "awaitingDelivery",
      });
      const write = () =>
        operation === "abandon"
          ? f.store.finish(original, true, () => {})
          : f.store.save(changed, () => {});
      f.fail(failure);
      await assert.rejects(write(), /state_(full|busy|io)/);
      assert.equal(
        f.db
          .prepare(
            "SELECT phase FROM oidc_tasks WHERE local_task_id='original'",
          )
          .get().phase,
        "submitted",
      );
      f.fail(undefined);
      await f.store.retryStorage();
      await write();
      await f.reopen();
      const row = (await f.store.page(owner))[0];
      assert.equal(
        row.phase,
        operation === "abandon" ? "legacyAbandoned" : "awaitingDelivery",
      );
      assert.equal(row.legacySource, "retained-source");
      assert.equal(row.pdfId, "known-pdf");
      assert.equal(
        await f.store.save(
          task("duplicate", { legacySource: "retained-source" }),
          () => {},
          true,
        ),
        false,
      );
    });
  }
}

test("an initial INSERT rolled back before commit can be explicitly abandoned without deleting a different owner's task", async (t) => {
  const f = await fixture(t);
  await f.store.open();
  const original = task("initial", { phase: "preparing", pdfId: null });
  f.fail((sql) => sql === "SELECT changes()" && "SQLITE_FULL");
  await assert.rejects(
    f.store.save(original, () => {}, true),
    /state_full/,
  );
  assert.deepEqual(
    f.db.prepare("SELECT local_task_id FROM oidc_tasks").all(),
    [],
  );
  f.fail(undefined);
  await f.store.retryStorage();
  const other = task("initial", { owner: { ...owner, sub: "Other" } });
  await f.store.save(other, () => {}, true);
  await f.store.finish(original, true, () => {}, true);
  assert.deepEqual(await f.store.page(owner), []);
  assert.deepEqual(await f.store.page(other.owner), [other]);
  await assert.rejects(
    f.store.finish(original, true, () => {}),
    /state_task_missing/,
  );
});

test("abandoning an unconfirmed INSERT removes its row if the transaction did commit", async (t) => {
  const { store } = await fixture(t);
  await store.open();
  const original = task("initial", { phase: "preparing", pdfId: null });
  await store.save(original, () => {}, true);
  await store.finish(original, true, () => {}, true);
  assert.deepEqual(await store.page(owner), []);
});

for (const operation of ["page", "checkpoint"]) {
  test(`a ${operation} failure after a successful probe latches storage without blocking sign-out`, async (t) => {
    const f = await fixture(t);
    await f.store.open();
    await f.store.setBinding(binding, () => {});
    const original = task("original");
    await f.store.save(original, () => {}, true);
    await f.store.retryStorage();
    f.fail(
      (sql) =>
        (operation === "page"
          ? sql.startsWith("SELECT * FROM oidc_tasks")
          : sql.startsWith("UPDATE oidc_tasks")) && "SQLITE_IOERR",
    );
    const read = () => f.store.page(owner);
    const write = () =>
      f.store.save({ ...original, phase: "paused" }, () => {});
    await assert.rejects(operation === "page" ? read() : write(), /state_io/);
    f.fail(undefined);
    await assert.rejects(read(), /state_io/);
    await f.store.setBinding(null, () => {});
    assert.equal(
      f.db.prepare("SELECT active_binding_json FROM oidc_meta").get()
        .active_binding_json,
      null,
    );
    await f.store.retryStorage();
    assert.deepEqual(await read(), [original]);
    await write();
    assert.equal((await read())[0].phase, "paused");
  });
}
