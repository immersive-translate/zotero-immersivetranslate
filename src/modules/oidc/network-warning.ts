import { getPref, setPref } from "../../utils/prefs";
import { getString } from "../../utils/locale";
import { HEALTHCHECK_URL, HEALTHCHECK_URL_TEST } from "../../utils/const";
let showing = false;
export async function warnSlowDownload(signal: AbortSignal): Promise<void> {
  if (showing || signal.aborted || getPref("skipNetworkWarning")) return;
  showing = true;
  try {
    let healthy = false;
    try {
      const response = await fetch(
        addon.data.env === "development"
          ? HEALTHCHECK_URL_TEST
          : HEALTHCHECK_URL,
        {
          credentials: "omit",
          redirect: "error",
          referrerPolicy: "no-referrer",
          signal,
        },
      );
      const data: unknown = await response.json();
      healthy =
        response.status === 434 &&
        (!data ||
          typeof data !== "object" ||
          !("ext1" in data) ||
          data.ext1 !== true);
    } catch {
      /* The advisory does not alter the download or create a retry. */
    }
    if (healthy || signal.aborted) return;
    const data: {
      _lastButtonId?: string;
      unloadLock?: { promise: Promise<void>; resolve: () => void };
    } = {};
    const dialog = new ztoolkit.Dialog(2, 1)
      .addCell(0, 0, {
        tag: "label",
        namespace: "html",
        properties: { textContent: getString("network-slow-message") },
      })
      .addButton(getString("confirm-yes"), "confirm")
      .addButton(getString("network-slow-dont-remind"), "dontRemind")
      .setDialogData(data)
      .open(getString("network-slow-title"));
    addon.data.dialog = dialog;
    await data.unloadLock?.promise;
    if (
      addon.data.alive &&
      !signal.aborted &&
      data._lastButtonId === "dontRemind"
    )
      setPref("skipNetworkWarning", true);
    if (addon.data.dialog === dialog) addon.data.dialog = undefined;
  } finally {
    showing = false;
  }
}
