import {
  Details,
  Lease,
  OidcError,
  Task,
  ResultKind,
  activeTask,
  allDelivered,
  classification,
  sameBinding,
  sameOwner,
  unknownDelivery,
} from "./types";
import { OidcStateStore } from "./state-store";
import { CreateTokenRejected } from "./api-client";

export interface QueueSession {
  capture(): Lease;
  assert(lease: Lease): void;
}
export type RepeatSubmissionApproval = Readonly<{
  lease: Lease;
  attachmentId: number;
  taskIds: ReadonlySet<string>;
}>;
type Progress = {
  status: string | null;
  overall_progress: number;
  currentStageName: string;
};
type ProjectedTask = Task & { unconfirmedSubmission?: true };
type ProgressRequest = {
  pdfId: string;
  lease: Lease;
  resolve: (progress: Progress) => void;
  reject: (error: unknown) => void;
};
export interface QueueOperations {
  prepare(task: Task, lease: Lease): Promise<Record<string, unknown>>;
  beforeCreate?(lease: Lease): Promise<void>;
  create(body: Record<string, unknown>, lease: Lease): Promise<string>;
  progress(pdfId: string, lease: Lease): Promise<Progress>;
  download(task: Task, kind: ResultKind, lease: Lease): Promise<string>;
  // Only the import owner can confirm that the native operation was never invoked.
  import(
    task: Task,
    path: string,
    lease: Lease,
  ): Promise<number | { beforeImportError: unknown }>;
  postprocess(attachmentId: number, lease: Lease): Promise<void>;
  cleanup(path: string): Promise<void>;
  project(
    tasks: Task[],
    progress: ReadonlyMap<string, number>,
    stages: ReadonlyMap<string, string>,
    preparing: ReadonlySet<string>,
    completed: ReadonlySet<string>,
  ): void;
  diagnoseProjectionFailure(): void;
  report(error: string): void;
  delay(milliseconds: number): Promise<void>;
  id(): string;
}

function needsAttention(task: ProjectedTask): boolean {
  return (
    task.unconfirmedSubmission === true ||
    task.phase === "submissionUnknown" ||
    unknownDelivery(task) ||
    (task.phase === "paused" && allDelivered(task.details))
  );
}

function isUnknownSubmission(
  task: Task,
  attachmentId: number,
  lease: Lease,
): boolean {
  return (
    task.phase === "submissionUnknown" &&
    !task.pdfId &&
    task.details.attachmentId === attachmentId &&
    sameOwner(task.owner, lease.binding)
  );
}

const batchSize = 6;
const deliveryConcurrency = 6;

