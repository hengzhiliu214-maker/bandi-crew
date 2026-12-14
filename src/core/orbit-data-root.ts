import os from "node:os";
import { join } from "node:path";

/**
 * Orbit 数据根目录解析。
 *
 * 唯一入口，避免各处各写一份 `join(os.homedir(), ".orbit")`：
 * 隔离实例/测试可用 `ORBIT_DATA_ROOT` 指向临时目录，**绝不写生产数据**。
 */
export function resolveOrbitDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ORBIT_DATA_ROOT?.trim();
  if (override && override.length > 0) return override;
  return join(os.homedir(), ".orbit");
}
