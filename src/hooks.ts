import { getString, initLocale } from "./utils/locale";
import {
  registerPrefs,
  registerPrefsScripts,
} from "./modules/preference-window";
import { registerShortcuts } from "./modules/shortcuts";
import { registerMenu, registerWindowMenu } from "./modules/menu";
import {
  type LibraryViewLike,
  registerToolbar,
  unregisterToolbar,
} from "./modules/toolbar";
import { registerNotifier } from "./modules/notify";
import {
  addTasksToQueue,
  addTasksToQueueByIds,
  startQueueProcessing,
  shouldSkipAttachment,
} from "./modules/translate/task";
import {
  loadSavedTranslationData,
  restoreUnfinishedTasks,
  saveTranslationData,
} from "./modules/translate/persistence";
import { showTaskManager } from "./modules/translate/task-manager";
import { initTasks } from "./modules/translate/store";
import { getPref } from "./utils/prefs";
import { removeKnownMenuElements } from "./utils/menu";
import { isWindowAlive } from "./utils/window";

function ensureLocaleInitialized(): void {
  if (!addon.data.locale) {
    initLocale();
  }
}

async function onStartup() {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  ztoolkit.basicOptions.log.disableConsole = false;

  ensureLocaleInitialized();

  registerPrefs();

  registerNotifier(["item", "file"]);

  registerShortcuts();

  initTasks();

  await Promise.all(
    Zotero.getMainWindows().map((win) => onMainWindowLoad(win)),
  );

  // 加载保存的翻译任务和队列数据
  loadSavedTranslationData();

  // 恢复未完成的翻译任务
  const restoredCount = restoreUnfinishedTasks();
  if (restoredCount > 0) {
    ztoolkit.log(`已恢复${restoredCount}个未完成的翻译任务，准备重新处理`);

    // 启动处理队列
    startQueueProcessing();
  }
}

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow): Promise<void> {
  if (!addon.data.alive || !isWindowAlive(win)) {
    return;
  }
  ensureLocaleInitialized();
  // @ts-ignore This is a moz feature
  win.MozXULElement.insertFTLIfNeeded(
    `${addon.data.config.addonRef}-mainWindow.ftl`,
  );

  const popupWin = new ztoolkit.ProgressWindow(addon.data.config.addonName, {
    window: win,
    closeOnClick: true,
    closeTime: -1,
  })
    .createLine({
      text: getString("startup-begin"),
      type: "default",
      progress: 0,
    })
    .show();

  await Zotero.Promise.delay(1000);
  if (!addon.data.alive || !isWindowAlive(win)) {
    try {
      popupWin.close();
    } catch {
      // Window may already be closed or torn down
    }
    return;
  }
  popupWin.changeLine({
    progress: 30,
    text: `[30%] ${getString("startup-begin")}`,
  });

  registerMenu(win.document);

  registerWindowMenu(win.document);

  const libraryViews = (win as any).ZoteroPane?.libraryViews as
    | LibraryViewLike[]
    | undefined;
  if (Array.isArray(libraryViews)) {
    libraryViews.forEach((libraryView) => {
      if (libraryView?.loaded !== false) {
        registerToolbar(win.document, libraryView);
      }
    });
  } else {
    registerToolbar(win.document);
  }

  await Zotero.Promise.delay(1000);
  if (!addon.data.alive || !isWindowAlive(win)) {
    try {
      popupWin.close();
    } catch {
      // Window may already be closed or torn down
    }
    return;
  }

  popupWin.changeLine({
    progress: 100,
    text: `[100%] ${getString("startup-finish")}`,
  });
  popupWin.startCloseTimer(5000);
}

async function onMainWindowUnload(win: Window): Promise<void> {
  if (!win || Components.utils.isDeadWrapper(win) || !win.document) {
    return;
  }
  removeKnownMenuElements(win.document);
  unregisterToolbar(win.document);
}

async function onLibraryViewLoad(
  win: _ZoteroTypes.MainWindow,
  libraryView: LibraryViewLike,
): Promise<void> {
  if (
    !addon.data.alive ||
    !isWindowAlive(win) ||
    libraryView?.loaded === false
  ) {
    return;
  }
  ensureLocaleInitialized();
  registerToolbar(win.document, libraryView);
}

