import { showTaskManager } from "./task-manager";
import { engine, notifyOidcError, type OidcEngine } from "../oidc/engine";
import type { RepeatSubmissionApproval } from "../oidc/task-queue";
import type { Lease } from "../oidc/types";
import type { TranslationTaskData } from "../../types";
import { getPref } from "../../utils/prefs";
import { showConfirmationDialog } from "./confirm-dialog";
import { getString } from "../../utils/locale";
import { showDialog } from "../../utils/dialog";
import { Language } from "../language/types";
import { report } from "../../utils/report";

const ATTR_TAG = "BabelDOC_translated";

type ConfirmationArticleInfo = {
  count: number;
  title?: string;
  metadata?: string;
};

export async function addTasksToQueue() {
  try {
    const current = engine();
    if (!current.requireReady()) return;
    const lease = current.session.capture();
    await addTasksToQueueFromTasks(
      current,
      await getTranslationTasks(current, lease),
      lease,
    );
  } catch (error) {
    notifyOidcError(error);
  }
}

export async function addTasksToQueueByIds(
  ids: number[],
  capturedLease?: Lease,
) {
  try {
    const current = engine();
    if (capturedLease) current.session.assert(capturedLease);
    if (!current.requireReady()) return;
    const lease = capturedLease ?? current.session.capture();
    await addTasksToQueueFromTasks(
      current,
      await getTranslationTasksByIds(ids, current, lease),
      lease,
    );
  } catch (error) {
    notifyOidcError(error);
  }
}

export async function retryNewTask(
  current: OidcEngine,
  id: string,
  lease: Lease,
  managerIsOpen: () => boolean,
) {
  const attachmentId = current.queue.newSubmissionAttachment(id, lease);
  await current.recoverTaskStorage(lease);
  const stillSelected = () =>
    managerIsOpen() &&
    current.queue.newSubmissionAttachment(id, lease) === attachmentId;
  if (!stillSelected()) return;
  const tasks = await getTranslationTasksByIds([attachmentId], current, lease);
  await addTasksToQueueFromTasks(current, tasks, lease, stillSelected, id);
}

async function addTasksToQueueFromTasks(
  current: OidcEngine,
  tasksToQueue: TranslationTaskData[],
  lease: Lease,
  stillSelected?: () => boolean,
  retryId?: string,
) {
  current.session.assert(lease);
  if (stillSelected && !stillSelected()) return;
  if (tasksToQueue.length === 0) {
    ztoolkit.log("No valid PDF attachments found to add to the queue.");
    showDialog({
      title: getString("task-no-pdf"),
    });
    return;
  }
  let approvals: Map<number, RepeatSubmissionApproval> | undefined;
  let filenames: string[] | undefined;
  for (const task of tasksToQueue) {
    if (approvals?.has(task.attachmentId)) continue;
    const approval = current.queue.repeatSubmissionApproval(
      task.attachmentId,
      lease,
    );
    if (approval) {
      (approvals ??= new Map()).set(task.attachmentId, approval);
      (filenames ??= []).push(task.attachmentFilename);
    }
  }
  const assertApprovals = () => {
    for (const task of tasksToQueue) {
      current.queue.assertRepeatSubmission(
        task.attachmentId,
        lease,
        approvals?.get(task.attachmentId),
      );
    }
  };
  const needsRetryWarning =
    retryId !== undefined &&
    (typeof current.queue.requiresRetryWarning !== "function" ||
      current.queue.requiresRetryWarning(retryId, lease));
  if (filenames || needsRetryWarning) {
    const message = `${getString("oidc-new-confirm")}\n\n${filenames?.join("\n") ?? tasksToQueue[0].attachmentFilename}`;
    if (!Zotero.getMainWindow()?.confirm(message)) return;
    current.session.assert(lease);
    if (stillSelected && !stillSelected()) return;
    // Native confirm can reenter the queue before returning.
    assertApprovals();
  }
  const translateMode = getPref("translateMode");
  const translateModel = getPref("translateModel");
  const targetLanguage = getPref("targetLanguage") as Language;
  const confirmResult = await showConfirmationDialog(
    getConfirmationArticleInfo(tasksToQueue),
  );
  current.session.assert(lease);
  if (
    confirmResult.action === "cancel" ||
    (stillSelected && !stillSelected())
  ) {
    return;
  }
  assertApprovals();

  report("zotero_plugin_translate", [
    {
      name: "zotero_plugin_translate",
      params: {
        trigger: "right_menu",
        translation_service:
          confirmResult.data?.translateModel || translateModel,
        translate_mode: confirmResult.data?.translateMode || translateMode,
        target_language: confirmResult.data?.targetLanguage || targetLanguage,
      },
    },
  ]);
  await Promise.all(
    tasksToQueue.map((task) =>
      current.enqueue(
        {
          ...task,
          translateMode: confirmResult.data?.translateMode || translateMode,
          translateModel: confirmResult.data?.translateModel || translateModel,
          targetLanguage: confirmResult.data?.targetLanguage || targetLanguage,
        },
        lease,
        retryId,
        approvals?.get(task.attachmentId),
      ),
    ),
  );
  current.session.assert(lease);
  if (!stillSelected) await showTaskManager();
}

