/* eslint-disable no-undef */

/**
 * Most of this code is from Zotero team's official Make It Red example[1]
 * or the Zotero 7 documentation[2].
 * [1] https://github.com/zotero/make-it-red
 * [2] https://www.zotero.org/support/dev/zotero_7_for_developers
 */

var activeRun;
var stopping;

var seenLifecycle = false;
var trustedRun = false;
var removeInstallListener;
var pendingStartup;
var installAborted = false;
const restartRequired = "__addonRef__-restart-required";
const drainedInstall = "__addonRef__-drained-install";

function clearStalePendingUninstall(addonId) {
  // Zotero/Gecko about:addons keeps the removed wrapper in
  // <addon-list>.pendingUninstallAddons when reinstalling before closing the
  // Add-ons Manager; disconnecting on close/restart would then delete the newly
  // installed XPI for the same addon ID.
  try {
    const wins = Services.wm?.getEnumerator?.(null);
    if (!wins) return;
    for (const win of wins) {
      const docs = [];
      if (win.document) docs.push(win.document);
      for (const browser of win.document?.querySelectorAll?.("browser") ?? []) {
        if (browser.contentDocument) docs.push(browser.contentDocument);
      }
      for (const doc of docs) {
        const uri = doc.documentURI || "";
        if (!uri.includes("aboutaddons") && !uri.startsWith("about:addons"))
          continue;
        for (const list of doc.querySelectorAll?.("addon-list") ?? []) {
          const target = list.wrappedJSObject || list;
          const pending = target.pendingUninstallAddons;
          if (!pending || typeof pending[Symbol.iterator] !== "function")
            continue;
          for (const entry of Array.from(pending)) {
            if (entry?.id !== addonId) continue;
            pending.delete(entry);
            target.removePendingUninstallBar?.(entry);
          }
        }
      }
    }
  } catch (error) {
    Zotero.logError(error);
  }
}

function restartZotero() {
  if (typeof Zotero.Utilities?.Internal?.quit === "function") {
    Zotero.Utilities.Internal.quit(true);
    return;
  }
  const startup = Services.startup;
  if (startup && typeof startup.quit === "function") {
    startup.quit(startup.eAttemptQuit | startup.eRestart);
  }
}

function requireRestart(notice = "oidc-restart-required") {
  if (Zotero[restartRequired]) return;
  // Shared by bootstrap scopes in this process, not by successive Zotero runs.
  Zotero[restartRequired] = true;
  const l10n = new Localization(["__addonRef__-addon.ftl"], true);
  const message = l10n.formatValueSync(`__addonRef__-${notice}`);
  if (
    notice === "oidc-restart-required" &&
    typeof Services.prompt.confirmEx === "function"
  ) {
    const prompt = Services.prompt;
    const flags =
      prompt.BUTTON_POS_0 * prompt.BUTTON_TITLE_IS_STRING +
      prompt.BUTTON_POS_1 * prompt.BUTTON_TITLE_IS_STRING +
      prompt.BUTTON_POS_0_DEFAULT;
    const restartNow = l10n.formatValueSync("__addonRef__-oidc-restart-now");
    const restartLater = l10n.formatValueSync(
      "__addonRef__-oidc-restart-later",
    );
    const choice = prompt.confirmEx(
      null,
      "Immersive Translate",
      message,
      flags,
      restartNow,
      restartLater,
      null,
      null,
      {},
    );
    if (choice === 0) {
      try {
        restartZotero();
      } catch (error) {
        Zotero.logError(error);
      }
    }
    return;
  }
  Services.prompt.alert(null, "Immersive Translate", message);
}

