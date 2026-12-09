import { isWindowAlive } from "../../utils/window";
import { config } from "../../../package.json";
import { getString } from "../../utils/locale";
import { engine, notifyOidcError, oidcErrorMessage } from "../oidc/engine";
import { getTranslateModeLabel, getTranslateModelLabel } from "../../config";
import { Language } from "../language/types";
import { getLanguageName } from "../language";
import { showDialog } from "../../utils/dialog";
import { retryNewTask } from "./task";
import { APP_SITE_URL, TEST_APP_SITE_URL } from "../../utils/const";
import { selectLegacyBatch } from "./persistence";
import type { TranslationTaskData } from "../../types";
import type { Lease } from "../oidc/types";

// The table selection is by row index. Resolve it against the same snapshot used to render the row.
let renderedRows: TranslationTaskData[] = [];
let renderedLease: Lease | undefined;
let lastTableSignature = "";
let lastDetailSignature = "";

export function closeTaskManager() {
  const { task } = addon.data;
  const win = task.window;
  task.window = undefined;
  task.tableHelper = undefined;
  renderedRows = [];
  renderedLease = undefined;
  lastTableSignature = "";
  lastDetailSignature = "";
  if (win && isWindowAlive(win)) win.close();
}

function isCurrentManager(win: Window) {
  return (
    addon.data.alive === true &&
    addon.data.task.window === win &&
    !!isWindowAlive(win)
  );
}

/**
 * 显示翻译任务列表的弹窗
 */
