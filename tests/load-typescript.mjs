import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Production modules, no emitted source tree and no additional test dependency.
const modules = new Map();
export async function sourceModule(name) {
  if (modules.has(name)) return modules.get(name);
  const path = new URL(`../src/modules/oidc/${name}.ts`, import.meta.url);
  const source = await readFile(path, "utf8");
  let output = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  }).outputText;
  for (const match of Array.from(output.matchAll(/from "\.\/([^"/]+)"/g))) {
    output = output.replaceAll(
      match[0],
      `from "${await sourceModule(match[1])}"`,
    );
  }
  if (output.includes('from "oauth4webapi"'))
    output = output.replaceAll(
      'from "oauth4webapi"',
      `from "${import.meta.resolve("oauth4webapi")}"`,
    );
  const url = `data:text/javascript;base64,${Buffer.from(output + `\n//# sourceURL=${fileURLToPath(path)}`).toString("base64")}`;
  modules.set(name, url);
  return url;
}
