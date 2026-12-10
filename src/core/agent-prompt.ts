export function sanitizeAgentVisibleReply(content: string): string {
  if (!containsPrivateRoutingContext(content)) {
    return content;
  }

  return "Agent response included internal routing context and was hidden. Please retry the assignment.";
}

/**
 * 该回复是否命中「私有路由上下文」守卫。与 sanitizeAgentVisibleReply 共用同一
 * 判据：判定结果（被拦截）与清洗动作必须出自同一条规则，避免两处漂移。
 */
export function containsPrivateRoutingContext(content: string): boolean {
  return content.replace(/\s+/g, "").toLowerCase().includes("[orbitprivateroutingcontext]");
}