async function install(data, reason) {
  // Undoing a removal reuses the old scope and has no XPI install transaction.
  if (seenLifecycle || Zotero[restartRequired]) return;
  seenLifecycle = true;

  let AddonManager;
  try {
    ({ AddonManager } = ChromeUtils.importESModule(
      "resource://gre/modules/AddonManager.sys.mjs",
    ));
    const installed = await AddonManager.getAddonByID(data.id);
    if (!installed) {
      requireRestart();
      return;
    }
    if (installed.temporarilyInstalled) {
      // Temporary installs publish their receipt before this scope loads,
      // and the addon itself will not survive a restart.
      requireRestart("oidc-temporary-install-unverified");
      return;
    }
  } catch (error) {
    requireRestart();
    throw error;
  }

  // Zotero 10.0.9 drops the old version before invoking the new install hook,
  // so an update may arrive here as ADDON_INSTALL. The native XPI completion
  // event still carries the actual predecessor, and fires only AFTER Zotero
  // has awaited this hook and startup. Never wait for that event in either.
  function matches(addon) {
    return (
      addon?.id === data.id &&
      addon.version === data.version &&
      addon.getResourceURI().spec === data.rootURI
    );
  }
  function finish() {
    const deferred = pendingStartup;
    pendingStartup = undefined;
    removeInstallListener();
    return deferred;
  }
  function abortInstall(receipt) {
    const handoff = Zotero[drainedInstall]?.deref();
    if (!receipt || (receipt !== handoff && !matches(receipt.addon))) return;
    if (receipt === handoff) delete Zotero[drainedInstall];
    installAborted = true;
    finish();
  }
  const listener = {
    onInstallEnded(receipt, addon) {
      if (!matches(addon)) return;
      clearStalePendingUninstall(data.id);
      // No predecessor is indistinguishable from a fully removed legacy run.
      // Only the exact XPI transaction acknowledged by the outgoing scope can hand off.
      const handoff = Zotero[drainedInstall]?.deref();
      if (handoff === receipt) delete Zotero[drainedInstall];
      trustedRun =
        !!handoff &&
        receipt === handoff &&
        receipt.existingAddon?.id === data.id;
      const deferred = finish();
      if (!trustedRun) requireRestart();
      else if (deferred)
        void startup(deferred.data, deferred.reason, true).catch((error) =>
          Zotero.logError(error),
        );
    },
    onInstallCancelled: abortInstall,
    onInstallFailed: abortInstall,
  };
  removeInstallListener = () => {
    AddonManager.removeInstallListener(listener);
    removeInstallListener = undefined;
  };
  try {
    AddonManager.addInstallListener(listener);
  } catch (error) {
    removeInstallListener = undefined;
    requireRestart();
    throw error;
  }
}

async function startup(data, reason, hotReplaced = false) {
  seenLifecycle = true;
  if (installAborted || Zotero[restartRequired]) return;
  if (removeInstallListener) {
    pendingStartup = { data, reason };
    return;
  }
  const coldStart = reason === APP_STARTUP;
  if (coldStart) trustedRun = true;
  if (!trustedRun) {
    requireRestart();
    return;
  }
  const { rootURI } = data;
  if (stopping) await stopping;
  if (activeRun || installAborted || Zotero[restartRequired]) return;
  const run = { chromeHandle: null, context: null };
  activeRun = run;
  try {
    const aomStartup = Components.classes[
      "@mozilla.org/addons/addon-manager-startup;1"
    ].getService(Components.interfaces.amIAddonManagerStartup);
    const manifestURI = Services.io.newURI(rootURI + "manifest.json");
    run.chromeHandle = aomStartup.registerChrome(manifestURI, [
      ["content", "__addonRef__", rootURI + "content/"],
    ]);
    run.context = createAddonContext(rootURI);
    Services.scriptloader.loadSubScriptWithOptions(
      `${rootURI}content/scripts/__addonRef__.js`,
      { target: run.context, ignoreCache: true },
    );
    if (!run.context.addon)
      throw new Error("Immersive Translate addon did not initialize");

    // Zotero awaits startup while its readiness promises can still be pending.
    // Shutdown invalidates this run, including initialization still in flight.
    void run.context.addon.hooks
      .onStartup(coldStart, hotReplaced ? data.version : undefined)
      .catch(async (error) => {
        if (activeRun !== run) return;
        Zotero.logError(error);
        try {
          await stop(run, true);
        } catch (cleanupError) {
          Zotero.logError(cleanupError);
        }
      });
  } catch (error) {
    await stop(run, true);
    throw error;
  }
}

