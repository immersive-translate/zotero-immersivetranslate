import { getString } from "./locale";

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
    if (!win || win.closed) {
      return;
    }
    if (win.document.body) {
      win.document.body.style.overflowY = "auto";
    }
    win.requestAnimationFrame(() => {
      win.requestAnimationFrame(() => {
        if (win.closed) {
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
      });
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
