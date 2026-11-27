import { config } from "../../../package.json";

function initTasks() {
  addon.data.task.data = new ztoolkit.LargePrefObject(
    `${config.prefsPrefix}.taskKeys`,
    `${config.prefsPrefix}.task.`,
    "parser",
  );
}


function getTaskKeys(): string[] {
  return addon.data.task.data?.getKeys() || [];
}


function getTaskText(keyName: string): unknown {
  return addon.data.task.data?.getValue(keyName);
}


export { getTaskKeys, getTaskText, initTasks };
