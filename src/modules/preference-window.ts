import { config } from "../../package.json";
import { getString } from "../utils/locale";
import { getPref, setPref } from "../utils/prefs";
import { getLanguages, getLanguageName } from "./language";
import {
  translateModes,
  translateModels,
  dualModeOptions,
  fontFamilyOptions,
  ocrWorkaroundOptions,
  layoutModelOptions,
} from "../config";
import type { Language } from "./language/types";
import {
  bindAccountPane,
  renderAccountPane,
  type AccountAction,
} from "./oidc/account-pane";
import { engine } from "./oidc/engine";
import {
  DEFAULT_SHORTCUTS,
  formatShortcutForDisplay,
  getShortcutFromKeyboardEvent,
  isBareShiftLetterShortcut,
  normalizeShortcutString,
} from "./shortcuts";

type ShortcutInputConfig = {
  inputId: string;
  resetId: string;
  prefKey: "shortcutTranslate" | "shortcutTaskManager";
  otherPrefKey: "shortcutTranslate" | "shortcutTaskManager";
};

let prefsPaneID: string | undefined;

export async function registerPrefs() {
  prefsPaneID = await Zotero.PreferencePanes.register({
    pluginID: addon.data.config.addonID,
    src: rootURI + "content/preferences.xhtml",
    stylesheets: [rootURI + "content/preferences-account.css"],
    label: getString("prefs-title"),
    image: `chrome://${addon.data.config.addonRef}/content/icons/favicon.png`,
  });
  return prefsPaneID;
}

export function registerPrefsScripts(window: Window) {
  if (!addon.data.alive) return;
  const doc = window.document;
  const pane = doc.getElementById("oidc-account");
  const paneID = prefsPaneID;
  if (!pane || !paneID) return;
  const previous = addon.data.prefsWindows.get(window);
  if (previous?.pane === pane) return;
  previous?.listeners.abort();

  const listeners = new AbortController();
  addon.data.prefsWindows.set(window, { pane, listeners });
  const { signal } = listeners;
  bindAccountPane(doc, pane, signal, {
    paneID,
    onEnter: () => {
      try {
        const account = engine();
        account.updatePreferences(window);
        void account.session.refreshProfile();
      } catch {
        renderAccountPane(doc, {
          status: "",
          error: getString("oidc-engine-unavailable"),
        });
      }
    },
    onSearchShow: () => {
      try {
        engine().updatePreferences(window);
      } catch {
        renderAccountPane(doc, {
          status: "",
          error: getString("oidc-engine-unavailable"),
        });
      }
    },
    onExpiry: () => {
      if (!addon.data.alive) return;
      try {
        void engine().session.refreshProfile();
      } catch {
        // The engine can disappear after the membership was rendered.
      }
    },
  });
  window.addEventListener(
    "unload",
    () => {
      listeners.abort();
      if (addon.data.prefsWindows.get(window)?.listeners === listeners) {
        addon.data.prefsWindows.delete(window);
      }
    },
    { once: true, signal },
  );
  buildPrefsPane(doc, signal);
  bindPrefEvents(window, signal);
}

export function disposePrefsScripts() {
  for (const { listeners } of addon.data.prefsWindows.values())
    listeners.abort();
  addon.data.prefsWindows.clear();
}