function createAddonContext(rootURI) {
  /**
   * Global variables for plugin code.
   * The `_globalThis` is the global root variable of the plugin sandbox environment
   * and all child variables assigned to it is globally accessible.
   * See `src/index.ts` for details.
   */
  // Keep every SDK Web API constructor, crypto object and fetch response in one
  // application-owned realm, independent of main-window close/reopen.
  const realm = Services.appShell.hiddenDOMWindow;
  const ctx = {
    rootURI,
    Zotero,
    Services,
    ChromeUtils,
    Components,
    IOUtils,
    PathUtils,
  };
  for (const name of [
    "crypto",
    "CryptoKey",
    "Response",
    "Request",
    "Headers",
    "ReadableStream",
    "URL",
    "URLSearchParams",
    "TextEncoder",
    "TextDecoder",
    "AbortController",
    "AbortSignal",
    "Blob",
    "File",
    "Uint8Array",
    "ArrayBuffer",
    "Date",
  ]) {
    if (!realm[name]) throw new Error("OIDC host API unavailable: " + name);
    ctx[name] = realm[name];
  }
  for (const name of [
    "fetch",
    "atob",
    "btoa",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
  ]) {
    ctx[name] = realm[name].bind(realm);
  }
  ctx.oidcHostPlatform = {
    loginManager: Services.logins,
    createLogin(origin, realmName, username, password) {
      const login = Components.classes[
        "@mozilla.org/login-manager/loginInfo;1"
      ].createInstance(Components.interfaces.nsILoginInfo);
      login.init(origin, null, realmName, username, password, "", "");
      return login;
    },
    createServer() {
      const { HttpServer } = ChromeUtils.importESModule(
        "chrome://remote/content/server/httpd.sys.mjs",
      );
      return new HttpServer();
    },
    createDatabase(path) {
      return new Zotero.DBConnection(path);
    },
    openWindowsPathProbe() {
      if (!Zotero.isWin) return;
      // Gecko 140's nsIFile.isSymlink() always returns false on Windows.
      // Read attributes of the entry itself, not its link target.
      let library;
      try {
        const { ctypes } = ChromeUtils.importESModule(
          "resource://gre/modules/ctypes.sys.mjs",
        );
        library = ctypes.open("Kernel32.dll");
        const attributes = library.declare(
          "GetFileAttributesW",
          ctypes.winapi_abi,
          ctypes.uint32_t,
          ctypes.jschar.ptr,
        );
        return {
          type(path) {
            const flags = attributes(path);
            // js-ctypes captures the calling thread's Win32 error immediately.
            // Only ERROR_FILE_NOT_FOUND proves an absent leaf. ERROR_PATH_NOT_FOUND
            // may mean a previously checked parent is no longer there.
            if (flags === 0xffffffff)
              return ctypes.winLastError === 2 ? "missing" : "uninspectable";
            if (flags & (0x400 | 0x40)) return "uninspectable"; // reparse point or device
            return flags & 0x10 ? "directory" : "regular";
          },
          close() {
            library.close();
          },
        };
      } catch {
        library?.close();
        return undefined;
      }
    },
    isSymlink(path) {
      try {
        return Zotero.File.pathToFile(path).isSymlink();
      } catch (error) {
        if (error.result === Components.results.NS_ERROR_FILE_NOT_FOUND)
          return false;
        throw error;
      }
    },
  };
  ctx._globalThis = ctx;

  return ctx;
}

function onMainWindowLoad({ window }, reason) {
  return activeRun?.context?.addon?.hooks.onMainWindowLoad(window);
}

function onMainWindowUnload({ window }, reason) {
  return activeRun?.context?.addon?.hooks.onMainWindowUnload(window);
}

function shutdown(data, reason) {
  pendingStartup = undefined;
  if (reason === APP_SHUTDOWN) removeInstallListener?.();
  const drained = activeRun
    ? stop(activeRun, false, reason === APP_SHUTDOWN)
    : stopping;
  if (reason !== ADDON_UPGRADE || !trustedRun || !drained) return drained;
  return acknowledgeUpgrade(data, drained);
}

async function acknowledgeUpgrade(data, drained) {
  // getAllInstalls() and onInstallEnded expose the same AddonInstall wrapper
  // in Gecko 140. An interrupted install cannot lend its receipt to a later one.
  async function findReceipt() {
    const { AddonManager } = ChromeUtils.importESModule(
      "resource://gre/modules/AddonManager.sys.mjs",
    );
    const installs = await AddonManager.getAllInstalls();
    const matches = installs.filter(
      (item) =>
        item.state === AddonManager.STATE_INSTALLING &&
        item.addon?.id === data.id &&
        item.existingAddon?.id === data.id &&
        item.existingAddon.version === data.version,
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  // A lookup failure denies handoff but must not detach the drain from shutdown.
  const [receipt] = await Promise.all([
    findReceipt().catch(() => undefined),
    drained,
  ]);
  if (receipt && !Zotero[restartRequired])
    Zotero[drainedInstall] = new WeakRef(receipt);
}

function stop(run, removePrefs = false, appClosing = false) {
  activeRun = null;
  const instance = run.context?.addon;
  stopping = (async () => {
    try {
      await instance?.hooks.onShutdown(removePrefs);
    } catch (error) {
      trustedRun = false;
      if (!appClosing) requireRestart();
      throw error;
    } finally {
      // Never remove the property of a different generation.
      if (instance && Zotero.__addonInstance__ === instance) {
        delete Zotero.__addonInstance__;
      }
      run.chromeHandle?.destruct();
    }
  })().finally(() => {
    stopping = null;
  });
  return stopping;
}

function uninstall(data, reason) {
  pendingStartup = undefined;
  removeInstallListener?.();
}