export async function showTaskManager() {
  if (!addon.data.alive) return;
  const { task } = addon.data;
  const existing = task.window;
  if (existing && isWindowAlive(existing)) {
    existing.focus();
    refresh(existing);
  } else {
    const mainWindow = Zotero.getMainWindow();
    if (!mainWindow) return;
    const windowArgs = {
      _initPromise: Zotero.Promise.defer(),
    };
    const win = mainWindow.openDialog(
      `chrome://${config.addonRef}/content/taskManager.xhtml`,
      `${config.addonRef}-taskManager`,
      `chrome,centerscreen,resizable,status,dialog=no,width=1140,height=560`,
      windowArgs,
    )!;
    task.window = win;
    const listeners = new AbortController();
    const { signal } = listeners;
    const cleanup = () => {
      listeners.abort();
      if (task.window === win) {
        task.window = undefined;
        task.tableHelper = undefined;
        renderedRows = [];
        renderedLease = undefined;
        lastTableSignature = "";
        lastDetailSignature = "";
      }
      windowArgs._initPromise.resolve();
    };
    let initialized = false;
    const onPreInitUnload = () => {
      if (initialized) return;
      // Gecko fires "unload" on the initial about:blank document while navigating to taskManager.xhtml.
      // Ignore that navigation unload unless the window itself is actually closing.
      if (
        win.closed ||
        (win.location?.href && win.location.href !== "about:blank")
      ) {
        cleanup();
      } else {
        Promise.resolve().then(() => {
          if (!initialized && win.closed) cleanup();
        });
      }
    };
    win.addEventListener("unload", onPreInitUnload);
    await windowArgs._initPromise.promise;
    initialized = true;
    win.removeEventListener?.("unload", onPreInitUnload);
    if (!isCurrentManager(win)) {
      cleanup();
      return;
    }
    win.addEventListener("unload", cleanup, { once: true });
    captureRows();
    task.tableHelper = new ztoolkit.VirtualizedTable(win)
      .setContainerId("table-container")
      .setProp({
        id: "manager-table",
        // Do not use setLocale, as it modifies the Zotero.Intl.strings
        // Set locales directly to columns
        columns: [
          {
            dataKey: "attachmentFilename",
            label: getString("column-attachment"),
            flex: 2,
            minWidth: 160,
          },
          {
            dataKey: "status",
            label: getString("column-status"),
            fixedWidth: true,
            width: 72,
          },
          {
            dataKey: "progress",
            label: getString("column-progress"),
            fixedWidth: true,
            width: 70,
          },
          {
            dataKey: "stage",
            label: getString("column-stage"),
            fixedWidth: true,
            width: 118,
          },
          {
            dataKey: "error",
            label: getString("column-error"),
            flex: 2.4,
            minWidth: 190,
          },
          {
            dataKey: "targetLanguage",
            label: getString("column-target-language"),
            fixedWidth: true,
            width: 78,
          },
          {
            dataKey: "translateMode",
            label: getString("column-translate-mode"),
            fixedWidth: true,
            width: 82,
          },
          {
            dataKey: "translateModel",
            label: getString("column-translate-model"),
            fixedWidth: true,
            width: 96,
          },
          {
            dataKey: "parentItemTitle",
            label: getString("column-item"),
            flex: 1.4,
            minWidth: 130,
          },
          {
            dataKey: "pdfId",
            label: getString("column-pdfId"),
            fixedWidth: true,
            width: 108,
          },
        ].map((column) =>
          Object.assign(column, {
            label: column.label,
          }),
        ),
        showHeader: true,
        multiSelect: false,
        staticColumns: false,
        disableFontSizeScaling: true,
      })
      .setProp("getRowCount", () => renderedRows.length)
      .setProp("getRowData", (index): Record<string, string> => {
        const task = renderedRows[index];
        if (!task) return {};
        return {
          status: getStatusText(task.status),
          progress: `${task.progress || "0"}%`,
          parentItemTitle: task.parentItemTitle || "-",
          attachmentFilename: task.attachmentFilename || "",
          targetLanguage:
            getLanguageName(task.targetLanguage, Zotero.locale as Language) ||
            "",
          translateModel: getTranslateModelLabel(task.translateModel) || "",
          translateMode: getTranslateModeLabel(task.translateMode) || "",
          stage: getStageText(task.stage) || "",
          pdfId: task.pdfId || "-",
          error: task.error ? formatTaskError(task.error) : "-",
          resultAttachmentId: task.resultAttachmentId?.toString() || "",
        };
      })
      .setProp("onSelectionChange", () => {
        updateDetailBar(win);
      })
      .setProp("onActivate", () => {
        if (!isCurrentManager(win)) return false;
        const task = selectedTask(win)?.task;
        if (task) {
          if (task.pdfId) {
            new ztoolkit.Clipboard().addText(task.pdfId, "text/unicode").copy();
            showDialog({
              title: getString("task-copy-success"),
            });
          }
        }
        return true;
      })
      .setProp(
        "getRowString",
        (index) => renderedRows[index]?.parentItemTitle || "",
      )
      .render();
    const refreshButton = win.document.querySelector(
      "#refresh",
    ) as HTMLButtonElement;
    const copyPdfIdButton = win.document.querySelector(
      "#copy-pdf-id",
    ) as HTMLButtonElement;
    const cancelButton = win.document.querySelector(
      "#cancel",
    ) as HTMLButtonElement;
    const viewPdfButton = win.document.querySelector(
      "#view-pdf",
    ) as HTMLButtonElement;
    const retryButton = win.document.querySelector(
      "#retry",
    ) as HTMLButtonElement;
    const feedbackButton = win.document.querySelector(
      "#feedback",
    ) as HTMLButtonElement;
    const clearButton = win.document.querySelector(
      "#clearQueue",
    ) as HTMLButtonElement;
    const abandonButton = win.document.querySelector(
      "#abandon",
    ) as HTMLButtonElement;
    const selectLegacyButton = win.document.querySelector(
      "#select-legacy",
    ) as HTMLButtonElement;
    selectLegacyButton.addEventListener(
      "click",
      async () => {
        if (!isCurrentManager(win)) return;
        await selectLegacyBatch(win, () => isCurrentManager(win));
        refresh(win);
      },
      { signal },
    );
    abandonButton.addEventListener(
      "click",
      async () => {
        if (!isCurrentManager(win)) return;
        const selected = selectedTask(win);
        if (!selected) {
          showDialog({ title: getString("task-select-tip") });
          return;
        }
        try {
          const { current, id, lease } = selected;
          const result = await current.queue.abandon(
            id,
            () =>
              win.confirm(getString("oidc-abandon-confirm")) &&
              isCurrentManager(win),
            lease,
          );
          current.session.assert(lease);
          if (!isCurrentManager(win)) return;
          refresh(win);
          if (result === "list-recovery-failed")
            showDialog({
              title: getString("oidc-abandon-list-recovery-title"),
              message: getString("oidc-abandon-list-recovery-message"),
            });
        } catch (error) {
          if (isCurrentManager(win)) notifyOidcError(error);
        }
      },
      { signal },
    );
    clearButton.addEventListener(
      "click",
      async () => {
        const lease = renderedLease;
        if (!lease || !isCurrentManager(win)) return;
        try {
          const current = engine();
          current.session.assert(lease);
          const visibleIds = new Set<string>();
          for (const row of renderedRows)
            if (row.localTaskId) visibleIds.add(row.localTaskId);
          if (!visibleIds.size) return;
          await current.queue.clear(
            lease,
            () =>
              win.confirm(getString("oidc-clear-confirm")) &&
              isCurrentManager(win),
            visibleIds,
          );
          refresh(win);
        } catch (error) {
          if (isCurrentManager(win)) notifyOidcError(error);
        }
      },
      { signal },
    );
    viewPdfButton.addEventListener(
      "click",
      () => {
        if (!isCurrentManager(win)) return;
        const task = selectedTask(win)?.task;
        if (task) {
          if (task.resultAttachmentId) {
            const resultAttachment = Zotero.Items.get(task.resultAttachmentId);
            if (resultAttachment) {
              Zotero.Reader.open(resultAttachment.id);
            }
          } else {
            showDialog({
              title: getString("task-uncomplete"),
            });
          }
        } else {
          showDialog({
            title: getString("task-select-tip"),
          });
        }
      },
      { signal },
    );
    retryButton.addEventListener(
      "click",
      async () => {
        if (!isCurrentManager(win)) return;
        try {
          const selected = selectedTask(win);
          if (selected) {
            const { task, id, lease, current } = selected;
            if (task.pdfId) {
              await current.queue.resume(
                id,
                () =>
                  win.confirm(getString("oidc-delivery-confirm")) &&
                  isCurrentManager(win),
                lease,
              );
            } else {
              await retryNewTask(current, id, lease, () =>
                isCurrentManager(win),
              );
            }
          } else {
            // A failed load deliberately leaves no task to select; this retries storage, not translation.
            const lease = renderedLease;
            if (!lease) {
              showDialog({ title: getString("task-select-tip") });
              return;
            }
            const current = engine();
            current.session.assert(lease);
            if (!current.queue.storageRecoveryNeeded) {
              showDialog({ title: getString("task-select-tip") });
              return;
            }
            await current.recoverTaskStorage(lease);
          }
          refresh(win);
        } catch (error) {
          if (isCurrentManager(win)) {
            refresh(win);
            notifyOidcError(error);
          }
        }
      },
      { signal },
    );
    feedbackButton.addEventListener(
      "click",
      () => {
        if (!isCurrentManager(win)) return;
        const task = selectedTask(win)?.task;
        if (task) {
          if (task.pdfId && task.status !== "translating") {
            const APP_URL =
              addon.data.env === "development"
                ? TEST_APP_SITE_URL
                : APP_SITE_URL;
            Zotero.launchURL(`${APP_URL}/babel-doc/${task.pdfId}?from=zotero`);
          } else {
            Zotero.launchURL(
              `https://github.com/immersive-translate/zotero-immersivetranslate?tab=readme-ov-file#%E5%8F%8D%E9%A6%88`,
            );
          }
        } else {
          showDialog({
            title: getString("task-select-tip"),
          });
        }
      },
      { signal },
    );

    refreshButton.addEventListener("click", () => refresh(win), { signal });
    copyPdfIdButton.addEventListener(
      "click",
      () => {
        if (!isCurrentManager(win)) return;
        const task = selectedTask(win)?.task;
        if (task) {
          if (task.pdfId) {
            new ztoolkit.Clipboard().addText(task.pdfId, "text/unicode").copy();
            showDialog({
              title: getString("task-copy-success"),
            });
          }
        } else {
          showDialog({
            title: getString("task-select-tip"),
          });
        }
      },
      { signal },
    );
    cancelButton.addEventListener(
      "click",
      async () => {
        if (!isCurrentManager(win)) return;
        const selected = selectedTask(win);
        if (!selected) {
          showDialog({ title: getString("task-select-tip") });
          return;
        }
        try {
          const { current, id, lease } = selected;
          const cancelled = await current.queue.cancel(id, lease);
          current.session.assert(lease);
          if (!isCurrentManager(win)) return;
          showDialog({
            title: getString(
              cancelled ? "task-cancel-success" : "task-cancel-tip",
            ),
          });
          refresh(win);
        } catch (error) {
          if (isCurrentManager(win)) notifyOidcError(error);
        }
      },
      { signal },
    );
    lastTableSignature = "";
    lastDetailSignature = "";
    updateDetailBar(win);
    win.setInterval(() => refresh(win, false), 500);
  }
}

