import { getPref } from "../utils/prefs";
import { engine } from "./oidc/engine";
import type { Lease } from "./oidc/types";
import { addTasksToQueueByIds, shouldSkipAttachment } from "./translate/task";

export interface StartupNotifier {
  finishStartup(restoredLease?: Lease): void;
  stop(): void;
}

export function registerNotifier(): StartupNotifier {
  let starting = true;
  let stopped = false;
  let pending: Set<number | string> | undefined;

  function hasEligiblePdf(item: Zotero.Item): boolean {
    if (item.isRegularItem()) {
      return item.getAttachments(false).some((id) => {
        const attachment = Zotero.Items.get(id);
        return (
          !!attachment &&
          attachment.isPDFAttachment() &&
          !shouldSkipAttachment(attachment)
        );
      });
    }
    const parentId = item.parentItemID;
    if (
      !item.isPDFAttachment() ||
      !item.parentID ||
      !parentId ||
      shouldSkipAttachment(item)
    )
      return false;
    const parent = Zotero.Items.get(parentId);
    return !!parent && parent.isRegularItem();
  }

  function consume(ids: Iterable<number | string>, restoredLease?: Lease) {
    let lease: Lease;
    try {
      const current = engine();
      const { queue, session } = current;
      if (
        !restoredLease &&
        session.status === "NeedsLogin" &&
        session.error === null &&
        current.accountAction === "login"
      ) {
        for (const id of ids) {
          const item = Zotero.Items.get(id);
          if (item && hasEligiblePdf(item)) {
            current.requireReady();
            break;
          }
        }
        return;
      }
      if (queue.restoring) return;
      lease = restoredLease ?? session.capture();
      session.assert(lease);
    } catch {
      // A failed, replaced or signed-out session must not inherit notifications.
      return;
    }

    const newIds: number[] = [];
    for (const id of ids) {
      const item = Zotero.Items.get(id);
      if (
        item &&
        (item.isRegularItem() ||
          (item.isPDFAttachment() &&
            item.parentID &&
            !shouldSkipAttachment(item)))
      ) {
        newIds.push(item.id);
      }
    }
    if (newIds.length) void addTasksToQueueByIds(newIds, lease);
  }

  const notifierID = Zotero.Notifier.registerObserver(
    {
      notify(event: string, type: string, ids: Array<number | string>) {
        if (
          event !== "add" ||
          type !== "item" ||
          stopped ||
          !addon.data.alive ||
          !getPref("autoTranslate")
        )
          return;
        if (starting) {
          // Zotero awaits observers. Keep only IDs and let restoration finish
          // independently of Zotero's item notification/transaction.
          pending ??= new Set();
          for (const id of ids) pending.add(id);
        } else {
          consume(ids);
        }
      },
    },
    ["item"],
  );

  return {
    finishStartup(restoredLease?: Lease) {
      starting = false;
      const ids = pending;
      pending = undefined;
      if (
        ids?.size &&
        restoredLease &&
        !stopped &&
        addon.data.alive &&
        getPref("autoTranslate")
      ) {
        consume(ids, restoredLease);
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      pending = undefined;
      Zotero.Notifier.unregisterObserver(notifierID);
    },
  };
}
