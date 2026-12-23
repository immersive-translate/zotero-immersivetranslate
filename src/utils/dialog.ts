import { getString } from "./locale";
import { isWindowAlive } from "./window";

export function attachDialogOverflowGuard(
  dialogData: Record<string, any>,
  getWin: () => Window | undefined,
): void {
  const prevLoadCallback = dialogData.loadCallback;
  dialogData.loadCallback = () => {
    if (typeof prevLoadCallback === "function") {
      prevLoadCallback();
    }
    const win = getWin();
    if (!isWindowAlive(win)) {
      return;
    }
    if (win.document.body) {
      win.document.body.style.overflowY = "auto";
    }
    const measureAndResize = () => {
      if (!isWindowAlive(win)) {
        return;
      }
      const docEl = win.document.documentElement;
      if (!docEl) {
        return;
      }
      const extraWidth = Math.ceil(docEl.scrollWidth - win.innerWidth);
      const extraHeight = Math.ceil(docEl.scrollHeight - win.innerHeight);
      if (extraWidth <= 0 && extraHeight <= 0) {
        return;
      }
      const maxWidth = Math.floor((win.screen?.availWidth || 1280) * 0.85);
      const maxHeight = Math.floor((win.screen?.availHeight || 800) * 0.85);
      const targetWidth = Math.min(
        maxWidth,
        win.outerWidth + (extraWidth > 0 ? extraWidth + 16 : 0),
      );
      const targetHeight = Math.min(
        maxHeight,
        win.outerHeight + (extraHeight > 0 ? extraHeight + 16 : 0),
      );
      win.resizeTo(targetWidth, targetHeight);
    };
    win.requestAnimationFrame(() => {
      if (!isWindowAlive(win)) {
        return;
      }
      win.requestAnimationFrame(measureAndResize);
    });
    win.document
      .querySelectorAll('link[rel="stylesheet"]')
      .forEach((node: Element) => {
        const link = node as HTMLLinkElement;
        if (!link.sheet) {
          link.addEventListener(
            "load",
            () => {
              if (isWindowAlive(win)) {
                win.requestAnimationFrame(measureAndResize);
              }
            },
            { once: true },
          );
        }
      });
  };
}

export function showDialog({
  title,
  message,
}: {
  title: string;
  message?: string;
}) {
  const dialogData: Record<string, any> = {};
  const dialogHelper = new ztoolkit.Dialog(3, 4)
    .addCell(0, 0, {
      tag: "h2",
      properties: {
        innerHTML: title,
      },
      styles: {
        width: "300px",
      },
    })
    .addCell(1, 0, {
      tag: "label",
      namespace: "html",
      properties: {
        innerHTML: message,
      },
      styles: {
        width: "300px",
      },
    })
    .addButton(getString("confirm-yes"), "confirm");
  attachDialogOverflowGuard(dialogData, () => dialogHelper.window);
  dialogHelper.setDialogData(dialogData).open(title, {
    width: 360,
    height: 190,
    centerscreen: true,
    resizable: true,
    fitContent: false,
  });
}
