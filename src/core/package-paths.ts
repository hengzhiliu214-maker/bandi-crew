import path from "node:path";
import { fileURLToPath } from "node:url";

export const adapterRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const distributionRoot = path.join(adapterRoot, "dist");