// get translation tasks by specific attachment ids
async function getTranslationTasksByIds(
  ids: number[],
  current: OidcEngine,
  lease: Lease,
): Promise<TranslationTaskData[]> {
  const tasks: TranslationTaskData[] = [];

  for (const id of ids) {
    current.session.assert(lease);
    try {
      const item = Zotero.Items.get(id);
      if (!item) {
        ztoolkit.log(`Item with id ${id} not found, skipping.`);
        continue;
      }

      const itemTasks = await processItemForTranslation(item, current, lease);
      tasks.push(...itemTasks);
    } catch (error) {
      current.session.assert(lease);
      ztoolkit.log(`Error processing item with id ${id}:`, error);
      continue;
    }
  }

  ztoolkit.log(
    `Found ${tasks.length} tasks by ids (after refined deduplication).`,
  );
  return tasks;
}

// get translation tasks from selected items
async function getTranslationTasks(
  current: OidcEngine,
  lease: Lease,
): Promise<TranslationTaskData[]> {
  const selectedItems = Zotero.getActiveZoteroPane().getSelectedItems();
  const tasks: TranslationTaskData[] = [];

  for (const item of selectedItems) {
    current.session.assert(lease);
    try {
      const itemTasks = await processItemForTranslation(item, current, lease);
      tasks.push(...itemTasks);
    } catch (error) {
      current.session.assert(lease);
      ztoolkit.log(`Error processing selected item ${item.id}:`, error);
      continue;
    }
  }

  ztoolkit.log(`Found ${tasks.length} tasks (after refined deduplication).`);
  return tasks;
}

function getConfirmationArticleInfo(
  tasksToQueue: TranslationTaskData[],
): ConfirmationArticleInfo {
  const firstTask = tasksToQueue[0];
  const uniqueParentIds = new Set(
    tasksToQueue
      .map((task) => task.parentItemId || task.attachmentId)
      .filter((id): id is number => typeof id === "number"),
  );
  const parentItem = firstTask?.parentItemId
    ? Zotero.Items.get(firstTask.parentItemId)
    : undefined;
  const title = firstTask?.parentItemTitle || firstTask?.attachmentFilename;
  const metadataParts = [];
  if (parentItem?.firstCreator) {
    metadataParts.push(parentItem.firstCreator);
  }
  const date = parentItem?.getField("date", true, true) as string | undefined;
  const year = date?.substring(0, 4);
  if (year && year !== "0000") {
    metadataParts.push(year);
  }

  return {
    count: uniqueParentIds.size || tasksToQueue.length,
    title,
    metadata: metadataParts.join(" · "),
  };
}