function formatTaskError(code: string) {
  return typeof oidcErrorMessage === "function" ? oidcErrorMessage(code) : code;
}

function tableSignature(index: number) {
  return JSON.stringify([
    index,
    renderedRows.map((row) => [
      row.localTaskId,
      row.status,
      row.stage,
      row.progress,
      row.pdfId,
      row.error,
      row.attachmentFilename,
      row.parentItemTitle,
      row.translateModel,
      row.translateMode,
      row.targetLanguage,
      row.resultAttachmentId,
    ]),
  ]);
}

function updateDetailBar(win: Window) {
  const metaEl = win.document?.querySelector?.(
    "#task-detail-meta",
  ) as HTMLElement | null;
  const errEl = win.document?.querySelector?.(
    "#task-detail-error",
  ) as HTMLElement | null;
  if (!metaEl || !errEl) return;
  const selected = selectedTask(win)?.task;
  let metaText: string;
  let metaClass: string;
  let errText: string;
  let errHidden: boolean;
  if (!selected) {
    metaText = getString("task-detail-empty");
    metaClass = "task-detail-meta task-detail-muted";
    errText = "";
    errHidden = true;
  } else {
    const parts = [
      selected.attachmentFilename || selected.parentItemTitle || "-",
      `${getStatusText(selected.status)} · ${getStageText(selected.stage) || "-"} (${selected.progress || 0}%)`,
      selected.pdfId ? `ID: ${selected.pdfId}` : "",
    ].filter(Boolean);
    metaText = parts.join("  |  ");
    metaClass = "task-detail-meta task-detail-title";
    errText = selected.error ? formatTaskError(selected.error) : "";
    errHidden = !selected.error;
  }
  const signature = JSON.stringify([metaText, metaClass, errText, errHidden]);
  if (signature === lastDetailSignature) return;
  lastDetailSignature = signature;
  metaEl.textContent = metaText;
  metaEl.className = metaClass;
  errEl.textContent = errText;
  errEl.hidden = errHidden;
}

