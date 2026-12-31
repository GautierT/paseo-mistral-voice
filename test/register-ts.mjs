import { register } from "node:module";

const loaderSource = `
import { access } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as path from "node:path";

export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && !path.extname(specifier) && context.parentURL) {
    const baseDir = path.dirname(fileURLToPath(context.parentURL));
    const candidate = path.resolve(baseDir, specifier + ".ts");
    try {
      await access(candidate);
      return { url: pathToFileURL(candidate).href, shortCircuit: true };
    } catch {}
  }
  return nextResolve(specifier, context);
}
`;

register(`data:text/javascript;base64,${Buffer.from(loaderSource).toString("base64")}`);