/** All dispatch/cancel/clear claims are synchronous and precede the first await. */
export class OidcTaskQueue {
  private tasks = new Map<string, ProjectedTask>();
  private claims = new Map<
    string,
    | "inserting"
    | "dispatch"
    | "delivery"
    | "settling"
    | "blocked"
    | "resume"
    | "abandon"
  >();
  private unconfirmedInserts = new Set<string>();
  private pending = new Set<string>();
  private running = new Set<Promise<unknown>>();
  private percentages = new Map<string, number>();
  private stages = new Map<string, string>();
  private preparing = false;
  private completed = new Set<string>();
  private projectionGeneration: number | undefined;
  private hiding = new Set<string>();
  private poll: Promise<void> | undefined;
  private projectionFailed = false;
  private pendingDelivery = new Map<string, Lease>();
  private delivering = 0;
  private disposed = false;
  private frozen = false;
  private recovering = true;
  private recoveryWork: { generation: number; work: Promise<void> } | undefined;
  private recoveryFailure: string | undefined;
  get restoring(): boolean {
    return this.recovering;
  }
  get storageRecoveryNeeded(): boolean {
    return this.frozen;
  }
  get recoveryError(): string | undefined {
    return this.recoveryFailure;
  }
  hasRetainedTask(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task) return false;
    if (!task.details.hidden) return true;
    return (
      this.claims.get(id) === "dispatch" ||
      (!this.completed.has(id) &&
        task.phase !== "paused" &&
        !task.phase.startsWith("legacy"))
    );
  }
  private progressRequests: ProgressRequest[] = [];
  private progressWorker: Promise<void> | undefined;
  constructor(
    private store: OidcStateStore,
    private session: QueueSession,
    private operations: QueueOperations,
  ) {}

  private valid(lease: Lease): void {
    if (this.disposed) throw new OidcError("stale_session");
    this.session.assert(lease);
  }
  private current(lease: Lease): boolean {
    try {
      this.valid(lease);
      return true;
    } catch {
      return false;
    }
  }
  private assertAction(lease: Lease): void {
    this.valid(lease);
    if (this.recovering) throw new OidcError("session_restoring");
  }
  private visibleTask(id: string, lease: Lease): ProjectedTask | undefined {
    const task = this.tasks.get(id);
    return task && !task.details.hidden && sameOwner(task.owner, lease.binding)
      ? task
      : undefined;
  }
  private busy(id: string): boolean {
    const claim = this.claims.get(id);
    return claim !== undefined && claim !== "blocked";
  }
  private publish(): void {
    let lease: Lease | undefined;
    if (!this.recovering) {
      try {
        const current = this.session.capture();
        this.valid(current);
        lease = current;
      } catch {
        /* No current owner to display. */
      }
    }
    const owner = lease?.binding;
    try {
      const tasks = owner
        ? Array.from(this.tasks.values()).filter(
            (task) =>
              sameOwner(task.owner, owner) &&
              !task.details.hidden &&
              !task.phase.startsWith("legacy"),
          )
        : [];
      const preparing = new Set(
        tasks
          .filter(
            (task) =>
              task.phase === "preparing" &&
              this.claims.get(task.id) === "dispatch",
          )
          .map((task) => task.id),
      );
      this.operations.project(
        tasks,
        this.percentages,
        this.stages,
        preparing,
        this.completed,
      );
      this.projectionFailed = false;
    } catch {
      // Rendering is not part of a task's storage transaction or delivery outcome.
      if (this.projectionFailed) return;
      this.projectionFailed = true;
      try {
        this.operations.diagnoseProjectionFailure();
      } catch {
        /* Even an unavailable diagnostic cannot change a task's outcome. */
      }
    }
  }
  private async save(
    task: Task,
    lease: Lease,
    insert = false,
  ): Promise<boolean> {
    if (this.hiding.has(task.id) && !needsAttention(task))
      task.details.hidden = true;
    const changed = await this.store.save(
      task,
      () => this.valid(lease),
      insert,
    );
    this.valid(lease);
    if (changed) this.tasks.set(task.id, this.snapshot(task));
    this.publish();
    return changed;
  }
  private snapshot(task: Task): Task {
    return {
      ...task,
      owner: { ...task.owner },
      details: {
        ...task.details,
        results: Object.fromEntries(
          Object.entries(task.details.results).map(([key, value]) => [
            key,
            { ...value },
          ]),
        ),
      },
    };
  }
  private track<T>(work: Promise<T>): Promise<T> {
    this.running.add(work);
    void work.finally(() => this.running.delete(work)).catch(() => undefined);
    return work;
  }
  private progress(pdfId: string, lease: Lease): Promise<Progress> {
    this.valid(lease);
    // Promise.withResolvers is not available on the firefox115 target.
    const response = new Promise<Progress>((resolve, reject) => {
      this.progressRequests.push({ pdfId, lease, resolve, reject });
    });
    this.startProgressWorker();
    return response;
  }
  private startProgressWorker(): void {
    if (this.progressWorker || !this.progressRequests.length) return;
    const worker = Promise.resolve().then(async () => {
      while (this.progressRequests.length) {
        const batch = this.progressRequests.splice(0, batchSize);
        await Promise.all(
          batch.map(async (request) => {
            try {
              this.valid(request.lease);
              const value = await this.operations.progress(
                request.pdfId,
                request.lease,
              );
              this.valid(request.lease);
              request.resolve(value);
            } catch (error) {
              request.reject(error);
            }
          }),
        );
        if (!this.disposed) await this.operations.delay(3000);
      }
    });
    this.progressWorker = worker;
    this.track(
      worker.finally(() => {
        this.progressWorker = undefined;
        this.startProgressWorker();
      }),
    );
  }
  async ready(lease = this.session.capture()): Promise<void> {
    this.valid(lease);
    await this.startRecovery(lease, false);
  }
  private startRecovery(lease: Lease, retry: boolean): Promise<void> {
    if (this.recoveryWork?.generation === lease.generation)
      return this.recoveryWork.work;
    if (!retry) this.projectionGeneration = undefined;
    this.frozen = true;
    this.recovering = true;
    this.recoveryFailure = undefined;
    // Wait for old claims before reading their checkpoints. Do not wait on this work itself.
    const settled = Promise.allSettled(Array.from(this.running));
    const work = this.restore(lease, retry, settled)
      .catch((error) => {
        if (this.current(lease)) this.recoveryFailure = classification(error);
        throw error;
      })
      .finally(() => {
        if (this.recoveryWork?.work === work) this.recoveryWork = undefined;
      });
    this.recoveryWork = { generation: lease.generation, work };
    this.track(work);
    this.publish();
    return work;
  }
  private async restore(
    lease: Lease,
    retry: boolean,
    settled: Promise<unknown>,
  ): Promise<void> {
    await settled;
    this.valid(lease);
    if (retry) await this.store.retryStorage(() => this.valid(lease));
    this.valid(lease);
    const restored = new Map<string, Task>();
    const sameProjection =
      retry && this.projectionGeneration === lease.generation;
    const completed =
      sameProjection && this.completed.size
        ? new Set(this.completed)
        : undefined;
    let after = "";
    while (true) {
      const page = await this.store.page(lease.binding, after);
      this.valid(lease);
      for (const task of page) {
        after = task.id;
        if (task.phase.startsWith("legacy")) {
          if (completed?.has(task.id)) {
            const previous = this.tasks.get(task.id);
            // A matching completion tombstone is the durable record of this same delivery.
            if (
              task.phase !== "legacyCompleted" ||
              !previous?.legacySource ||
              previous.legacySource !== task.legacySource ||
              previous.pdfId !== task.pdfId
            )
              completed.delete(task.id);
          }
          continue;
        }
        let changed = false;
        const previous = sameProjection ? this.tasks.get(task.id) : undefined;
        if (previous?.unconfirmedSubmission) {
          if (
            !sameOwner(previous.owner, task.owner) ||
            previous.details.attachmentId !== task.details.attachmentId
          ) {
            throw new OidcError("state_task_invalid");
          }
          // A durable ID takes precedence. Otherwise checkpoint the ID received
          // by this session before either progress or a new submission can run.
          if (!task.pdfId) {
            if (task.phase !== "submitting" || !previous.pdfId)
              throw new OidcError("state_task_invalid");
            task.pdfId = previous.pdfId;
            task.phase = "paused";
            task.details.hidden = false;
            task.details.error = previous.details.error;
            changed = true;
          }
        } else if (task.phase === "submitting" && !task.pdfId) {
          task.phase = "submissionUnknown";
          task.details.error = "submission_unknown";
          changed = true;
        } else if (
          task.phase === "preparing" &&
          !(retry && this.pending.has(task.id))
        ) {
          task.phase = "paused";
          task.details.error = "manual_new_task_required";
          task.details.hidden = false;
          changed = true;
        }
        for (const result of Object.values(task.details.results)) {
          if (result?.state === "importPending") {
            result.state = "deliveryUnknown";
            task.phase = "paused";
            task.details.error = "delivery_unknown";
            changed = true;
          }
        }
        if (task.details.hidden && needsAttention(task)) {
          task.details.hidden = false;
          changed = true;
        }
        if (changed) {
          await this.store.save(task, () => this.valid(lease));
          this.valid(lease);
        }
        restored.set(task.id, task);
      }
      if (page.length < 100) break;
    }
    this.valid(lease);
    if (sameProjection) {
      for (const task of this.tasks.values()) {
        if (task.unconfirmedSubmission && !restored.has(task.id))
          throw new OidcError("state_task_missing");
      }
    }
    // Keep same-session failed INSERTs actionable only if no durable row supersedes them.
    if (retry) {
      for (const id of this.unconfirmedInserts) {
        const task = this.tasks.get(id);
        if (task && sameOwner(task.owner, lease.binding) && !restored.has(id))
          restored.set(id, task);
        else this.unconfirmedInserts.delete(id);
      }
      if (completed)
        for (const id of completed) {
          const task = this.tasks.get(id);
          if (task && sameOwner(task.owner, lease.binding) && !restored.has(id))
            restored.set(id, task);
          else completed.delete(id);
        }
      for (const id of this.pending) {
        const task = restored.get(id);
        if (
          task?.phase !== "preparing" ||
          task.details.hidden ||
          completed?.has(id)
        )
          this.pending.delete(id);
      }
    } else {
      this.unconfirmedInserts.clear();
      this.pending.clear();
    }
    this.tasks = restored;
    this.claims.clear();
    this.percentages.clear();
    this.hiding.clear();
    if (completed) {
      this.completed = completed;
      for (const id of completed) this.percentages.set(id, 100);
    } else this.completed.clear();
    this.projectionGeneration = lease.generation;
    this.pendingDelivery.clear();
    this.stages.clear();
    this.preparing = false;
    this.frozen = false;
    this.recovering = false;
    this.publish();
    this.pump();
    this.startPolling();
  }
  hasActiveAttachment(
    attachmentId: number,
    lease = this.session.capture(),
  ): boolean {
    this.assertAction(lease);
    for (const task of this.tasks.values()) {
      // A rejected create is durably paused before refresh, but still owns its dispatch slot.
      const pausedDispatch =
        task.phase === "paused" && this.claims.get(task.id) === "dispatch";
      if (
        task.details.attachmentId === attachmentId &&
        (activeTask(task) || pausedDispatch) &&
        !this.completed.has(task.id) &&
        sameOwner(task.owner, lease.binding)
      )
        return true;
    }
    return false;
  }
  repeatSubmissionApproval(
    attachmentId: number,
    lease: Lease,
  ): RepeatSubmissionApproval | undefined {
    this.assertAction(lease);
    let taskIds: Set<string> | undefined;
    for (const task of this.tasks.values()) {
      if (isUnknownSubmission(task, attachmentId, lease))
        (taskIds ??= new Set()).add(task.id);
    }
    if (taskIds)
      return {
        lease: { ...lease, binding: { ...lease.binding } },
        attachmentId,
        taskIds,
      };
  }
  assertRepeatSubmission(
    attachmentId: number,
    lease: Lease,
    approval?: RepeatSubmissionApproval,
  ): void {
    this.assertAction(lease);
    if (
      approval &&
      (approval.attachmentId !== attachmentId ||
        approval.lease.generation !== lease.generation ||
        approval.lease.signal !== lease.signal ||
        !sameBinding(approval.lease.binding, lease.binding))
    ) {
      throw new OidcError("submission_unknown");
    }
    let count = 0;
    for (const task of this.tasks.values()) {
      if (!isUnknownSubmission(task, attachmentId, lease)) continue;
      if (!approval?.taskIds.has(task.id))
        throw new OidcError("submission_unknown");
      count++;
    }
    if (approval && approval.taskIds.size !== count)
      throw new OidcError("submission_unknown");
  }
  enqueue(
    details: Details,
    beforeInsert?: (id: string) => void,
    lease = this.session.capture(),
    retryId?: string,
    approval?: RepeatSubmissionApproval,
  ): Promise<void> {
    return this.track(
      this.insert(details, lease, beforeInsert, retryId, approval),
    );
  }
  private async insert(
    details: Details,
    lease: Lease,
    beforeInsert?: (id: string) => void,
    retryId?: string,
    approval?: RepeatSubmissionApproval,
  ): Promise<void> {
    this.assertAction(lease);
    if (this.frozen) throw new OidcError("state_retry_required");
    if (
      retryId &&
      this.newSubmissionAttachment(retryId, lease) !== details.attachmentId
    ) {
      throw new OidcError("task_unavailable");
    }
    if (this.hasActiveAttachment(details.attachmentId, lease)) return;
    this.assertRepeatSubmission(details.attachmentId, lease, approval);
    const task: Task = {
      id: this.operations.id(),
      owner: {
        environment: lease.binding.environment,
        issuer: lease.binding.issuer,
        sub: lease.binding.sub,
      },
      phase: "preparing",
      pdfId: null,
      legacySource: null,
      details,
    };
    // Reserve dedup and dispatch before persistence; failures never release it to execute.
    this.tasks.set(task.id, task);
    this.claims.set(task.id, "inserting");
    beforeInsert?.(task.id);
    // An explicitly retried draft was confirmed absent by the recovery scan.
    if (retryId && this.unconfirmedInserts.delete(retryId)) {
      this.tasks.delete(retryId);
      this.hiding.delete(retryId);
    }
    try {
      await this.save(task, lease, true);
      this.valid(lease);
    } catch (error) {
      if (this.current(lease)) {
        this.frozen = true;
        this.claims.delete(task.id);
        this.unconfirmedInserts.add(task.id);
        task.phase = "paused";
        task.details.error = classification(error);
        task.details.hidden = false;
        this.tasks.set(task.id, this.snapshot(task));
        this.publish();
        this.operations.report(classification(error));
      }
      throw error;
    }
    if (this.claims.get(task.id) !== "inserting") return;
    this.claims.delete(task.id);
    this.pending.add(task.id);
    this.pump();
  }
  private pump(): void {
    if (this.recovering) return;
    if (this.frozen || this.disposed) return;
    let lease: Lease;
    try {
      lease = this.session.capture();
    } catch {
      return;
    }
    // Serial preparation, independent from bounded progress batches.
    if (this.preparing) return;
    for (const id of this.pending) {
      const task = this.tasks.get(id);
      if (!task || this.claims.has(id) || !sameOwner(task.owner, lease.binding))
        continue;
      this.claims.set(id, "dispatch");
      this.pending.delete(id);
      this.preparing = true;
      this.publish();
      const work = this.submit(task, lease).finally(() => {
        this.claims.delete(id);
        this.preparing = false;
        if (this.current(lease)) {
          this.pump();
          this.startPolling();
        }
      });
      this.track(work);
      break;
    }
  }
  private async submit(original: Task, lease: Lease): Promise<void> {
    const task: ProjectedTask = this.snapshot(original);
    let sent = false;
    try {
      this.valid(lease);
      const body = await this.operations.prepare(task, lease);
      await this.operations.beforeCreate?.(lease);
      this.valid(lease);
      task.phase = "submitting";
      await this.save(task, lease); // The charging boundary: never send before commit.
      this.valid(lease);
      sent = true;
      let pdfId: string;
      try {
        pdfId = await this.operations.create(body, lease);
      } catch (error) {
        if (!(error instanceof CreateTokenRejected)) throw error;
        if (
          !(await this.fail(
            task,
            lease,
            "guard_invalid_token",
            undefined,
            false,
          ))
        )
          return;
        try {
          await error.refresh();
        } catch (failure) {
          await this.fail(task, lease, classification(failure));
          return;
        }
        sent = false;
        this.valid(lease);
        task.phase = "submitting";
        task.details.error = null;
        await this.save(task, lease);
        this.valid(lease);
        sent = true;
        pdfId = await this.operations.create(body, lease);
      }
      this.valid(lease);
      if (!pdfId) throw new OidcError("create_response_invalid");
      task.pdfId = pdfId;
      task.phase = "submitted";
      await this.save(task, lease);
    } catch (error) {
      if (task.pdfId) {
        if (!this.current(lease)) return;
        // Create returned a real ID. Keep it for this session without making
        // it dispatchable or presenting the task as an unknown submission.
        this.frozen = true;
        this.hiding.delete(task.id);
        task.phase = "paused";
        task.details.hidden = false;
        task.details.error = classification(error);
        task.unconfirmedSubmission = true;
        this.tasks.set(task.id, task);
        this.publish();
        this.operations.report(task.details.error);
        return;
      }
      // An unconfirmed create never becomes eligible for automatic dispatch again.
      const guardRejected = [
        "guard_invalid_token",
        "guard_forbidden",
        "guard_auth_disabled",
        "guard_unavailable",
      ].includes(classification(error));
      if (sent && !guardRejected) {
        task.pdfId = null;
        task.phase = "submissionUnknown";
      } else task.phase = "paused";
      await this.fail(
        task,
        lease,
        sent && !guardRejected ? "submission_unknown" : classification(error),
      );
    }
  }
  private async fail(
    task: Task,
    lease: Lease,
    error: string,
    beforeImportKind?: ResultKind,
    report = true,
  ): Promise<boolean> {
    if (!this.current(lease)) return false;
    const result =
      beforeImportKind === undefined
        ? undefined
        : task.details.results[beforeImportKind];
    const unstarted = result?.state === "importPending" ? result : undefined;
    try {
      this.hiding.delete(task.id);
      this.valid(lease);
      task.details.hidden = false;
      task.details.error = error;
      if (task.phase !== "submissionUnknown") task.phase = "paused";
      for (const result of Object.values(task.details.results)) {
        if (result?.state === "importPending")
          result.state =
            result === unstarted ? "notStarted" : "deliveryUnknown";
      }
      await this.save(task, lease);
    } catch (failure) {
      if (!this.current(lease)) return false;
      // Persisted submitting/importPending remains the crash oracle when this write fails.
      if (unstarted) unstarted.state = "deliveryUnknown";
      this.frozen = true;
      this.tasks.set(task.id, this.snapshot(task));
      this.publish();
      const code = classification(failure);
      if (code !== error && this.current(lease)) this.operations.report(code);
      if (report && this.current(lease)) this.operations.report(error);
      return false;
    }
    if (report && this.current(lease)) this.operations.report(error);
    return true;
  }
  async cancel(id: string, lease = this.session.capture()): Promise<boolean> {
    this.assertAction(lease);
    const task = this.visibleTask(id, lease);
    const claim = this.claims.get(id);
    if (!task || task.phase !== "preparing" || (claim && claim !== "inserting"))
      return false;
    this.claims.set(id, "blocked");
    this.pending.delete(id);
    const paused = this.snapshot(task);
    paused.phase = "paused";
    return this.track(
      this.save(paused, lease).then(
        () => {
          this.valid(lease);
          return true;
        },
        (error) => {
          if (!this.current(lease)) throw error;
          this.frozen = true;
          this.operations.report(classification(error));
          return false;
        },
      ),
    );
  }
  clear(
    lease = this.session.capture(),
    confirm = () => true,
    visibleIds?: ReadonlySet<string>,
  ): Promise<void> {
    return this.track(this.clearTasks(lease, confirm, visibleIds));
  }
  private async clearTasks(
    lease: Lease,
    confirm: () => boolean,
    visibleIds?: ReadonlySet<string>,
  ): Promise<void> {
    this.assertAction(lease);
    const selected: string[] = [];
    for (const id of visibleIds ?? this.tasks.keys()) {
      const task = this.visibleTask(id, lease);
      if (
        task &&
        this.claims.get(id) !== "abandon" &&
        !this.unconfirmedInserts.has(id) &&
        (this.completed.has(id) || !needsAttention(task))
      )
        selected.push(id);
    }
    if (!confirm()) return;
    this.assertAction(lease);
    const ids: string[] = [];
    const pause = new Set<string>();
    const durable: string[] = [];
    for (const id of selected) {
      const task = this.visibleTask(id, lease);
      if (
        !task ||
        this.claims.get(id) === "abandon" ||
        this.unconfirmedInserts.has(id) ||
        (!this.completed.has(id) && needsAttention(task))
      )
        continue;
      if (task.phase === "preparing" && this.claims.get(id) !== "dispatch") {
        this.claims.set(id, "blocked");
        this.pending.delete(id);
        pause.add(id);
      }
      this.hiding.add(id);
      ids.push(id);
      if (!this.completed.has(id)) durable.push(id);
    }
    if (!ids.length) return;
    try {
      if (durable.length)
        await this.store.hide(durable, Array.from(pause), () =>
          this.valid(lease),
        );
      this.valid(lease);
      for (const id of ids) {
        const task = this.tasks.get(id);
        if (!task) continue;
        if (this.completed.has(id)) {
          this.tasks.delete(id);
          this.completed.delete(id);
          this.percentages.delete(id);
          this.stages.delete(id);
          this.hiding.delete(id);
          this.claims.delete(id);
          continue;
        }
        if (needsAttention(task)) continue;
        task.details.hidden = true;
        if (pause.has(id) && task.phase === "preparing") task.phase = "paused";
      }
      this.publish();
    } catch (error) {
      if (this.current(lease)) {
        this.frozen = true;
        this.operations.report(classification(error));
      }
      throw error;
    }
  }
  async abandon(
    id: string,
    confirm: () => boolean,
    lease = this.session.capture(),
  ): Promise<"list-recovery-failed" | void> {
    const unconfirmedInsert = await this.track(
      this.abandonTask(id, confirm, lease),
    );
    if (unconfirmedInsert) {
      try {
        await this.recoverStorage(lease);
      } catch {
        this.valid(lease);
        return "list-recovery-failed";
      }
    }
  }
  private async abandonTask(
    id: string,
    confirm: () => boolean,
    lease: Lease,
  ): Promise<boolean> {
    this.assertAction(lease);
    const before = this.visibleTask(id, lease);
    if (!before || this.completed.has(id))
      throw new OidcError("task_unavailable");
    if (this.busy(id)) throw new OidcError("task_in_progress");
    if (!confirm()) return false;
    // Native confirmation may run a nested event loop. Recheck before claiming.
    this.assertAction(lease);
    const task = this.visibleTask(id, lease);
    if (!task || this.completed.has(id))
      throw new OidcError("task_unavailable");
    if (this.busy(id)) throw new OidcError("task_in_progress");
    this.claims.set(id, "abandon");
    this.pending.delete(id);
    const unconfirmedInsert = this.unconfirmedInserts.has(id);
    let committed = false;
    try {
      await this.store.retryStorage(() => this.valid(lease));
      this.valid(lease);
      await this.store.finish(
        task,
        true,
        () => this.valid(lease),
        unconfirmedInsert,
      );
      this.valid(lease);
      committed = true;
      this.tasks.delete(id);
      this.percentages.delete(id);
      this.stages.delete(id);
      this.hiding.delete(id);
      this.unconfirmedInserts.delete(id);
      this.publish();
    } catch (error) {
      if (this.current(lease)) {
        this.frozen = true;
        this.operations.report(classification(error));
      }
      throw error;
    } finally {
      if (this.claims.get(id) === "abandon") {
        if (committed) this.claims.delete(id);
        else this.claims.set(id, "blocked");
      }
    }
    return unconfirmedInsert;
  }
  newSubmissionAttachment(id: string, lease: Lease): number {
    this.assertAction(lease);
    const task = this.visibleTask(id, lease);
    if (
      !task ||
      task.pdfId ||
      (task.phase !== "paused" && task.phase !== "submissionUnknown")
    ) {
      throw new OidcError("task_unavailable");
    }
    if (this.busy(id)) throw new OidcError("task_in_progress");
    return task.details.attachmentId;
  }
  requiresRetryWarning(id: string, lease: Lease): boolean {
    this.assertAction(lease);
    const task = this.visibleTask(id, lease);
    if (!task) return true;
    return !(
      task.phase === "paused" &&
      !task.pdfId &&
      !task.details.error &&
      !this.unconfirmedInserts.has(id)
    );
  }
  async resume(
    id: string,
    confirmUnknown: () => boolean,
    lease = this.session.capture(),
  ): Promise<void> {
    this.assertAction(lease);
    if (this.visibleTask(id, lease)?.unconfirmedSubmission) {
      await this.recoverStorage(lease);
      this.assertAction(lease);
      // A confirmed submit is now owned by polling even when a prior clear hid it.
      const restored = this.tasks.get(id);
      if (
        restored?.phase === "submitted" ||
        restored?.phase === "awaitingDelivery"
      )
        return;
    }
    return this.track(this.resumeTask(id, confirmUnknown, lease));
  }
  private async resumeTask(
    id: string,
    confirmUnknown: () => boolean,
    lease: Lease,
  ): Promise<void> {
    this.assertAction(lease);
    let original = this.visibleTask(id, lease);
    if (this.completed.has(id)) throw new OidcError("task_already_delivered");
    if (!original?.pdfId || this.busy(id))
      throw new OidcError("manual_new_task_required");
    if (unknownDelivery(original)) {
      if (!confirmUnknown()) return;
      // Confirmation can reenter the queue; never claim or save the pre-dialog snapshot.
      this.assertAction(lease);
      original = this.visibleTask(id, lease);
      if (this.completed.has(id)) throw new OidcError("task_already_delivered");
      if (!original?.pdfId) throw new OidcError("manual_new_task_required");
      if (this.busy(id)) throw new OidcError("task_in_progress");
    }
    this.hiding.delete(id);
    this.claims.set(id, "resume");
    const task = this.snapshot(original);
    try {
      await this.store.retryStorage(() => this.valid(lease));
      this.valid(lease);
      if (allDelivered(task.details)) {
        await this.finishDelivery(task, lease);
      } else {
        this.checkProgress(await this.progress(task.pdfId!, lease));
        this.valid(lease);
        for (const result of Object.values(task.details.results))
          if (
            result?.state === "deliveryUnknown" ||
            result?.state === "importPending"
          )
            result.state = "notStarted";
        task.phase = "submitted";
        task.details.error = null;
        task.details.hidden = false;
        await this.save(task, lease);
      }
      this.valid(lease);
      // A known-ID retry cannot settle a different task's unconfirmed write.
      if (!this.recovering && !this.unconfirmedInserts.size) {
        for (const other of this.tasks.values())
          if (other.unconfirmedSubmission) return;
        this.frozen = false;
      }
    } catch (error) {
      if (!this.current(lease)) throw error;
      await this.fail(task, lease, classification(error));
    } finally {
      if (this.claims.get(id) === "resume") this.claims.delete(id);
      if (this.current(lease)) {
        this.pump();
        this.startDeliveries();
        this.startPolling();
      }
    }
  }
  adopt(
    details: Details,
    pdfId: string,
    legacySource: string,
    lease = this.session.capture(),
  ): Promise<boolean> {
    return this.track(this.adoptTask(details, pdfId, legacySource, lease));
  }
  private async adoptTask(
    details: Details,
    pdfId: string,
    legacySource: string,
    lease: Lease,
  ): Promise<boolean> {
    this.assertAction(lease);
    this.checkProgress(await this.progress(pdfId, lease));
    this.assertAction(lease);
    const task: Task = {
      id: this.operations.id(),
      owner: {
        environment: lease.binding.environment,
        issuer: lease.binding.issuer,
        sub: lease.binding.sub,
      },
      phase: "submitted",
      pdfId,
      legacySource,
      details,
    };
    let adopted: boolean;
    try {
      adopted = await this.save(task, lease, true);
    } catch (error) {
      if (!this.current(lease)) throw error;
      // Read back the owner's durable list before retrying an unacknowledged adoption.
      // Do not retain an in-memory draft that could replay the progress request.
      this.frozen = true;
      this.recovering = true;
      this.recoveryFailure = classification(error);
      this.publish();
      throw new OidcError("state_retry_required");
    }
    this.valid(lease);
    if (adopted) this.startPolling();
    return adopted;
  }
  private checkProgress(progress: Progress): void {
    if (progress.status && progress.status !== "ok")
      throw new OidcError("translation_failed");
  }
  private pollable(task: Task, lease: Lease): boolean {
    return (
      !!task.pdfId &&
      !this.completed.has(task.id) &&
      !this.claims.has(task.id) &&
      sameOwner(task.owner, lease.binding) &&
      (task.phase === "submitted" || task.phase === "awaitingDelivery")
    );
  }
  private startPolling(): void {
    if (this.recovering || this.poll || this.disposed || this.frozen) return;
    let lease: Lease;
    try {
      lease = this.session.capture();
      this.valid(lease);
    } catch {
      return;
    }
    for (const task of this.tasks.values()) {
      if (!this.pollable(task, lease)) continue;
      const work = this.pollLoop(lease);
      this.poll = work;
      this.track(
        work.finally(() => {
          this.poll = undefined;
          this.startPolling();
        }),
      );
      break;
    }
  }
  private async pollLoop(lease: Lease): Promise<void> {
    while (!this.recovering && !this.frozen && this.current(lease)) {
      const ids: string[] = [];
      for (const task of this.tasks.values())
        if (this.pollable(task, lease)) ids.push(task.id);
      if (!ids.length) return;
      for (let i = 0; i < ids.length; i += batchSize) {
        if (this.recovering || this.frozen || !this.current(lease)) return;
        const batch: Promise<void>[] = [];
        for (
          let j = i, end = Math.min(i + batchSize, ids.length);
          j < end;
          j++
        ) {
          const task = this.tasks.get(ids[j]);
          if (!task || !this.pollable(task, lease)) continue;
          this.claims.set(task.id, "dispatch");
          batch.push(
            this.check(task, lease).finally(() => {
              if (this.claims.get(task.id) === "dispatch")
                this.claims.delete(task.id);
            }),
          );
        }
        // Wait only for queries/dispatch decisions. Downloads never occupy a progress slot.
        await Promise.all(batch);
      }
    }
  }
  private async check(original: Task, lease: Lease): Promise<void> {
    try {
      if (!allDelivered(original.details)) {
        const progress = await this.progress(original.pdfId!, lease);
        this.valid(lease);
        this.percentages.set(original.id, progress.overall_progress);
        this.stages.set(original.id, progress.currentStageName);
        this.publish();
        this.checkProgress(progress);
        if (progress.status !== "ok" || progress.overall_progress !== 100)
          return;
      }
      this.valid(lease);
      this.claims.set(original.id, "delivery");
      this.pendingDelivery.set(original.id, lease);
      this.startDeliveries();
    } catch (error) {
      if (this.recovering || !this.current(lease)) return;
      // Failure persistence may be queued behind a delivery transaction; keep
      // the task claimed without making other progress queries wait for SQLite.
      const id = original.id;
      this.claims.set(id, "settling");
      const work = this.fail(
        this.snapshot(original),
        lease,
        classification(error),
      ).finally(() => {
        this.claims.delete(id);
      });
      this.track(work);
    }
  }
  private startDeliveries(): void {
    if (
      this.recovering ||
      this.frozen ||
      this.disposed ||
      this.delivering >= deliveryConcurrency
    )
      return;
    for (const [id, lease] of this.pendingDelivery) {
      this.pendingDelivery.delete(id);
      const task = this.tasks.get(id);
      if (!task || !this.current(lease)) {
        this.claims.delete(id);
        continue;
      }
      this.delivering++;
      const work = this.deliver(this.snapshot(task), lease).finally(() => {
        this.delivering--;
        if (this.claims.get(id) === "delivery") this.claims.delete(id);
        if (this.current(lease)) this.startDeliveries();
      });
      this.track(work);
      if (this.delivering >= deliveryConcurrency) break;
    }
  }
  private async deliver(task: Task, lease: Lease): Promise<void> {
    let beforeImportKind: ResultKind | undefined;
    try {
      this.valid(lease);
      if (!allDelivered(task.details)) {
        task.phase = "awaitingDelivery";
        await this.save(task, lease);
      }
      for (const kind of Object.keys(task.details.results) as ResultKind[]) {
        this.valid(lease);
        const result = task.details.results[kind];
        if (result?.state === "imported") continue;
        if (result?.state !== "notStarted")
          throw new OidcError("delivery_unknown");
        let path: string | undefined;
        try {
          path = await this.operations.download(task, kind, lease);
          this.valid(lease);
          task.details.results[kind] = { state: "importPending" };
          await this.save(task, lease);
          this.valid(lease);
          const receipt = await this.operations.import(task, path, lease);
          this.valid(lease);
          if (typeof receipt !== "number") {
            if (
              !receipt ||
              typeof receipt !== "object" ||
              !("beforeImportError" in receipt)
            )
              throw new OidcError("delivery_unknown");
            beforeImportKind = kind;
            throw receipt.beforeImportError;
          }
          task.details.results[kind] = {
            state: "imported",
            attachmentId: receipt,
          };
          try {
            await this.save(task, lease);
            this.valid(lease);
          } catch (error) {
            task.details.results[kind] = { state: "deliveryUnknown" };
            throw error;
          }
          try {
            await this.operations.postprocess(receipt, lease);
          } catch (error) {
            if (this.current(lease))
              this.operations.report(classification(error));
          }
        } finally {
          if (path)
            try {
              await this.operations.cleanup(path);
            } catch {
              if (this.current(lease))
                this.operations.report("temporary_cleanup_failed");
            }
        }
      }
      await this.finishDelivery(task, lease);
    } catch (error) {
      await this.fail(task, lease, classification(error), beforeImportKind);
    }
  }
  private async finishDelivery(task: Task, lease: Lease): Promise<void> {
    this.valid(lease);
    await this.store.finish(task, false, () => this.valid(lease));
    this.valid(lease);
    // Keep only this session's completed projection for manual viewing, never persist history.
    this.completed.add(task.id);
    task.details.error = null;
    if (this.hiding.has(task.id)) task.details.hidden = true;
    this.tasks.set(task.id, task);
    this.percentages.set(task.id, 100);
    this.claims.set(task.id, "blocked");
    this.publish();
  }
  async recoverStorage(lease = this.session.capture()): Promise<void> {
    this.valid(lease);
    if (this.frozen) await this.startRecovery(lease, true);
  }
  changed(): void {
    try {
      this.valid(this.session.capture());
    } catch {
      this.recovering = true;
      this.recoveryFailure = undefined;
      this.projectionGeneration = undefined;
      for (const [id, task] of this.tasks) {
        if (task.unconfirmedSubmission) this.tasks.delete(id);
      }
      for (const id of this.completed) {
        this.tasks.delete(id);
        this.percentages.delete(id);
      }
      this.completed.clear();
      this.pending.clear();
      for (const id of this.unconfirmedInserts) this.tasks.delete(id);
      this.unconfirmedInserts.clear();
      for (const id of this.pendingDelivery.keys()) this.claims.delete(id);
      this.pendingDelivery.clear();
    }
    this.publish();
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    this.pending.clear();
    this.pendingDelivery.clear();
    await Promise.allSettled(Array.from(this.running));
  }
}
