import { UITool } from "zotero-plugin-toolkit";
import { getString } from "../utils/locale";

const toolbarID = "zotero-tb-imt";

export function removeToolbar(doc: Document) {
  doc.getElementById(toolbarID)?.remove();
}

export function registerToolbar(doc: Document, signal: AbortSignal) {
  removeToolbar(doc);
  const toolbarNode = doc.getElementById("zotero-tb-note-add");
  if (!toolbarNode) return;
  const ui = new UITool();
  const toolbarIcon = `chrome://${addon.data.config.addonRef}/content/icons/icon.svg`;
  const ariaBtn = ui.createElement(doc, "toolbarbutton", {
    id: toolbarID,
    attributes: {
      class: "zotero-tb-button",
      tooltiptext: getString("menuView-tasks"),
      style: `list-style-image: url(${toolbarIcon})`,
    },
    listeners: [
      {
        type: "click",
        listener: () => addon.hooks.onViewTranslationTasks(),
        options: { signal },
      },
    ],
  });
  toolbarNode.after(ariaBtn);
}
