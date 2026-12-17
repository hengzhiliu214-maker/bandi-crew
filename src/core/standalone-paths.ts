import path from "node:path";

// Do not bundle import.meta.url: Bun would embed the builder's checkout path.
export const distributionRoot = path.resolve(path.dirname(process.execPath), "..");
export const adapterRoot = path.join(distributionRoot, "runtime");
