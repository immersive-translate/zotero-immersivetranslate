import {
  Binding,
  Owner,
  Task,
  Phase,
  bindingFrom,
  detailsFrom,
  OidcError,
  allDelivered,
} from "./types";

export interface StateDatabase {
  queryAsync(
    sql: string,
    params?: (string | number | null)[],
  ): Promise<Record<string, string | number | null>[]>;
  valueQueryAsync(
    sql: string,
    params?: (string | number | null)[],
  ): Promise<string | number | null>;
  executeTransaction<T>(work: () => Promise<T>): Promise<T>;
  closeDatabase(permanent: boolean): Promise<void>;
}

const phases: Phase[] = [
  "preparing",
  "submitting",
  "submitted",
  "awaitingDelivery",
  "paused",
  "submissionUnknown",
  "legacyCompleted",
  "legacyAbandoned",
];
const metaSQL =
  "CREATE TABLE oidc_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), active_binding_json TEXT NULL)";
const taskSQL =
  "CREATE TABLE oidc_tasks (local_task_id TEXT PRIMARY KEY NOT NULL, environment TEXT NOT NULL, issuer TEXT COLLATE BINARY NOT NULL, subject TEXT COLLATE BINARY NOT NULL, phase TEXT NOT NULL, pdf_id TEXT NULL, legacy_source TEXT UNIQUE NULL, details_json TEXT NOT NULL)";
const indexSQL =
  "CREATE INDEX oidc_tasks_owner ON oidc_tasks(environment, issuer, subject)";

/** The only writer of the external database. No network or attachment IO in transactions. */
export class OidcStateStore {
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  private failure: OidcError | undefined;
  constructor(private readonly db: StateDatabase) {}

  private serial<T>(work: () => Promise<T>, allowFailure = false): Promise<T> {
    const result = this.tail.then(async () => {
      if (this.closed) throw new OidcError("state_closed");
      if (this.failure && !allowFailure) throw this.failure;
      try {
        return await work();
      } catch (error) {
        if (
          error instanceof OidcError &&
          error.classification === "stale_session"
        )
          throw error;
        if (error instanceof OidcError) this.failure = error;
        else {
          const text =
            error instanceof Error ? error.name + " " + error.message : "";
          this.failure = new OidcError(
            /FULL|full/i.test(text)
              ? "state_full"
              : /BUSY|locked/i.test(text)
                ? "state_busy"
                : /corrupt|malformed/i.test(text)
                  ? "state_corrupt"
                  : "state_io",
          );
        }
        throw this.failure;
      }
    });
    this.tail = result.catch(() => undefined);
    return result;
  }

  open(): Promise<void> {
    return this.serial(async () => {
      const objects = await this.db.queryAsync(
        "SELECT name, sql FROM sqlite_master WHERE name NOT LIKE ? ORDER BY name",
        ["sqlite_%"],
      );
      const version = Number(
        await this.db.valueQueryAsync("PRAGMA user_version"),
      );
      if (!objects.length && version === 0) {
        await this.db.queryAsync("PRAGMA auto_vacuum=NONE");
        if (
          String(
            await this.db.valueQueryAsync("PRAGMA journal_mode=DELETE"),
          ).toLowerCase() !== "delete"
        )
          throw new OidcError("state_configuration_invalid");
        await this.db.queryAsync("PRAGMA synchronous=FULL");
        await this.db.executeTransaction(async () => {
          await this.db.queryAsync(metaSQL);
          await this.db.queryAsync(taskSQL);
          await this.db.queryAsync(indexSQL);
          await this.db.queryAsync(
            "INSERT INTO oidc_meta(singleton, active_binding_json) VALUES(1, NULL)",
          );
          await this.db.queryAsync("PRAGMA user_version=1");
        });
      } else {
        const expected: Record<string, string> = {
          oidc_meta: metaSQL,
          oidc_tasks: taskSQL,
          oidc_tasks_owner: indexSQL,
        };
        if (
          version !== 1 ||
          objects.length !== 3 ||
          objects.some((row) => expected[String(row.name)] !== row.sql)
        )
          throw new OidcError("state_schema_invalid");
        if (
          Number(
            await this.db.valueQueryAsync(
              "SELECT COUNT(*) FROM oidc_meta WHERE singleton=1",
            ),
          ) !== 1
        )
          throw new OidcError("state_schema_invalid");
        if (
          String(
            await this.db.valueQueryAsync("PRAGMA journal_mode"),
          ).toLowerCase() !== "delete" ||
          Number(await this.db.valueQueryAsync("PRAGMA auto_vacuum")) !== 0
        )
          throw new OidcError("state_schema_invalid");
        await this.db.queryAsync("PRAGMA synchronous=FULL");
      }
      if (
        Number(await this.db.valueQueryAsync("PRAGMA synchronous")) !== 2 ||
        Number(await this.db.valueQueryAsync("PRAGMA auto_vacuum")) !== 0
      )
        throw new OidcError("state_configuration_invalid");
    });
  }

