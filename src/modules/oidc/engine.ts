import { TranslationTaskData } from "../../types";
import { getPref } from "../../utils/prefs";
import { showDialog } from "../../utils/dialog";
import { getString } from "../../utils/locale";
import { warnSlowDownload } from "./network-warning";
import { OidcHostAdapter } from "./host-adapter";
import { OidcSessionOwner, OidcProtocol } from "./session-owner";
import { OidcStateStore } from "./state-store";
import { ZoteroApiClient } from "./api-client";
import { OidcTaskQueue, type RepeatSubmissionApproval } from "./task-queue";
import {
  Details,
  Lease,
  OidcError,
  ResultKind,
  Task,
  classification,
  detailsFrom,
} from "./types";
import { ReleaseConfiguration, releaseConfiguration } from "./release-config";
import { renderAccountPane, type AccountAction } from "./account-pane";

export function oidcErrorMessage(code: string): string {
  const named: Record<string, string> = {
    login_required: "oidc-login-required",
    submission_unknown: "oidc-submission-unknown",
    delivery_unknown: "oidc-delivery-unknown",
    file_transport_configuration: "oidc-file-configuration",
    logout_not_persisted: "oidc-logout-not-persisted",
    temporary_cleanup_failed: "oidc-temporary-cleanup-failed",
    credential_write_failed: "oidc-storage-error",
    logout_residual_credential: "oidc-logout-residual",
    logout_revocation_unconfirmed: "oidc-logout-revocation",
    guard_invalid_token: "oidc-guard-invalid-token",
    guard_forbidden: "oidc-forbidden",
    guard_unavailable: "oidc-unavailable",
    guard_auth_disabled: "oidc-unavailable",
    business_rejected: "oidc-business-rejected",
    translation_failed: "oidc-translation-failed",
    business_response_unknown: "oidc-business-response-unknown",
    business_response_invalid: "oidc-business-response-invalid",
    file_transfer_failed: "oidc-file-transfer-failed",
    file_empty: "oidc-file-empty",
    attachment_missing: "oidc-attachment-missing",
    task_in_progress: "oidc-task-in-progress",
    task_unavailable: "oidc-task-unavailable",
    task_already_delivered: "oidc-task-already-delivered",
    manual_new_task_required: "oidc-manual-new-task-required",
  };
  return getString(
    named[code] ||
      (code.startsWith("state_") ? "oidc-storage-error" : "oidc-error"),
    { args: { code } },
  );
}
export function notifyOidcError(error: unknown): void {
  const code = classification(error);
  if (!addon.data.alive || code === "stale_session") return;
  showDialog({ title: "Immersive Translate", message: oidcErrorMessage(code) });
}

function accountErrorMessage(code: string): string {
  if (
    code.startsWith("state_") ||
    code === "credential_write_failed" ||
    code === "logout_not_persisted" ||
    code === "logout_residual_credential" ||
    code === "logout_revocation_unconfirmed"
  ) {
    return oidcErrorMessage(code);
  }
  return getString("oidc-account-error");
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new OidcError("business_response_invalid");
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value)
    throw new OidcError("business_response_invalid");
  return value;
}
function results(mode: string): Details["results"] {
  if (mode === "all")
    return {
      dual: { state: "notStarted" },
      translation: { state: "notStarted" },
    };
  if (mode === "dual" || mode === "translation")
    return { [mode]: { state: "notStarted" } };
  throw new OidcError("task_metadata_invalid");
}

function cachedParentTitle(parentId: number | null): string | undefined {
  if (!parentId) return undefined;
  // Zotero's synchronous getter throws when the parent is not loaded. A title is display-only.
  try {
    return (
      String(Zotero.Items.get(parentId)?.getField("title") || "") || undefined
    );
  } catch {
    return undefined;
  }
}

type LegacySelection = { source: string; read: () => unknown };
type LegacyOutcome = { source: string } & (
  | { status: "adopted" | "already_adopted" }
  | { status: "failed" | "not_attempted"; code: string }
);