function buildPrefsPane(doc: Document, signal: AbortSignal) {
  ztoolkit.UI.replaceElement(
    {
      tag: "menulist",
      id: `${config.addonRef}-target-language`,
      attributes: {
        value: getPref("targetLanguage") as string,
        native: "true",
      },
      styles: {
        maxWidth: "250px",
      },
      children: [
        {
          tag: "menupopup",
          children: getLanguages().map((lang) => {
            const nativeLang = getLanguageName(lang, Zotero.locale as Language);
            return {
              tag: "menuitem",
              attributes: {
                label: nativeLang,
                value: lang,
              },
            };
          }),
        },
      ],
      listeners: [
        {
          type: "command",
          options: { signal },
          listener: (e: Event) => {
            ztoolkit.log(e);
            setPref("targetLanguage", (e.target as XUL.MenuList).value);
          },
        },
      ],
    },
    doc.querySelector(`#${config.addonRef}-target-language-placeholder`)!,
  );

  ztoolkit.UI.replaceElement(
    {
      tag: "menulist",
      id: `${config.addonRef}-translate-mode`,
      attributes: {
        value: getPref("translateMode") as string,
        native: "true",
      },
      styles: {
        maxWidth: "250px",
      },
      children: [
        {
          tag: "menupopup",
          children: translateModes.map((item) => {
            return {
              tag: "menuitem",
              attributes: {
                label: getString(item.label),
                value: item.value,
              },
            };
          }),
        },
      ],
      listeners: [
        {
          type: "command",
          options: { signal },
          listener: (e: Event) => {
            ztoolkit.log(e);
            setPref("translateMode", (e.target as XUL.MenuList).value);
          },
        },
      ],
    },
    doc.querySelector(`#${config.addonRef}-translate-mode-placeholder`)!,
  );

  const real_translateModels = translateModels;

  ztoolkit.UI.replaceElement(
    {
      tag: "menulist",
      id: `${config.addonRef}-translate-model`,
      attributes: {
        value: getPref("translateModel") as string,
        native: "true",
      },
      styles: {
        maxWidth: "250px",
      },
      children: [
        {
          tag: "menupopup",
          children: real_translateModels.map((item) => {
            return {
              tag: "menuitem",
              attributes: {
                label: getString(item.label),
                value: item.value,
              },
            };
          }),
        },
      ],
      listeners: [
        {
          type: "command",
          options: { signal },
          listener: (e: Event) => {
            ztoolkit.log(e);
            setPref("translateModel", (e.target as XUL.MenuList).value);
          },
        },
      ],
    },
    doc.querySelector(`#${config.addonRef}-translate-model-placeholder`)!,
  );

  ztoolkit.UI.replaceElement(
    {
      tag: "menulist",
      id: `${config.addonRef}-enable-ocr-workaround`,
      attributes: {
        value: getPref("ocrWorkaround") as string,
        native: "true",
      },
      styles: {
        maxWidth: "250px",
      },
      children: [
        {
          tag: "menupopup",
          children: ocrWorkaroundOptions.map((item) => {
            return {
              tag: "menuitem",
              attributes: {
                label: getString(item.label),
                value: item.value,
              },
            };
          }),
        },
      ],
      listeners: [
        {
          type: "command",
          options: { signal },
          listener: (e: Event) => {
            ztoolkit.log(e);
            setPref("ocrWorkaround", (e.target as XUL.MenuList).value);
          },
        },
      ],
    },
    doc.querySelector(`#${config.addonRef}-enable-ocr-workaround-placeholder`)!,
  );

  ztoolkit.UI.replaceElement(
    {
      tag: "menulist",
      id: `${config.addonRef}-font-family`,
      attributes: {
        value: getPref("primaryFontFamily") as string,
        native: "true",
      },
      styles: {
        maxWidth: "250px",
      },
      children: [
        {
          tag: "menupopup",
          children: fontFamilyOptions.map((item) => {
            return {
              tag: "menuitem",
              attributes: {
                label: getString(item.label),
                value: item.value,
              },
            };
          }),
        },
      ],
      listeners: [
        {
          type: "command",
          options: { signal },
          listener: (e: Event) => {
            ztoolkit.log(e);
            setPref("primaryFontFamily", (e.target as XUL.MenuList).value);
          },
        },
      ],
    },
    doc.querySelector(`#${config.addonRef}-font-family-placeholder`)!,
  );

  ztoolkit.UI.replaceElement(
    {
      tag: "menulist",
      id: `${config.addonRef}-dual-mode`,
      attributes: {
        value: getPref("dualMode") as string,
        native: "true",
      },
      styles: {
        maxWidth: "250px",
      },
      children: [
        {
          tag: "menupopup",
          children: dualModeOptions.map((item) => {
            return {
              tag: "menuitem",
              attributes: {
                label: getString(item.label),
                value: item.value,
              },
            };
          }),
        },
      ],
      listeners: [
        {
          type: "command",
          options: { signal },
          listener: (e: Event) => {
            ztoolkit.log(e);
            setPref("dualMode", (e.target as XUL.MenuList).value);
          },
        },
      ],
    },
    doc.querySelector(`#${config.addonRef}-dual-mode-placeholder`)!,
  );

  ztoolkit.UI.replaceElement(
    {
      tag: "menulist",
      id: `${config.addonRef}-layout-model`,
      attributes: {
        value: getPref("layoutModel") as string,
        native: "true",
      },
      styles: {
        maxWidth: "250px",
      },
      children: [
        {
          tag: "menupopup",
          children: layoutModelOptions.map((item) => {
            return {
              tag: "menuitem",
              attributes: {
                label: getString(item.label),
                value: item.value,
              },
            };
          }),
        },
      ],
      listeners: [
        {
          type: "command",
          options: { signal },
          listener: (e: Event) => {
            ztoolkit.log(e);
            setPref("layoutModel", (e.target as XUL.MenuList).value);
          },
        },
      ],
    },
    doc.querySelector(`#${config.addonRef}-layout-model-placeholder`)!,
  );
}

function bindPrefEvents(window: Window, signal: AbortSignal) {
  const doc = window.document;
  bindShortcutPrefEvents(doc, signal);
  const bind = (action: AccountAction, event: "command" | "click") => {
    doc.getElementById(`oidc-${action}`)?.addEventListener(
      event,
      () => {
        const accountEngine = engine();
        if (accountEngine.accountAction !== action) return;
        if (action === "logout" && !confirmSignOut(window)) return;
        if (!signal.aborted) void accountEngine.performAccountAction(action);
      },
      { signal },
    );
  };
  bind("login", "command");
  bind("cancel", "command");
  bind("logout", "click");
  bind("retry-logout", "click");
}