  activeBinding(): Promise<Binding | null> {
    return this.serial(async () => {
      const json = await this.db.valueQueryAsync(
        "SELECT active_binding_json FROM oidc_meta WHERE singleton=1",
      );
      if (json === null) return null;
      if (typeof json !== "string") throw new OidcError("state_invalid");
      return bindingFrom(JSON.parse(json));
    });
  }

  setBinding(binding: Binding | null, valid: () => void): Promise<void> {
    return this.serial(async () => {
      await this.db.executeTransaction(async () => {
        valid();
        await this.db.queryAsync(
          "UPDATE oidc_meta SET active_binding_json=? WHERE singleton=1",
          [binding ? JSON.stringify(bindingFrom(binding)) : null],
        );
        if (Number(await this.db.valueQueryAsync("SELECT changes()")) !== 1)
          throw new OidcError("state_schema_invalid");
        valid();
      });
    }, binding === null);
  }

  page(owner: Owner, after = "", limit = 100): Promise<Task[]> {
    return this.serial(async () => {
      const rows = await this.db.queryAsync(
        "SELECT * FROM oidc_tasks WHERE environment=? AND issuer=? COLLATE BINARY AND subject=? COLLATE BINARY AND local_task_id>? ORDER BY local_task_id LIMIT ?",
        [owner.environment, owner.issuer, owner.sub, after, limit],
      );
      return rows.map((row) => {
        if (
          typeof row.phase !== "string" ||
          !phases.includes(row.phase as Phase) ||
          typeof row.local_task_id !== "string" ||
          typeof row.environment !== "string" ||
          typeof row.issuer !== "string" ||
          typeof row.subject !== "string" ||
          !(row.pdf_id === null || typeof row.pdf_id === "string") ||
          !(
            row.legacy_source === null || typeof row.legacy_source === "string"
          ) ||
          typeof row.details_json !== "string"
        )
          throw new OidcError("state_task_invalid");
        const terminal =
          row.phase === "legacyCompleted" || row.phase === "legacyAbandoned";
        return {
          id: row.local_task_id,
          owner: {
            environment: row.environment,
            issuer: row.issuer,
            sub: row.subject,
          },
          phase: row.phase as Phase,
          pdfId: row.pdf_id,
          legacySource: row.legacy_source,
          details: terminal
            ? JSON.parse(row.details_json)
            : detailsFrom(JSON.parse(row.details_json)),
        };
      });
    });
  }

