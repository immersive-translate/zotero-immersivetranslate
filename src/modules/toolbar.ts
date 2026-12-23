import { UITool } from "zotero-plugin-toolkit";
import { getString } from "../utils/locale";
import { showTaskManager } from "./translate/task-manager";

const TOOLBAR_ANCHOR_ID = "zotero-tb-note-add";
const TOOLBAR_BUTTON_BASE_ID = "zotero-tb-imt";
const TOOLBAR_BUTTON_CLASS = "zotero-tb-imt";

export type LibraryViewLike = {
  loaded?: boolean;
  getElement?: (id: string) => Element | null;
};

function getToolbarAnchor(
  doc: Document,
  libraryView?: LibraryViewLike,
): Element | null {
  if (libraryView) {
    return libraryView.getElement?.(TOOLBAR_ANCHOR_ID) ?? null;
  }
  return doc.getElementById(TOOLBAR_ANCHOR_ID);
}

function getToolbarButtonId(anchor: Element): string {
  const suffix = anchor.id.startsWith(TOOLBAR_ANCHOR_ID)
    ? anchor.id.slice(TOOLBAR_ANCHOR_ID.length)
    : "";
  return `${TOOLBAR_BUTTON_BASE_ID}${suffix}`;
}

export function registerToolbar(doc: Document, libraryView?: LibraryViewLike) {
  const toolbarNode = getToolbarAnchor(doc, libraryView);
  if (!toolbarNode) {
    return;
  }

  const buttonId = getToolbarButtonId(toolbarNode);
  const ui = new UITool();
  const toolbarIcon = `chrome://${addon.data.config.addonRef}/content/icons/icon.svg`;
  const ariaBtn = ui.createElement(doc, "toolbarbutton", {
    id: buttonId,
    removeIfExists: true,
    attributes: {
      class: `zotero-tb-button ${TOOLBAR_BUTTON_CLASS}`,
      tooltiptext: getString("menuView-tasks"),
      style: `list-style-image: url(${toolbarIcon})`,
    },
    listeners: [
      {
        type: "click",
        listener: () => {
          showTaskManager(doc.defaultView);
        },
      },
    ],
  });
  toolbarNode.after(ariaBtn);
}

export function unregisterToolbar(
  doc: Document,
  libraryView?: LibraryViewLike,
) {
  if (libraryView) {
    const toolbarNode = getToolbarAnchor(doc, libraryView);
    if (toolbarNode) {
      doc.getElementById(getToolbarButtonId(toolbarNode))?.remove();
    }
    return;
  }
  doc
    .querySelectorAll(`.${TOOLBAR_BUTTON_CLASS}, #${TOOLBAR_BUTTON_BASE_ID}`)
    .forEach((el: Element) => el.remove());
}
