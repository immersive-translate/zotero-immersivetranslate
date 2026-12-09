import { getString, initLocale } from "./utils/locale";
import {
  disposePrefsScripts,
  registerPrefs,
  registerPrefsScripts,
} from "./modules/preference-window";
import {
  onShortcutKeydown,
  registerReaderShortcuts,
} from "./modules/shortcuts";
import { registerMenu, registerWindowMenu } from "./modules/menu";
import { registerToolbar, removeToolbar } from "./modules/toolbar";
import { registerNotifier, type StartupNotifier } from "./modules/notify";
import { addTasksToQueue } from "./modules/translate/task";
import type { Lease } from "./modules/oidc/types";
import {
  startEngine,
  disposeEngine,
  notifyOidcError,
} from "./modules/oidc/engine";
import { ZoteroOidcProtocol } from "./modules/oidc/protocol";
import {
  closeTaskManager,
  showTaskManager,
} from "./modules/translate/task-manager";
import { initTasks } from "./modules/translate/store";
import { getPref } from "./utils/prefs";
import { removeKnownMenuElements } from "./utils/menu";

const windows = new Map<Window, () => void>();
const unloaded = new WeakSet<Window>();
let ready = false;
let cancelReadinessWait: (() => void) | undefined;
let prefsRegistration: Promise<string> | undefined;
let notifier: StartupNotifier | undefined;
let removeReaderShortcuts: (() => void) | undefined;
let shutdownPromise: Promise<void> | undefined;

function notifyHotReplaced(version: string) {
  try {
    if (typeof Zotero.ProgressWindow !== "function") return;
    const progress = new Zotero.ProgressWindow({ closeOnClick: true });
    const icon =
      typeof rootURI === "string"
        ? `${rootURI}content/icons/favicon@16x16.png`
        : undefined;
    progress.changeHeadline("Immersive Translate", icon);
    progress.addDescription(
      getString("oidc-install-updated", { args: { version } }),
    );
    progress.show();
    progress.startCloseTimer(4000);
  } catch (error) {
    Zotero.logError(
      error instanceof Error
        ? error
        : new Error("Failed to show update notice"),
    );
  }
}

async function onStartup(coldStart: boolean, hotReplacedVersion?: string) {
  const stopped = Zotero.Promise.defer();
  cancelReadinessWait = () => stopped.resolve();
  await Promise.race([
    Promise.all([
      Zotero.initializationPromise,
      Zotero.unlockPromise,
      Zotero.uiReadyPromise,
    ]),
    stopped.promise,
  ]);
  cancelReadinessWait = undefined;
  if (!addon.data.alive) return;

  initLocale();
  initTasks();
  const startupNotifier = (notifier = registerNotifier());
  prefsRegistration = registerPrefs();
  await prefsRegistration;
  if (!addon.data.alive) return;

  removeReaderShortcuts = registerReaderShortcuts();
  ready = true;
  for (const win of Zotero.getMainWindows()) onMainWindowLoad(win);
  if (hotReplacedVersion) notifyHotReplaced(hotReplacedVersion);

  let restoredLease: Lease | undefined;
  try {
    await startEngine(
      (host, configuration) => new ZoteroOidcProtocol(host, configuration),
      coldStart,
      (lease) => {
        restoredLease = lease;
      },
    );
  } catch (error) {
    restoredLease = undefined;
    if (addon.data.alive) notifyOidcError(error);
  } finally {
    startupNotifier.finishStartup(restoredLease);
  }
}

function onMainWindowLoad(win: _ZoteroTypes.MainWindow): void {
  if (
    !ready ||
    !addon.data.alive ||
    win.closed ||
    unloaded.has(win) ||
    windows.has(win)
  )
    return;
  const doc = win.document;
  const href = `${addon.data.config.addonRef}-mainWindow.ftl`;
  const localization = `link[rel="localization"][href="${href}"]`;
  // @ts-ignore This is a moz feature
  win.MozXULElement.insertFTLIfNeeded(href);

  const listeners = new AbortController();
  const cleanup = () => {
    listeners.abort();
    removeKnownMenuElements(doc);
    removeToolbar(doc);
    doc.querySelector(localization)?.remove();
  };
  windows.set(win, cleanup);
  try {
    registerMenu(doc, listeners.signal);
    registerWindowMenu(doc, listeners.signal);
    registerToolbar(doc, listeners.signal);
    win.addEventListener("keydown", onShortcutKeydown, {
      signal: listeners.signal,
    });
  } catch (error) {
    windows.delete(win);
    cleanup();
    throw error;
  }
}

function onMainWindowUnload(win: Window): void {
  unloaded.add(win);
  const cleanup = windows.get(win);
  windows.delete(win);
  cleanup?.();
}

function onShutdown(removePrefs = false): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  addon.data.alive = false;
  cancelReadinessWait?.();

  const clean = async (cleanup: () => unknown) => {
    try {
      await cleanup();
    } catch (error) {
      Zotero.logError(
        error instanceof Error ? error : new Error("Plugin cleanup failed"),
      );
    }
  };
  let engineDrained = false;
  shutdownPromise = Promise.all([
    clean(() => notifier?.stop()),
    clean(async () => {
      await disposeEngine();
      engineDrained = true;
    }),
    clean(() => removeReaderShortcuts?.()),
    clean(closeTaskManager),
    clean(disposePrefsScripts),
    ...Array.from(windows.keys(), (win) =>
      clean(() => onMainWindowUnload(win)),
    ),
    clean(() => ztoolkit.unregisterAll()),
    clean(async () => {
      const id = await prefsRegistration;
      // Zotero unregisters this plugin's panes after native shutdown returns.
      // A startup rollback has no such host notification.
      if (removePrefs && id) Zotero.PreferencePanes.unregister(id);
    }),
  ]).then(() => {
    // UI cleanup is best-effort, but a failed engine drain cannot authorize a hot replacement.
    if (!engineDrained)
      throw new Error("Plugin engine shutdown was not confirmed");
  });
  return shutdownPromise;
}

/**
 * This function is just an example of dispatcher for Preference UI events.
 * Any operations should be placed in a function to keep this function clear.
 * @param type event type
 * @param data event data
 */
async function onPrefsEvent(type: string, data: { [key: string]: any }) {
  if (!addon.data.alive) return;
  switch (type) {
    case "load":
      registerPrefsScripts(data.window);
      break;
    default:
      return;
  }
}

function onShortcuts(type: string) {
  if (!addon.data.alive || !getPref("enableShortcuts")) {
    return;
  }
  switch (type) {
    case "translate":
      addTasksToQueue();
      break;
    case "showTaskManager":
      showTaskManager();
      break;
    default:
      break;
  }
}

function onTranslate() {
  if (addon.data.alive) void addTasksToQueue();
}

function onViewTranslationTasks() {
  if (addon.data.alive) void showTaskManager();
}

// Add your hooks here. For element click, etc.
// Keep in mind hooks only do dispatch. Don't add code that does real jobs in hooks.
// Otherwise the code would be hard to read and maintain.

export default {
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  onPrefsEvent,
  onShortcuts,
  onTranslate,
  onViewTranslationTasks,
};