async function onLibraryViewUnload(
  win: _ZoteroTypes.MainWindow,
  libraryView: LibraryViewLike,
): Promise<void> {
  if (!isWindowAlive(win)) {
    return;
  }
  unregisterToolbar(win.document, libraryView);
}

function onShutdown(): void {
  // 关闭前保存翻译数据
  saveTranslationData();
  Zotero.getMainWindows?.().forEach((win) => {
    if (!win || Components.utils.isDeadWrapper(win) || !win.document) {
      return;
    }
    removeKnownMenuElements(win.document);
    unregisterToolbar(win.document);
  });
  ztoolkit.unregisterAll();
  // Remove addon object
  addon.data.alive = false;
  // @ts-ignore - Plugin instance is not typed
  delete Zotero[addon.data.config.addonInstance];
}

/**
 * This function is just an example of dispatcher for Notify events.
 * Any operations should be placed in a function to keep this function clear.
 */
async function onNotify(
  event: string,
  type: string,
  ids: Array<string | number>,
  extraData: { [key: string]: any },
) {
  ztoolkit.log("notify", event, type, ids, extraData);
  const isAutoTranslateEnabled = getPref("autoTranslate");
  ztoolkit.log("isAutoTranslateEnabled", isAutoTranslateEnabled);
  if (!isAutoTranslateEnabled) {
    return;
  }
  if (event === "add" && type === "item") {
    const newIds = [];
    for (const id of ids) {
      const item = Zotero.Items.get(id);
      const isPDFAttachment = item.isPDFAttachment();

      if (item.isRegularItem()) {
        // ✅ 情况①：解析成功，生成新条目（主条目）
        ztoolkit.log("【情况①】创建了主条目:", item.getField("title"));
        newIds.push(item.id);
      } else if (isPDFAttachment) {
        const parentID = item.parentID;
        ztoolkit.log("item.attachmentFilename", item.attachmentFilename);
        const shouldSkip = shouldSkipAttachment(item);
        if (shouldSkip) {
          ztoolkit.log("【情况④】跳过翻译结果附件:", item.attachmentFilename);
          continue;
        }
        if (parentID) {
          // 📎 情况③：添加到已有条目下的附件
          ztoolkit.log(
            "【情况③】添加附件到已有条目:",
            item.attachmentFilename,
            "，父项ID:",
            parentID,
          );
          //
          newIds.push(item.id);
        } else {
          // ❌ 情况②：无法识别，仅上传为独立附件
          ztoolkit.log(
            "【情况②】独立附件（无法识别的PDF）暂不支持:",
            item.attachmentFilename,
          );
        }
      }
    }
    if (newIds.length > 0) {
      addTasksToQueueByIds(newIds);
    }
  }
}

/**
 * This function is just an example of dispatcher for Preference UI events.
 * Any operations should be placed in a function to keep this function clear.
 * @param type event type
 * @param data event data
 */
async function onPrefsEvent(type: string, data: { [key: string]: any }) {
  switch (type) {
    case "load":
      registerPrefsScripts(data.window);
      break;
    default:
      return;
  }
}

function onShortcuts(type: string, sourceWin?: Window | null) {
  if (!getPref("enableShortcuts")) {
    return;
  }
  switch (type) {
    case "translate":
      addTasksToQueue(sourceWin);
      break;
    case "showTaskManager":
      showTaskManager(sourceWin);
      break;
    default:
      break;
  }
}

function onTranslate(sourceWin?: Window | null) {
  addTasksToQueue(sourceWin);
}

function onViewTranslationTasks(sourceWin?: Window | null) {
  showTaskManager(sourceWin);
}

// Add your hooks here. For element click, etc.
// Keep in mind hooks only do dispatch. Don't add code that does real jobs in hooks.
// Otherwise the code would be hard to read and maintain.

export default {
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  onLibraryViewLoad,
  onLibraryViewUnload,
  onNotify,
  onPrefsEvent,
  onShortcuts,
  onTranslate,
  onViewTranslationTasks,
};
