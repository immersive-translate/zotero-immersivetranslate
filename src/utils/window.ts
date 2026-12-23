export {
  isWindowAlive,
  findReaderForWindow,
  resolveMainWindow,
  resolveDedupeWindow,
};

function isObjectAlive(obj: unknown): boolean {
  return Boolean(obj) && !Components.utils.isDeadWrapper(obj);
}

function unwaiveWindow(win: Window): Window {
  try {
    return ((Components.utils as any).unwaiveXrays?.(win) as Window) ?? win;
  } catch {
    return win;
  }
}

/**
 * Check if the window is alive.
 * Useful to prevent opening duplicate windows.
 * @param win
 */
function isWindowAlive(win?: Window | null): win is Window {
  return win != null && !Components.utils.isDeadWrapper(win) && !win.closed;
}

function collectAncestorWindows(sourceWin?: Window | null): Set<Window> {
  const ancestors = new Set<Window>();
  if (!isWindowAlive(sourceWin)) {
    return ancestors;
  }

  let current: Window | null | undefined = unwaiveWindow(sourceWin);
  while (isWindowAlive(current) && !ancestors.has(current)) {
    ancestors.add(current);
    const parentWin: Window | null = current.parent
      ? unwaiveWindow(current.parent)
      : null;
    if (isWindowAlive(parentWin) && parentWin !== current) {
      current = parentWin;
      continue;
    }
    break;
  }
  return ancestors;
}

function findReaderForWindow(sourceWin?: Window | null): any | null {
  const ancestors = collectAncestorWindows(sourceWin);
  if (ancestors.size === 0) {
    return null;
  }

  const readers = (Zotero.Reader as any)?._readers as any[] | undefined;
  if (!Array.isArray(readers)) {
    return null;
  }

  const matchesWindow = (candidate: unknown): boolean => {
    if (!isObjectAlive(candidate)) {
      return false;
    }
    const unwaived = unwaiveWindow(candidate as Window);
    return ancestors.has(unwaived);
  };

  for (const reader of readers) {
    if (!isObjectAlive(reader)) {
      continue;
    }
    if (matchesWindow(reader._iframeWindow)) {
      return reader;
    }
    const internalReader = reader._internalReader;
    if (isObjectAlive(internalReader)) {
      const primaryView = internalReader._primaryView;
      if (
        isObjectAlive(primaryView) &&
        matchesWindow(primaryView._iframeWindow)
      ) {
        return reader;
      }
    }
    if (matchesWindow(reader._window)) {
      return reader;
    }
  }
  return null;
}

/**
 * Resolve the host Zotero main window for a triggering window or nested reader iframe.
 */
function resolveMainWindow(
  sourceWin?: Window | null,
): _ZoteroTypes.MainWindow | null {
  if (!isWindowAlive(sourceWin)) {
    return null;
  }

  let current: Window | null | undefined = unwaiveWindow(sourceWin);
  const visited = new Set<Window>();
  while (isWindowAlive(current) && !visited.has(current)) {
    visited.add(current);
    if ((current as any).ZoteroPane) {
      return current as _ZoteroTypes.MainWindow;
    }

    const topChrome = (current as any).browsingContext?.topChromeWindow as
      | Window
      | undefined;
    if (isWindowAlive(topChrome)) {
      const nextWin = unwaiveWindow(topChrome);
      if (nextWin !== current) {
        current = nextWin;
        continue;
      }
    }

    const chromeHost = (current as any).docShell?.chromeEventHandler
      ?.ownerDocument?.defaultView as Window | undefined;
    if (isWindowAlive(chromeHost)) {
      const nextWin = unwaiveWindow(chromeHost);
      if (nextWin !== current) {
        current = nextWin;
        continue;
      }
    }

    if (isWindowAlive(current.parent)) {
      const nextWin = unwaiveWindow(current.parent);
      if (nextWin !== current) {
        current = nextWin;
        continue;
      }
    }
    break;
  }

  const reader = findReaderForWindow(sourceWin);
  const readerWin = reader?._window as _ZoteroTypes.MainWindow | undefined;
  if (isWindowAlive(readerWin)) {
    const unwaivedReaderWin = unwaiveWindow(
      readerWin,
    ) as _ZoteroTypes.MainWindow;
    if ((unwaivedReaderWin as any).ZoteroPane) {
      return unwaivedReaderWin;
    }
  }

  return null;
}

/**
 * Resolve a stable top-level window key for shortcut deduplication across nested reader iframes,
 * including Zotero 7–10 standalone reader windows without ZoteroPane.
 */
function resolveDedupeWindow(sourceWin?: Window | null): Window | null {
  const mainWin = resolveMainWindow(sourceWin);
  if (mainWin) {
    return mainWin;
  }
  const reader = findReaderForWindow(sourceWin);
  if (isWindowAlive(reader?._window)) {
    return unwaiveWindow(reader._window);
  }
  if (!isWindowAlive(sourceWin)) {
    return null;
  }
  const unwaived = unwaiveWindow(sourceWin);
  const topChrome = (unwaived as any).browsingContext?.topChromeWindow as
    | Window
    | undefined;
  if (isWindowAlive(topChrome)) {
    return unwaiveWindow(topChrome);
  }
  const chromeHost = (unwaived as any).docShell?.chromeEventHandler
    ?.ownerDocument?.defaultView as Window | undefined;
  return isWindowAlive(chromeHost) ? unwaiveWindow(chromeHost) : unwaived;
}