// 处理单个条目，提取其中的PDF附件并创建翻译任务
async function processItemForTranslation(
  item: Zotero.Item,
  current: OidcEngine,
  lease: Lease,
): Promise<TranslationTaskData[]> {
  const tasks: TranslationTaskData[] = [];
  let parentItem: Zotero.Item | null = null;
  const attachmentsToProcess: Zotero.Item[] = [];

  if (item.isRegularItem()) {
    parentItem = item;
    const attachmentIds = item.getAttachments(false);
    // 只处理PDF附件
    for (const attachmentId of attachmentIds) {
      const attachment = Zotero.Items.get(attachmentId);
      if (shouldSkipAttachment(attachment)) {
        continue;
      }
      if (attachment && attachment.isPDFAttachment()) {
        attachmentsToProcess.push(attachment);
      }
    }
  } else if (item.isPDFAttachment()) {
    if (shouldSkipAttachment(item)) {
      return tasks;
    }
    const parentItemId = item.parentItemID;

    if (parentItemId) {
      const potentialParent = Zotero.Items.get(parentItemId);
      if (potentialParent && potentialParent.isRegularItem()) {
        parentItem = potentialParent;
        attachmentsToProcess.push(item);
      } else {
        ztoolkit.log(
          `Attachment ${item.id} has no valid parent item, skipping.`,
        );
        return tasks;
      }
    } else {
      attachmentsToProcess.push(item);
    }
  }

  for (const attachment of attachmentsToProcess) {
    const task = await createTranslationTask(
      attachment,
      parentItem,
      current,
      lease,
    );
    if (task) {
      tasks.push(task);
    }
  }

  return tasks;
}

// 检查附件是否应该跳过
export function shouldSkipAttachment(attachment: Zotero.Item): boolean {
  const hasTranslatedTag = attachment
    .getTags()
    .find((tagItem) => tagItem.tag === ATTR_TAG);
  const hasNameSuffix =
    attachment.attachmentFilename?.endsWith("_dual.pdf") ||
    attachment.attachmentFilename?.endsWith("_translation.pdf");
  if (hasTranslatedTag || hasNameSuffix) {
    ztoolkit.log(
      `Attachment ${attachment.id} is already a translation result, skipping.`,
    );
    return true;
  }
  return false;
}

// 为单个附件创建翻译任务
async function createTranslationTask(
  attachment: Zotero.Item,
  parentItem: Zotero.Item | null,
  current: OidcEngine,
  lease: Lease,
): Promise<TranslationTaskData | null> {
  const attachmentId = attachment.id;
  const attachmentFilename =
    attachment.attachmentFilename || `Attachment ${attachmentId}`;

  // Check attachment is already in the translation task list?
  if (current.queue.hasActiveAttachment(attachmentId, lease)) {
    ztoolkit.log(
      `Attachment ${attachmentId} (${attachmentFilename}) is already in the translation task list, skipping.`,
    );
    return null;
  }
  // --- End Deduplication Checks ---

  // Proceed only if not deduplicated
  const exists = await attachment.fileExists();
  current.session.assert(lease);
  if (!exists) {
    ztoolkit.log(
      `Attachment file does not exist for ${attachmentId}, skipping.`,
    );
    return null;
  }

  const filePath = await attachment.getFilePathAsync();
  current.session.assert(lease);
  if (!filePath || !attachmentFilename) {
    ztoolkit.log(
      `Could not get path or valid filename for attachment ${attachmentId}, skipping.`,
    );
    return null;
  }

  const translateMode = getPref("translateMode");
  const translateModel = getPref("translateModel");
  const targetLanguage = getPref("targetLanguage") as Language;

  return {
    parentItemId: parentItem?.id,
    parentItemTitle: parentItem?.getField("title"),
    attachmentId: attachmentId,
    attachmentFilename: attachmentFilename,
    attachmentPath: filePath,
    status: "queued",
    targetLanguage: targetLanguage,
    translateModel: translateModel,
    translateMode: translateMode,
  };
}
