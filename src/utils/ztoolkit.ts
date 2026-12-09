import {
  BasicTool,
  ClipboardHelper,
  DialogHelper,
  LargePrefHelper,
  PromptManager,
  UITool,
  VirtualizedTableHelper,
  makeHelperTool,
} from "zotero-plugin-toolkit";
import { isWindowAlive } from "./window";
import { config } from "../../package.json";

export { createZToolkit };

function createZToolkit() {
  return new AddonToolkit();
}

// ZoteroToolkit eagerly installs keyboard/reader listeners on construction.
// Use only the helpers we own, and keep window and shortcut lifetimes explicit.
class AddonToolkit extends BasicTool {
  readonly UI = new UITool(this);
  readonly Clipboard = makeHelperTool(ClipboardHelper, this);
  readonly LargePrefObject = makeHelperTool(LargePrefHelper, this);
  readonly VirtualizedTable = makeHelperTool(VirtualizedTableHelper, this);
  private readonly dialogs = new Set<Window>();
  readonly Dialog = this.createDialogClass();
  private prompt?: PromptManager;

  constructor() {
    super();
    const env = __env__;
    this.basicOptions.log.prefix = `[${config.addonName}]`;
    this.basicOptions.log.disableConsole = env === "production";
    this.UI.basicOptions.ui.enableElementJSONLog = env === "development";
    this.UI.basicOptions.ui.enableElementDOMLog = env === "development";
    this.basicOptions.api.pluginID = config.addonID;
  }

  get Prompt() {
    return (this.prompt ??= new PromptManager(this));
  }

  private createDialogClass(): typeof DialogHelper {
    const dialogs = this.dialogs;
    return makeHelperTool(
      class extends DialogHelper {
        override open(...args: Parameters<DialogHelper["open"]>) {
          super.open(...args);
          const win = this.window;
          dialogs.add(win);
          win.addEventListener("unload", () => dialogs.delete(win), {
            once: true,
          });
          return this;
        }
      },
      this,
    );
  }
  unregisterAll() {
    for (const win of this.dialogs) {
      if (isWindowAlive(win)) win.close();
    }
    this.dialogs.clear();
    this.UI.unregisterAll();
    this.prompt?.unregisterAll();
  }
}