function confirmSignOut(window: Window): boolean {
  const { prompt } = Services;
  const buttons =
    (prompt.BUTTON_POS_0! * prompt.BUTTON_TITLE_IS_STRING!) |
    (prompt.BUTTON_POS_1! * prompt.BUTTON_TITLE_CANCEL!) |
    prompt.BUTTON_POS_1_DEFAULT!;
  return (
    prompt.confirmEx(
      window as unknown as mozIDOMWindowProxy,
      getString("oidc-account-sign-out-title"),
      getString("oidc-account-sign-out-message"),
      buttons,
      getString("oidc-account-sign-out-confirm"),
      "",
      "",
      "",
      { value: false },
    ) === 0
  );
}

function bindShortcutPrefEvents(doc: Document, signal: AbortSignal) {
  const shortcutInputs: ShortcutInputConfig[] = [
    {
      inputId: `zotero-prefpane-${config.addonRef}-shortcut-translate`,
      resetId: `zotero-prefpane-${config.addonRef}-shortcut-translate-reset`,
      prefKey: "shortcutTranslate",
      otherPrefKey: "shortcutTaskManager",
    },
    {
      inputId: `zotero-prefpane-${config.addonRef}-shortcut-task-manager`,
      resetId: `zotero-prefpane-${config.addonRef}-shortcut-task-manager-reset`,
      prefKey: "shortcutTaskManager",
      otherPrefKey: "shortcutTranslate",
    },
  ];

  shortcutInputs.forEach((shortcutInput) => {
    const input = doc.querySelector<HTMLInputElement>(
      `#${shortcutInput.inputId}`,
    );
    const resetButton = doc.querySelector(`#${shortcutInput.resetId}`);
    if (!input || !resetButton) {
      return;
    }

    input.value = formatShortcutForDisplay(getPref(shortcutInput.prefKey));
    input.placeholder = formatShortcutForDisplay(
      DEFAULT_SHORTCUTS[shortcutInput.prefKey],
    );

    input.addEventListener(
      "keydown",
      (event) => {
        const keyboardEvent = event as KeyboardEvent;
        if (
          keyboardEvent.key === "Backspace" ||
          keyboardEvent.key === "Delete"
        ) {
          return;
        }
        keyboardEvent.preventDefault();
        const shortcutValue = normalizeShortcutFromInputEvent(keyboardEvent);
        if (shortcutValue) {
          input.value = shortcutValue;
          saveShortcutPref(shortcutInput, input);
        }
      },
      { signal },
    );
    input.addEventListener(
      "change",
      () => saveShortcutPref(shortcutInput, input),
      { signal },
    );
    input.addEventListener(
      "input",
      () => saveShortcutPref(shortcutInput, input),
      { signal },
    );
    resetButton.addEventListener(
      "command",
      () => {
        input.value = formatShortcutForDisplay(
          DEFAULT_SHORTCUTS[shortcutInput.prefKey],
        );
        saveShortcutPref(shortcutInput, input);
      },
      { signal },
    );
  });
}

function normalizeShortcutFromInputEvent(event: KeyboardEvent): string {
  return getShortcutFromKeyboardEvent(event);
}

function saveShortcutPref(
  shortcutInput: ShortcutInputConfig,
  input: HTMLInputElement,
) {
  const normalizedValue = normalizeShortcutString(input.value);
  const otherValue = normalizeShortcutString(
    getPref(shortcutInput.otherPrefKey),
  );
  if (normalizedValue !== "" && normalizedValue === otherValue) {
    input.value = formatShortcutForDisplay(getPref(shortcutInput.prefKey));
    setShortcutFeedback(
      input.ownerDocument,
      getString("pref-shortcut-duplicate-error"),
    );
    return;
  }
  if (isBareShiftLetterShortcut(normalizedValue)) {
    input.value = formatShortcutForDisplay(getPref(shortcutInput.prefKey));
    setShortcutFeedback(
      input.ownerDocument,
      getString("pref-shortcut-native-conflict-error"),
    );
    return;
  }
  input.value = formatShortcutForDisplay(normalizedValue);
  setPref(shortcutInput.prefKey, normalizedValue);
  setShortcutFeedback(
    input.ownerDocument,
    getString("pref-shortcut-conflict-guidance"),
  );
}

function setShortcutFeedback(doc: Document | null, message: string) {
  const feedback = doc?.querySelector(
    `#zotero-prefpane-${config.addonRef}-shortcut-feedback`,
  );
  if (feedback) {
    feedback.textContent = message;
  }
}
