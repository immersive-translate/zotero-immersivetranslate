import { config } from "../package.json";
import {
  DialogHelper,
  VirtualizedTableHelper,
  LargePrefHelper,
} from "zotero-plugin-toolkit";
import hooks from "./hooks";
import { createZToolkit } from "./utils/ztoolkit";
import type { TranslationTaskData } from "./types";

class Addon {
  public data: {
    alive: boolean;
    config: typeof config;
    // Env type, see build.js
    env: "development" | "production";
    ztoolkit: ZToolkit;
    locale?: {
      current: any;
    };
    prefsWindows: Map<Window, { pane: Element; listeners: AbortController }>;
    dialog?: DialogHelper;
    task: {
      data?: LargePrefHelper;
      window?: Window;
      tableHelper?: VirtualizedTableHelper;
      translationTaskList: TranslationTaskData[];
    };
  };
  // Lifecycle hooks
  public hooks: typeof hooks;

  constructor() {
    this.data = {
      alive: true,
      config,
      env: __env__,
      ztoolkit: createZToolkit(),
      prefsWindows: new Map(),
      task: {
        window: undefined,
        tableHelper: undefined,
        translationTaskList: [],
      },
    };
    this.hooks = hooks;
  }
}

export default Addon;