export class OidcEngine {
  readonly session: OidcSessionOwner;
  readonly api: ZoteroApiClient;
  readonly queue: OidcTaskQueue;
  private models = new Map<string, string>();
  private disposal: Promise<void> | undefined;
  private startingSession = true;
  private accountOperation: Exclude<AccountAction, "login"> | undefined;
  private accountCommandError: string | undefined;
  constructor(
    readonly host: OidcHostAdapter,
    readonly store: OidcStateStore,
    config: ReleaseConfiguration,
    protocol: OidcProtocol,
  ) {
    this.session = new OidcSessionOwner(
      {
        environment: config.environment,
        issuer: config.issuer,
        clientId: config.clientId,
      },
      store,
      host.credentials,
      protocol,
    );
    this.api = new ZoteroApiClient(config.apiBase, this.session);
    this.queue = new OidcTaskQueue(store, this.session, {
      id: () => crypto.randomUUID(),
      delay: (ms) => Zotero.Promise.delay(ms),
      prepare: (task, lease) => this.prepare(task, lease),
      beforeCreate: (lease) => this.session.prepareAccess(lease, false),
      create: async (body, lease) =>
        text(
          await this.api.request(
            "/backend-babel-pdf",
            "POST",
            body,
            undefined,
            lease,
          ),
        ),
      progress: async (pdfId, lease) => {
        const value = object(
          await this.api.request(
            `/pdf/${encodeURIComponent(pdfId)}/process`,
            "GET",
            undefined,
            undefined,
            lease,
          ),
        );
        const { status, overall_progress, currentStageName } = value;
        if (
          (status != null && typeof status !== "string") ||
          typeof overall_progress !== "number" ||
          !Number.isFinite(overall_progress) ||
          (currentStageName != null && typeof currentStageName !== "string")
        )
          throw new OidcError("business_response_invalid");
        return {
          status: status ?? "",
          overall_progress,
          currentStageName: currentStageName || "queued",
        };
      },
      download: (task, kind, lease) => this.download(task, kind, lease),
      import: async (task, path, lease) => {
        let invoked = false;
        try {
          this.session.assert(lease);
          const source = Zotero.Items.get(task.details.attachmentId);
          if (!source || source.libraryID !== task.details.libraryId)
            throw new OidcError("attachment_missing");
          const collections = task.details.parentItemId
            ? undefined
            : source.getCollections();
          const title = PathUtils.filename(path);
          const attachment = await host.withTemporaryFile(path, () => {
            this.session.assert(lease);
            invoked = true;
            return Zotero.Attachments.importFromFile({
              file: path,
              parentItemID: task.details.parentItemId || undefined,
              collections,
              libraryID: task.details.libraryId,
              title,
              contentType: "application/pdf",
            });
          });
          // Cannot cancel importFromFile: queue waits for this promise and isolates late IDs.
          this.session.assert(lease);
          return attachment.id;
        } catch (error) {
          if (invoked) throw error;
          return { beforeImportError: error };
        }
      },
      postprocess: async (id, lease) => {
        this.session.assert(lease);
        const attachment = Zotero.Items.get(id);
        try {
          attachment.addTag("BabelDOC_translated");
          await attachment.saveTx();
        } catch {
          this.session.assert(lease);
          showDialog({
            title: "Immersive Translate",
            message: getString("oidc-tag-failed"),
          });
        }
        this.session.assert(lease);
        if (getPref("autoOpenPDF")) {
          try {
            await Zotero.Reader.open(id);
          } catch {
            this.session.assert(lease);
            showDialog({
              title: "Immersive Translate",
              message: getString("oidc-open-failed"),
            });
          }
        }
      },
      cleanup: (path) => host.removeTemporary(path),
      project: (tasks, progress, stages, preparing, completed) => {
        if (!this.queue.restoring) {
          for (const id of this.models.keys()) {
            if (!this.queue.hasRetainedTask(id)) this.models.delete(id);
          }
        }
        addon.data.task.translationTaskList = tasks.map((task) => {
          const imported = Object.values(task.details.results).filter(
            (result) => result?.state === "imported",
          );
          const kinds = Object.keys(task.details.results);
          const delivered = imported.length === kinds.length;
          const complete = completed.has(task.id);
          return {
            localTaskId: task.id,
            attachmentId: task.details.attachmentId,
            parentItemId: task.details.parentItemId || undefined,
            parentItemTitle: cachedParentTitle(task.details.parentItemId),
            attachmentFilename: task.details.attachmentFilename,
            attachmentPath: "",
            targetLanguage: task.details
              .targetLanguage as TranslationTaskData["targetLanguage"],
            translateMode: kinds.length === 2 ? "all" : kinds[0],
            translateModel: this.models.get(task.id) || "",
            pdfId: task.pdfId || undefined,
            error: task.details.error || undefined,
            status: complete
              ? "success"
              : task.phase === "preparing"
                ? preparing.has(task.id)
                  ? "uploading"
                  : "queued"
                : ["submitted", "awaitingDelivery", "submitting"].includes(
                      task.phase,
                    )
                  ? "translating"
                  : task.phase === "paused" &&
                      !task.pdfId &&
                      !task.details.error
                    ? "canceled"
                    : "failed",
            stage: complete
              ? "completed"
              : delivered
                ? "deliveredPendingFinish"
                : task.details.error
                  ? task.phase
                  : stages.get(task.id) || task.phase,
            progress: delivered ? 100 : progress.get(task.id) || 0,
            resultAttachmentId:
              imported[0]?.state === "imported"
                ? imported[0].attachmentId
                : undefined,
          };
        });
      },
      diagnoseProjectionFailure: () =>
        Zotero.logError(new Error("OIDC task projection failed")),
      report: (code) => notifyOidcError(new OidcError(code)),
    });
    this.session.onChanged = () => {
      if (this.session.status !== "Ready") this.models.clear();
      this.queue.changed();
      this.updatePreferences();
    };
    this.session.onProfileChanged = () => this.updatePreferences();
    this.session.onReady = async () => {
      const lease = this.session.capture();
      const recovery = this.queue.ready(lease);
      this.updatePreferences();
      try {
        await recovery;
      } catch (error) {
        // Task storage can be retried without throwing away a validated sign-in.
        this.session.assert(lease);
        if (!this.queue.recoveryError) throw error;
      } finally {
        this.updatePreferences();
      }
    };
  }
  async restoreSession(onStartupReady?: (lease: Lease) => void): Promise<void> {
    this.updatePreferences();
    try {
      await this.session.startup();
      // Bind buffered attachment notifications to startup recovery, never to a later manual login.
      if (
        !this.disposal &&
        this.session.status === "Ready" &&
        !this.queue.restoring
      ) {
        onStartupReady?.(this.session.capture());
      }
    } finally {
      this.startingSession = false;
      if (!this.disposal) this.updatePreferences();
    }
  }
  get accountAction(): AccountAction | undefined {
    if (this.accountOperation) return undefined;
    if (this.startingSession && this.session.status !== "Ready")
      return undefined;
    switch (this.session.status) {
      case "SigningIn":
        return "cancel";
      case "Ready":
        return "logout";
      case "NeedsLogin":
        return this.session.error === "logout_not_persisted" ||
          this.session.error === "logout_residual_credential"
          ? "retry-logout"
          : "login";
      default:
        return undefined;
    }
  }
  async performAccountAction(action: AccountAction): Promise<void> {
    if (action !== this.accountAction) return;
    this.accountCommandError = undefined;
    if (action === "login") {
      // The session publishes its error for the active generation; stale results after cancellation must not surface.
      await this.session.login().catch(() => undefined);
      return;
    }
    this.accountOperation = action;
    try {
      if (action === "cancel") await this.session.cancelLogin();
      else await this.session.logout();
    } catch (error) {
      const code = classification(error);
      if (code !== "stale_session") this.accountCommandError = code;
    } finally {
      this.accountOperation = undefined;
      this.updatePreferences();
    }
  }
  updatePreferences(window?: Window): void {
    const windows = addon.data.prefsWindows;
    if (window) {
      if (window.closed || !windows.has(window)) return;
    } else {
      let hasOpenWindow = false;
      for (const candidate of windows.keys()) {
        if (!candidate.closed) {
          hasOpenWindow = true;
          break;
        }
      }
      if (!hasOpenWindow) return;
    }
    const signedIn =
      this.session.status === "Ready" &&
      this.accountOperation !== "logout" &&
      this.accountOperation !== "retry-logout";
    const action = this.accountAction;
    let status = "";
    if (this.accountOperation) {
      status = getString(
        this.accountOperation === "cancel"
          ? "oidc-account-cancelling"
          : "oidc-account-signing-out",
      );
    } else if (signedIn) {
      status = getString(
        this.queue.restoring && !this.queue.recoveryError
          ? "oidc-account-restoring-tasks"
          : "oidc-session-Ready",
      );
    } else if (this.startingSession || this.session.status === "Restoring") {
      status = getString("oidc-session-Restoring");
    } else if (this.session.status !== "NeedsLogin") {
      status = getString(`oidc-session-${this.session.status}`);
    }
    const code =
      this.accountCommandError ??
      this.session.error ??
      (signedIn ? this.queue.recoveryError : undefined);
    const view = {
      status,
      action,
      signedIn,
      profile: this.session.profile,
      error: code ? accountErrorMessage(code) : undefined,
    };
    if (window) {
      renderAccountPane(window.document, view);
    } else {
      for (const candidate of windows.keys()) {
        if (!candidate.closed) renderAccountPane(candidate.document, view);
      }
    }
  }
  requireReady(): boolean {
    try {
      this.session.capture();
      if (this.queue.restoring) {
        notifyOidcError(
          new OidcError(this.queue.recoveryError ?? "session_restoring"),
        );
        return false;
      }
      return true;
    } catch {
      notifyOidcError(new OidcError("login_required"));
      return false;
    }
  }
  async recoverTaskStorage(lease: Lease): Promise<void> {
    try {
      await this.queue.recoverStorage(lease);
    } finally {
      this.updatePreferences();
    }
  }
  async enqueue(
    task: TranslationTaskData,
    lease = this.session.capture(),
    retryId?: string,
    approval?: RepeatSubmissionApproval,
  ): Promise<void> {
    this.session.assert(lease);
    const attachment = Zotero.Items.get(task.attachmentId);
    if (!attachment) throw new OidcError("attachment_missing");
    const details = detailsFrom({
      attachmentId: task.attachmentId,
      parentItemId: task.parentItemId || null,
      libraryId: attachment.libraryID,
      attachmentFilename: task.attachmentFilename,
      targetLanguage: task.targetLanguage,
      results: results(task.translateMode),
      hidden: false,
      error: null,
    });
    // Model is needed only for a fresh preparation, never saved to submitted recovery records.
    await this.queue.enqueue(
      details,
      (id) => this.models.set(id, task.translateModel),
      lease,
      retryId,
      approval,
    );
  }
  private async prepare(
    task: Task,
    lease: Lease,
  ): Promise<Record<string, unknown>> {
    this.session.assert(lease);
    const model = this.models.get(task.id);
    if (!model) throw new OidcError("task_metadata_invalid");
    const attachment = Zotero.Items.get(task.details.attachmentId);
    if (
      !attachment ||
      attachment.libraryID !== task.details.libraryId ||
      !(await attachment.fileExists())
    )
      throw new OidcError("attachment_missing");
    const path = await attachment.getFilePathAsync();
    this.session.assert(lease);
    if (!path) throw new OidcError("attachment_missing");
    const info = object(
      await this.api.request(
        "/pdf-upload-url",
        "GET",
        undefined,
        undefined,
        lease,
      ),
    );
    const upload = object(info.result);
    const uploadUrl = text(upload.preSignedURL);
    const objectKey = text(upload.objectKey);
    const bytes = await IOUtils.read(path);
    this.session.assert(lease);
    await this.api.file(
      uploadUrl,
      "PUT",
      lease.signal,
      new Blob([bytes], { type: "application/pdf" }),
    );
    this.session.assert(lease);
    return {
      objectKey,
      pdfOptions: { conversion_formats: { html: true } },
      fileName: task.details.attachmentFilename,
      targetLanguage: task.details.targetLanguage,
      requestModel: model,
      enhance_compatibility: getPref("enhanceCompatibility"),
      OCRWorkaround: getPref("ocrWorkaround") === "true",
      autoEnableOcrWorkAround: getPref("ocrWorkaround") === "auto",
      autoExtractGlossary: getPref("autoExtractGlossary"),
      disable_rich_text_translate: !getPref("richTextTranslate"),
      primaryFontFamily: getPref("primaryFontFamily"),
      dual_mode: getPref("dualMode"),
      customSystemPrompt: getPref("customSystemPrompt") || null,
      layout_model_id: getPref("layoutModel") || "version_3",
    };
  }
  private async download(
    task: Task,
    kind: ResultKind,
    lease: Lease,
  ): Promise<string> {
    const result = object(
      await this.api.request(
        `/pdf/${encodeURIComponent(task.pdfId!)}/temp-url`,
        "GET",
        undefined,
        undefined,
        lease,
      ),
    );
    const url = text(
      result[
        kind === "dual"
          ? "translationDualPdfOssUrl"
          : "translationOnlyPdfOssUrl"
      ],
    );
    const timer = setTimeout(() => {
      void warnSlowDownload(lease.signal);
    }, 10000);
    let bytes: ArrayBuffer;
    try {
      bytes = await this.api.file(url, "GET", lease.signal);
    } finally {
      clearTimeout(timer);
    }
    this.session.assert(lease);
    if (!bytes.byteLength) throw new OidcError("file_empty");
    const filename = `${task.details.attachmentFilename.replace(/\.pdf$/i, "")}_${task.details.targetLanguage}_${kind}.pdf`;
    const path = await this.host.writeTemporary(
      filename,
      new Uint8Array(bytes),
      () => this.session.assert(lease),
    );
    try {
      this.session.assert(lease);
      return path;
    } catch (error) {
      try {
        await this.host.removeTemporary(path);
      } catch {
        Zotero.logError(new Error("OIDC temporary download cleanup failed"));
      }
      throw error;
    }
  }
  async adoptLegacy(
    values: readonly LegacySelection[],
    lease: Lease,
  ): Promise<LegacyOutcome[]> {
    const outcomes: LegacyOutcome[] = [];
    // The caller supplies only explicitly selected, batch-confirmed records. Each record owns its parse and IO errors.
    for (let i = 0; i < values.length; i += 6) {
      const batch = values
        .slice(i, i + 6)
        .map(async ({ source, read }): Promise<LegacyOutcome> => {
          try {
            this.session.assert(lease);
          } catch (error) {
            return {
              source,
              status: "not_attempted",
              code: classification(error),
            };
          }
          try {
            const raw = read();
            let value: unknown;
            try {
              value = typeof raw === "string" ? JSON.parse(raw) : raw;
            } catch {
              throw new OidcError("legacy_metadata_invalid");
            }
            if (!value || typeof value !== "object" || Array.isArray(value))
              throw new OidcError("legacy_metadata_invalid");
            const old = value as Record<string, unknown>;
            if (
              old.pdfId === undefined ||
              old.pdfId === null ||
              old.pdfId === ""
            )
              return { source, status: "not_attempted", code: "no_pdf_id" };
            if (
              typeof old.pdfId !== "string" ||
              typeof old.attachmentId !== "number" ||
              typeof old.attachmentFilename !== "string" ||
              typeof old.targetLanguage !== "string" ||
              typeof old.translateMode !== "string"
            )
              throw new OidcError("legacy_metadata_invalid");
            const attachment = Zotero.Items.get(old.attachmentId);
            if (!attachment) throw new OidcError("attachment_missing");
            const details = detailsFrom({
              attachmentId: old.attachmentId,
              parentItemId:
                old.parentItemId === undefined ? null : old.parentItemId,
              libraryId: attachment.libraryID,
              attachmentFilename: old.attachmentFilename,
              targetLanguage: old.targetLanguage,
              results: results(old.translateMode),
              hidden: false,
              error: null,
            });
            this.session.assert(lease);
            const adopted = await this.queue.adopt(
              details,
              old.pdfId,
              JSON.stringify([
                lease.binding.environment,
                source,
                old.attachmentId,
                old.pdfId,
              ]),
              lease,
            );
            return { source, status: adopted ? "adopted" : "already_adopted" };
          } catch (error) {
            return { source, status: "failed", code: classification(error) };
          }
        });
      for (const outcome of await Promise.all(batch)) outcomes.push(outcome);
    }
    return outcomes;
  }
  dispose(): Promise<void> {
    if (!this.disposal)
      this.disposal = (async () => {
        this.session.onChanged = () => undefined;
        this.session.onProfileChanged = () => undefined;
        this.models.clear();
        const results = await Promise.allSettled([
          this.session.dispose(),
          this.queue.dispose(),
        ]);
        await this.store.close();
        for (const result of results)
          if (result.status === "rejected") throw result.reason;
      })();
    return this.disposal;
  }
}
let current: OidcEngine | undefined;
let starting: Promise<void> | undefined;
let stopping: Promise<void> | undefined;
let stopped = false;
export function engine(): OidcEngine {
  if (!current) throw new OidcError("engine_unavailable");
  return current;
}
export function disposeEngine(): Promise<void> {
  if (stopping) return stopping;
  stopped = true;
  const instance = current;
  current = undefined;
  // Invalidate a published session immediately, but also wait for a database
  // still being opened or cleaned before allowing another bundle to start.
  const disposal = instance?.dispose();
  stopping = Promise.allSettled([starting, disposal]).then((results) => {
    const teardown = results[1];
    if (teardown.status === "rejected") throw teardown.reason;
    const initialization = results[0];
    if (!instance && initialization.status === "rejected")
      throw initialization.reason;
  });
  return stopping;
}

type ProtocolFactory = (
  host: OidcHostAdapter,
  config: ReleaseConfiguration,
) => OidcProtocol;

export function startEngine(
  factory: ProtocolFactory,
  coldStart: boolean,
  onStartupReady?: (lease: Lease) => void,
): Promise<void> {
  if (stopped) return Promise.resolve();
  return (starting ??= initializeEngine(factory, coldStart, onStartupReady));
}

async function initializeEngine(
  factory: ProtocolFactory,
  coldStart: boolean,
  onStartupReady?: (lease: Lease) => void,
): Promise<void> {
  const config = releaseConfiguration();
  const host = new OidcHostAdapter();
  const store = new OidcStateStore(await host.database());
  let instance: OidcEngine | undefined;
  try {
    if (stopped) return;
    await store.open();
    if (stopped) return;
    if (coldStart) await host.cleanStartupDownloads();
    if (stopped) return;
    instance = new OidcEngine(host, store, config, factory(host, config));
    current = instance;
    await instance.restoreSession(onStartupReady);
  } catch (error) {
    if (instance) {
      if (current === instance) current = undefined;
      await instance.dispose();
    }
    throw error;
  } finally {
    if (!instance) await store.close();
  }
}