function refresh(win: Window, force = true) {
  if (!isCurrentManager(win)) return;
  const table = addon.data.task.tableHelper;
  if (!table?.treeInstance) return;
  const selected = selectedTask(win);
  captureRows();
  const index = selected
    ? renderedRows.findIndex((task) => task.localTaskId === selected.id)
    : -1;
  const signature = tableSignature(index);
  if (force || signature !== lastTableSignature) {
    lastTableSignature = signature;
    table.render(index >= 0 ? index : undefined);
  }
  updateDetailBar(win);
}

function captureRows() {
  try {
    const current = engine();
    renderedLease = current.session.capture();
    renderedRows = current.queue.restoring
      ? []
      : addon.data.task.translationTaskList;
  } catch {
    renderedLease = undefined;
    renderedRows = [];
  }
}

function selectedTask(win: Window) {
  if (!isCurrentManager(win) || !renderedLease) return;
  const selected =
    addon.data.task.tableHelper?.treeInstance?.selection.selected;
  const index = selected?.keys().next().value;
  if (index === undefined) return;
  const id = renderedRows[index]?.localTaskId;
  if (!id) return;
  try {
    const current = engine();
    if (current.queue.restoring) return;
    current.session.assert(renderedLease);
    const task = addon.data.task.translationTaskList.find(
      (row) => row.localTaskId === id,
    );
    if (task) return { task, id, current, lease: current.session.capture() };
  } catch {
    /* A selection in an expired projection cannot authorize an action. */
  }
}

function getStatusText(status?: string) {
  const statusMap: Record<string, string> = {
    queued: getString("task-status-queued"),
    uploading: getString("task-status-uploading"),
    translating: getString("task-status-translating"),
    success: getString("task-status-success"),
    failed: getString("task-status-failed"),
    canceled: getString("task-status-canceled"),
  };

  if (!status) return "";

  return statusMap[status];
}

function getStageText(stage?: string) {
  if (!stage) return "";
  const translationMap: { [key: string]: string } = {
    queued: getString("task-stage-queued"),
    uploading: getString("task-stage-uploading"),
    downloading: getString("task-stage-downloading"),
    completed: getString("task-stage-completed"),
    preparing: getString("task-stage-preparing"),
    submitting: getString("task-stage-submitting"),
    submitted: getString("task-stage-submitted"),
    awaitingDelivery: getString("task-stage-awaitingDelivery"),
    paused: getString("task-stage-paused"),
    submissionUnknown: getString("task-stage-submissionUnknown"),
    deliveredPendingFinish: getString("oidc-task-delivered-pending"),
    "Parse PDF and Create Intermediate Representation": getString(
      "task-stage-parse-pdf",
    ),
    DetectScannedFile: getString("task-stage-DetectScannedFile"),
    "Parse Page Layout": getString("task-stage-ParseLayout"),
    "Parse Paragraphs": getString("task-stage-ParseParagraphs"),
    "Parse Formulas and Styles": getString("task-stage-ParseFormulasAndStyles"),
    "Remove Char Descent": getString("task-stage-RemoveCharDescent"),
    "Translate Paragraphs": getString("task-stage-TranslateParagraphs"),
    Typesetting: getString("task-stage-Typesetting"),
    "Add Fonts": getString("task-stage-AddFonts"),
    "Generate drawing instructions": getString(
      "task-stage-GenerateDrawingInstructions",
    ),
    "Subset font": getString("task-stage-SubsetFont"),
    "Save PDF": getString("task-stage-SavePDF"),
    "prepare file download": getString("task-stage-prepareFileDownload"),
    "Prepare File Download": getString("task-stage-SavePDF"),
    "Parse Table": getString("task-stage-ParseTable"),
    "Waiting in line": getString("task-stage-WaitingInLine"),
    "Create Task": getString("task-stage-CreateTask"),
  };

  return translationMap[stage] || stage;
}