  save(task: Task, valid: () => void, insert = false): Promise<boolean> {
    return this.serial(async () => {
      detailsFrom(task.details);
      let changed = true;
      await this.db.executeTransaction(async () => {
        valid();
        if (insert && task.legacySource) {
          if (
            await this.db.valueQueryAsync(
              "SELECT 1 FROM oidc_tasks WHERE legacy_source=?",
              [task.legacySource],
            )
          ) {
            changed = false;
            return;
          }
          valid();
        }
        if (insert) {
          await this.db.queryAsync(
            "INSERT INTO oidc_tasks(local_task_id,environment,issuer,subject,phase,pdf_id,legacy_source,details_json) VALUES(?,?,?,?,?,?,?,?)",
            [
              task.id,
              task.owner.environment,
              task.owner.issuer,
              task.owner.sub,
              task.phase,
              task.pdfId,
              task.legacySource,
              JSON.stringify(task.details),
            ],
          );
        } else {
          await this.db.queryAsync(
            "UPDATE oidc_tasks SET phase=?,pdf_id=?,details_json=? WHERE local_task_id=? AND environment=? AND issuer=? COLLATE BINARY AND subject=? COLLATE BINARY",
            [
              task.phase,
              task.pdfId,
              JSON.stringify(task.details),
              task.id,
              task.owner.environment,
              task.owner.issuer,
              task.owner.sub,
            ],
          );
        }
        if (Number(await this.db.valueQueryAsync("SELECT changes()")) !== 1)
          throw new OidcError("state_task_missing");
        valid();
      });
      return changed;
    });
  }

  hide(ids: string[], paused: string[], valid: () => void): Promise<void> {
    return this.serial(async () => {
      await this.db.executeTransaction(async () => {
        valid();
        for (const id of ids) {
          const rows = await this.db.queryAsync(
            "SELECT phase, details_json FROM oidc_tasks WHERE local_task_id=?",
            [id],
          );
          if (!rows.length) continue;
          const row = rows[0];
          if (
            typeof row.details_json !== "string" ||
            typeof row.phase !== "string"
          )
            throw new OidcError("state_task_invalid");
          if (
            row.phase === "submissionUnknown" ||
            row.phase.startsWith("legacy")
          )
            continue;
          const details = detailsFrom(JSON.parse(row.details_json));
          if (
            Object.values(details.results).some(
              (result) =>
                result?.state === "importPending" ||
                result?.state === "deliveryUnknown",
            )
          )
            continue;
          if (row.phase === "paused" && allDelivered(details)) continue;
          details.hidden = true;
          const phase =
            paused.includes(id) && row.phase === "preparing"
              ? "paused"
              : row.phase;
          valid();
          await this.db.queryAsync(
            "UPDATE oidc_tasks SET phase=?,details_json=? WHERE local_task_id=?",
            [phase, JSON.stringify(details), id],
          );
          valid();
        }
      });
    });
  }

  finish(
    task: Task,
    abandoned: boolean,
    valid: () => void,
    unconfirmedInsert = false,
  ): Promise<void> {
    return this.serial(async () => {
      await this.db.executeTransaction(async () => {
        valid();
        const identity = [
          task.id,
          task.owner.environment,
          task.owner.issuer,
          task.owner.sub,
        ];
        const where =
          "WHERE local_task_id=? AND environment=? AND issuer=? COLLATE BINARY AND subject=? COLLATE BINARY";
        if (task.legacySource)
          await this.db.queryAsync(
            `UPDATE oidc_tasks SET phase=?,details_json='{}' ${where}`,
            [abandoned ? "legacyAbandoned" : "legacyCompleted", ...identity],
          );
        else
          await this.db.queryAsync(`DELETE FROM oidc_tasks ${where}`, identity);
        const changes = Number(
          await this.db.valueQueryAsync("SELECT changes()"),
        );
        // A first INSERT may have rolled back. Still delete any row that did commit.
        if (
          changes !== 1 &&
          !(
            changes === 0 &&
            abandoned &&
            unconfirmedInsert &&
            !task.legacySource &&
            !task.pdfId
          )
        ) {
          throw new OidcError("state_task_missing");
        }
        valid();
      });
    });
  }

  retryStorage(valid?: () => void): Promise<void> {
    return this.serial(async () => {
      valid?.();
      if (
        this.failure &&
        !["state_full", "state_busy", "state_io"].includes(
          this.failure.classification,
        )
      )
        throw this.failure;
      if (Number(await this.db.valueQueryAsync("PRAGMA user_version")) !== 1)
        throw new OidcError("state_schema_invalid");
      valid?.();
      this.failure = undefined;
    }, true);
  }

  async close(): Promise<void> {
    await this.tail;
    this.closed = true;
    await this.db.closeDatabase(true);
  }
}
