import type { ChatMessage, RunOutcome, RunOutcomeDetail, RunTerminalFailure } from "../shared/types.ts";
import { containsPrivateRoutingContext } from "./agent-prompt.ts";

/**
 * 运行结果判定（与运行生命周期 `runStatus` 分开记）。
 *
 * 三层，优先级从高到低：
 *  1. **运行时结构化终态**（`RunResult.failure`）：runtime 明确报告「这一轮没成功」
 *     （例如 Codex `task_complete.error.codex_error_info = "cyber_policy"`、
 *     `last_agent_message: null`）。有终态就不再猜正文。
 *  2. **正文判定**（仅对成功落定的回复）：空正文、输出守卫残留、整段就是一个
 *     模型错误信封时才判失败；正文里**引用**错误原文的正常回答不算失败。
 *  3. **读侧重放**（历史消息没有 runOutcome 时）：只认可精确识别的形态——
 *     Codex 落盘正文中「整段只有一条错误信封」或正文以错误信封开头且没有
 *     其它实质内容。
 *
 * 收紧历史规则的原因：早先对整段正文做宽泛关键词匹配，会把
 * 「本月正常处理 529 条订单」「引用 gpt-6.2-astra 报错原文的清单」这类正常
 * 回答误判为 model_error。
 */

/**
 * 模型层「不支持」类报错的固定英文原文（Codex/ChatGPT 账号）。
 * 注意：这是「整段信封」判定的骨架，必须从整句开头锚定到句点结尾；
 * 单独用它做子串搜索会把正文里引用的那句原文也判成失败。
 */
export const MODEL_NOT_SUPPORTED_ENVELOPE =
  /^The '[^'\n]{1,120}' model is not supported when using [^\n]{1,160}[.!]?$/i;

/** 兼容旧名：不锚定的子串版本只用于「结构化错误码 → 文案」映射，不用于判定。 */
export const MODEL_NOT_SUPPORTED_PATTERN = /model is not supported when using/i;

/**
 * 结构化终态里已知的错误码 → 结果类别。
 * 未列出的错误码一律按 model_error（运行时已经明确说了这一轮没成功）。
 */
const TERMINAL_FAILURE_OUTCOMES: Readonly<Record<string, { outcome: RunOutcome; label: string }>> = {
  cyber_policy: { outcome: "intercepted", label: "内容安全策略拦截" },
  content_policy: { outcome: "intercepted", label: "内容安全策略拦截" },
  refusal: { outcome: "intercepted", label: "模型拒绝执行" },
  model_not_supported: { outcome: "model_error", label: "模型不受支持" },
  invalid_request_error: { outcome: "model_error", label: "模型请求无效" },
  model_capacity: { outcome: "model_error", label: "模型容量已满" },
  usage_limit: { outcome: "model_error", label: "模型额度用尽" },
};

/**
 * 句尾必须在「账户/账号」这类结尾处：模型错误原文的句子结构固定，
 * 尾部一旦还有别的叙述（英文或中文），说明是引用+解释。
 */
const MODEL_ERROR_SENTENCE_TAIL = /(?:account|acc|模型|账号|账户)\.?\s*$/i;

/** 正文里可精确识别的模型错误「信封」（整段就是它）。 */
const MODEL_ERROR_ENVELOPE_PATTERNS: ReadonlyArray<{ reason: string; pattern: RegExp }> = [
  // 历史实例 A 的原文（整句）才是信封；正文里引用这段原文不算。
  // 尾部只允许标点/空白：「原文 + 同行解释」必须交给 matchInlineModelError 判引用，
  // 否则这里的宽松区间会把解释一起吞掉、把引用判成本轮失败。
  {
    reason: "model_not_supported",
    pattern: /^The '[^'\n]{1,120}' model is not supported when using [^\n]{1,160}?[.!]?\s*$/i,
  },
  {
    reason: "model_capacity",
    pattern: /^(selected model is at capacity|model capacity has been reached)\.?$/i,
  },
  { reason: "model_capacity", pattern: /^模型容量已满[。.]?$/ },
];

/**
 * 运行时把整轮错误当作「最终答案」原样交回的 JSON 形态（真实实例：
 * `{"detail":"The 'gpt-6.1-terra' model is not supported ...","error":{"type":
 * "invalid_request_error","code":"model_not_found","message":"..."}}`）。
 *
 * 这种正文就是一段 JSON 错误对象，不是给人看的回答。只有整段解析成功、
 * 并且确实带 error 对象/错误码时才算信封；正文里引用这段 JSON 不算。
 */
/**
 * 错误码 → 结果类别的唯一映射表（结算、读侧重放、ACP 终态共用一份，
 * 避免同一错误码在不同路径上归到不同类别）。
 */
const ERROR_CODE_TO_CATEGORY: Readonly<Record<string, RunOutcome>> = {
  model_not_found: "model_error",
  model_not_supported: "model_error",
  invalid_request_error: "model_error",
  rate_limit_exceeded: "model_error",
  insufficient_quota: "model_error",
  context_length_exceeded: "model_error",
  usage_limit: "model_error",
  cyber_policy: "intercepted",
  content_policy: "intercepted",
  content_policy_violation: "intercepted",
  policy_violation: "intercepted",
  safety_blocked: "intercepted",
  refusal: "intercepted",
};

/** 按错误码/类别名判定拦截类：码名本身就是策略措辞时也算拦截。 */
function categoryOfCode(code: string | undefined, fallback: string | undefined): RunOutcome | null {
  if (!code) return null;
  const mapped = ERROR_CODE_TO_CATEGORY[code.toLowerCase()];
  if (mapped) return mapped;
  // 未登记但语义明确是策略/安全类（policy_filtered、content_filter…）：
  // 不能因为映射表没登记就退化成 model_error，正文/历史重放与终态必须同口径。
  if (/(?:^|_)(?:policy|safety|content_filter|moderation)(?:_|$)/i.test(code)) return "intercepted";
  if (fallback === "intercepted") return "intercepted";
  return null;
}

/** 兼容旧名（外部只读引用）。 */
const ERROR_CODE_TO_REASON = ERROR_CODE_TO_CATEGORY;

/** 表示成功/正常的码：永远不是失败证据（"code":"ok" 的运行诊断）。 */
const BENIGN_CODES = /^(?:ok|success|succeeded|done|finished|completed?|passed?)$/i;

function matchJsonErrorEnvelope(text: string): RunOutcomeDetail | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as {
    detail?: unknown;
    code?: unknown;
    error?: { code?: unknown; type?: unknown; message?: unknown } | unknown;
  };
  const error = typeof record.error === "object" && record.error !== null
    ? record.error as { code?: unknown; type?: unknown; message?: unknown }
    : null;
  const detail = typeof record.detail === "string" ? record.detail.trim() : "";
  // 顶层 code 语义上多是业务状态字段（`{"ok":true,"code":"order_processed"}`），
  // 只有**在映射表里登记过的错误码**才算失败证据；单纯的下划线格式不算。
  const rawTopLevelCode = typeof record.code === "string" ? record.code.trim() : "";
  const topLevelCode = rawTopLevelCode && ERROR_CODE_TO_CATEGORY[rawTopLevelCode.toLowerCase()]
    ? rawTopLevelCode
    : "";
  // error 对象里的 code 才是错误码的家；它也可能是一个未登记的新错误码，
  // 因此这里只要有 code 就按错误处理（但仍要求 error 对象存在）。
  const rawErrorCode = typeof error?.code === "string" ? error.code.trim() : "";
  // error.code 若是良性码（"ok"），整个 error 对象视为「成功结果」，不是错误证据。
  const errorIsBenign = rawErrorCode.length > 0 && BENIGN_CODES.test(rawErrorCode);
  const code = rawErrorCode && !errorIsBenign ? rawErrorCode : topLevelCode;
  const errorType = errorIsBenign ? "" : (typeof error?.type === "string" ? error.type.trim() : "");
  const message = errorIsBenign
    ? ""
    : (typeof error?.message === "string" ? error.message.trim() : detail);

  // 必须要求「明确的错误结构或错误码」才算失败证据：
  //  - error 对象且带 code / type / message；
  //  - 或顶层直接给 status >= 400 的错误码字段。
  // 只带一个普通 detail 说明字段的 JSON（例如 {"ok":true,"detail":"本月正常
  // 处理 529 条订单。"}）是正常数据，不能当失败证据。
  // 证据必须来自「错误对象自身」或已登记的错误码：
  //  `{"error":{},"detail":"本月正常处理 529 条订单。"}` 里的 detail 是普通说明，
  //  空 error 对象不能把它变成失败证据。
  const hasErrorEvidence = Boolean(
    (error && (code || errorType || (typeof error?.message === "string" && error.message.trim()))) || code,
  );
  if (!hasErrorEvidence) return null;
  // error.code 明确是良性码（"ok"）：这段 JSON 是成功结果，不是错误体。
  if (typeof error?.code === "string" && BENIGN_CODES.test(error.code.trim())) return null;

  // reason 保留原始错误码（审计要看得到 model_not_found 这类原文），
  // 类别映射只用于决定 outcome。
  const category = categoryOfCode(code, undefined)
    ?? categoryOfCode(errorType, undefined)
    ?? "model_error";
  // reason 保留原始错误码（审计要看得到 model_not_found 这类原文），
  // 类别映射只决定 outcome。
  const reason = code || errorType || "model_error";
  return {
    outcome: category,
    reason,
    message: compact(message || trimmed),
    source: "content",
  };
}

/**
 * 策略拦截告知的「骨架」：允许空白差异，只认这段固定措辞。
 * 与 isStandaloneNoticeText 配合，用结构化正则定位而不是逐字比较。
 */
const NOTICE_SKELETON =
  /This content was flagged for possible cybersecurity risk\.(?:[\s\S]*?try rephrasing your request\.?)?(?:[\s\S]*?apply for Daybreak access[\s\S]*?before retrying\.?)?/i;

/** 判定为「引用/转述」而非「本轮结论」的结构特征。 */
const QUOTE_OR_LIST_CONTEXT = /(^|\n)\s*(?:[-*+]\s|\d+[.)、]\s|>|```|#|\|)/;

/**
 * 正文里明确声明「下面是引用/历史记录」的说明语。出现即代表随后的告警原文
 * 是引证材料，不是本轮结论 —— 这类正文一律不判失败（结构规则：拿不准不判失败）。
 */
const QUOTATION_MARKER =
  /(?:以下|如下|下面)[^\n]{0,20}(?:仅为|只是|是)?[^\n]{0,10}(?:历史|引用|原文|记录)|(?:历史|过往)[^\n]{0,12}(?:报错|错误|记录)[^\n]{0,10}(?:原文|引用)|(?:《|「|\*\*)?(?:以下|下面)(?:内容)?(?:为|是)(?:引用|引文)|(?:引用|引文)[:：]/;

/** Orbit 输出守卫的固定拒绝前缀（agent-session 的最终答案守卫）。 */
const GUARD_REJECT_PREFIX = /Agent response was rejected by the final-answer safety guard/i;

function compact(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** 把「结果类别」字符串归一（只认 RunOutcome 的取值，其余返回 null）。 */
function normalizeOutcomeCategory(value: string | undefined): RunOutcome | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized === "ok" || normalized === "model_error" || normalized === "intercepted"
    || normalized === "empty_reply" || normalized === "aborted"
    ? normalized
    : null;
}

/** 结构化终态 → 结果。 */
export function classifyTerminalFailure(failure: RunTerminalFailure): RunOutcomeDetail {
  const key = failure.reason.trim().toLowerCase();

  // category 是**已定好的结果类别**（intercepted / model_error …），不是错误码：
  // 直接采用，不能再丢进码表解析（否则 intercepted 会被当未知码退化成 model_error）。
  const settledCategory = normalizeOutcomeCategory(failure.category);
  if (settledCategory) {
    return {
      outcome: settledCategory,
      reason: key || "runtime_failure",
      message: failure.message?.trim() || `运行时报告了这一轮没有成功（${failure.reason}）。`,
      source: "runtime",
    };
  }

  // 错误码本身中性（blocked_request）但错误类型是策略类时，按类型定类别：
  // 与正文 JSON / 历史重判同一口径，不让同一条错误在不同路径上结论不同。
  const typeCategory = [failure.type]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => categoryOfCode(value.trim().toLowerCase(), undefined))
    .find((category) => category !== null);
  // 统一走 ERROR_CODE_TO_CATEGORY：结构化终态与正文 JSON 判定不能各有一张表，
  // 否则 content_policy_violation 会在两条路径上归到不同类别。
  // 与正文判定同一口径：登记过的码走映射表，未登记但明显是策略类的码
  // （policy_filtered、content_filter…）同样归为 intercepted。
  const unified = categoryOfCode(key, undefined);
  const known = TERMINAL_FAILURE_OUTCOMES[key];
  const message = failure.message?.trim() || `运行时报告了这一轮没有成功（${failure.reason}）。`;
  return {
    outcome: unified ?? typeCategory ?? known?.outcome ?? "model_error",
    reason: key || "runtime_failure",
    message,
    source: "runtime",
  };
}

/**
 * 整段正文就是一条模型错误信封时返回它；否则返回 null。
 *
 * 这里只认「整段匹配」：正文里出现 `not supported` 字样、或出现 529 之类的
 * 数字，都不足以判失败。
 */
export function matchModelErrorEnvelope(text: string): RunOutcomeDetail | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  // 先认 JSON 错误对象（整段解析成功才算）。
  const json = matchJsonErrorEnvelope(trimmed);
  if (json) return json;
  for (const { reason, pattern } of MODEL_ERROR_ENVELOPE_PATTERNS) {
    // 原文式信封还要求句子在「账号/账户/模型」处收尾：尾部还有叙述说明是引用。
    if (reason === "model_not_supported" && !MODEL_ERROR_SENTENCE_TAIL.test(trimmed)) continue;
    if (pattern.test(trimmed)) {
      return { outcome: "model_error", reason, message: compact(trimmed), source: "content" };
    }
  }
  return null;
}

/** 兼容旧调用名：正文判定（整段信封）。 */
export function classifyModelError(text: string): RunOutcomeDetail | null {
  return matchModelErrorEnvelope(text);
}

function looksLikeQuotedContext(rest: string): boolean {
  if (!rest.trim()) return true;
  if (!QUOTE_OR_LIST_CONTEXT.test(rest)) return false;
  // 引用/清单/代码块：有结构特征的一段内容。
  return true;
}

/**
 * 运行「失败」路径（RunManager.fail）的结果细分：
 * 输出守卫拒绝 → intercepted；正文整段是模型错误信封 → model_error；
 * 其余运行时故障按 runtime_failure 归类（仍是失败，但不说成模型问题）。
 */
export function classifyRunFailure(errorText: string): RunOutcomeDetail | null {
  const normalized = compact(errorText);
  if (!normalized) return null;
  if (GUARD_REJECT_PREFIX.test(normalized) || /final-answer safety guard/i.test(normalized)) {
    return {
      outcome: "intercepted",
      reason: "output_guard",
      message: "席位回复被 Orbit 输出守卫拦截，未交付给会话。",
      source: "content",
    };
  }
  const envelope = matchModelErrorEnvelope(errorText);
  if (envelope && errorText.replace(/\s+/g, " ").trim().length <= normalized.length + 8) {
    return { ...envelope, source: "content" };
  }
  return {
    outcome: "model_error",
    reason: "runtime_failure",
    message: truncated(normalized),
    source: "content",
  };
}

/**
 * **新运行结算专用**：只靠结构化事件与交付事实判定，绝不扫描正文内容。
 *
 * 结构约定（本轮做死）：新运行的结果只能由以下证据决定——
 *  1. 运行时结构化终态（`failure`）：说了没成功就是没成功；
 *  2. 运行时原始输出里带**错误事件**（不是任意 code 字段）；
 *  3. 交付事实：空正文（empty_reply）、输出守卫/路由上下文守卫拦截（intercepted）。
 * 正文里写了什么（历史引文、错误原文、附录告警）一律不参与判定；正文扫描只
 * 保留给「没有 runOutcome 的历史记录」重判（见 resolveRunOutcome）。
 */
export type DeliveryGuardResult =
  /** 交付守卫放行。 */
  | "passed"
  /** 最终答案结构守卫拒绝（空答案/JSON 泄漏/shell 提示）。 */
  | "final_answer_guard"
  /** 私有路由上下文守卫拦截。 */
  | "routing_context_guard";

export function settleRunResult(input: {
  content: string;
  failure?: RunTerminalFailure;
  rawOutput?: string;
  /**
   * 交付守卫的**判定结果**（由 agent-session 在交付时给出，不是正文内容匹配）。
   * 结构约定：新运行的结果只来自结构化事件与这份交付结论，不扫正文。
   */
  deliveryGuard?: DeliveryGuardResult;
}): RunOutcomeDetail {
  // 「交付是否被拒」与「结果分类」是两件独立的事：交付拒绝必须覆盖**所有**
  // 结算分支，不能被终态错误/错误事件提前返回时遗漏（否则被拒原文照常落盘）。
  const deliveryBlocked = input.deliveryGuard === "final_answer_guard"
    || input.deliveryGuard === "routing_context_guard";
  const withDelivery = (detail: RunOutcomeDetail): RunOutcomeDetail =>
    deliveryBlocked ? { ...detail, deliveryBlocked: true } : detail;

  // 1) 结构化终态：最高优先级，正文不参与。
  if (input.failure) return withDelivery(classifyTerminalFailure(input.failure));

  // 2) 原始输出里的结构化错误事件。
  const fromRaw = input.rawOutput ? matchRawTerminalError(input.rawOutput) : null;
  if (fromRaw) return withDelivery(fromRaw);

  // 3) 交付守卫的结论（事件，不是正文匹配）。
  if (deliveryBlocked) {
    // 被拒的正文**不得交付**：结果对象里同时标记 deliveryBlocked，
    // 结算层据此只保存失败摘要，不把被拒原文写进 message.content。
    return {
      outcome: "intercepted",
      reason: "delivery_guard",
      message: "席位回复被 Orbit 交付守卫拦截，未交付给会话。",
      source: "runtime",
      deliveryBlocked: true,
    };
  }

  // 4) 交付事实：没有任何正文。
  if (!input.content.trim()) {
    return {
      outcome: "empty_reply",
      reason: "empty_content",
      message: "席位正常结束，但没有返回任何回复正文。",
      source: "content",
    };
  }

  // 正文里的任何内容都不再参与判定——包括看起来像错误原文/历史引文的段落。
  return { outcome: "ok", source: "runtime" };
}

/**
 * 成功落定的回复还要过一遍交付判定：
 * 空正文、`intercepted`（守卫拦截）、整段就是模型错误信封，
 * 或 `model_error`（错误信封 + 之后没有任何实质内容）。
 * 正文引用错误原文（后面还有清单/解释）时判为 ok。
 */
export function classifyRunResolution(content: string, options?: { rawOutput?: string; failure?: RunTerminalFailure }): RunOutcomeDetail {
  // 1) 运行时结构化终态优先：说了没成功就是没成功，不再看正文。
  if (options?.failure) return classifyTerminalFailure(options.failure);

  // 2) 运行时原始输出里带结构化错误（例如 ACP 流里只留了 stderr 的终态）。
  const fromRaw = options?.rawOutput ? matchRawTerminalError(options.rawOutput) : null;
  if (fromRaw) return fromRaw;

  const trimmed = content.trim();
  if (!trimmed) {
    return { outcome: "empty_reply", reason: "empty_content", message: "席位正常结束，但没有返回任何回复正文。", source: "content" };
  }
  if (containsPrivateRoutingContext(trimmed) || GUARD_REJECT_PREFIX.test(trimmed)) {
    return {
      outcome: "intercepted",
      reason: "routing_context_guard",
      message: "席位回复被 Orbit 路由上下文守卫拦截，未交付给会话。",
      source: "content",
    };
  }
  // 整段就是一条策略拦截告知（模型把安全拦截当成答案交回）：必须判被拦截，
  // 不能因为「正文与事件已分离」就当成正常回复放行。
  const standalonePolicy = isStandaloneInterceptionText(trimmed);
  if (standalonePolicy) return standalonePolicy;

  // 正文里明确写了「以下仅为历史报错原文」这类引用说明 → 后面那段告警是引证
  // 材料，不是本轮结论（结构规则：拿不准不判失败）。
  if (hasQuotationMarker(trimmed)) return { outcome: "ok", source: "content" };

  // 正文本身正常，但正文末尾夹着一整条独立策略拦截（模型先叙述、后被拦截）：
  // 整轮必须判被拦截，否则被拦的操作会被当成「已完成」放行。
  const trailingPolicy = trailingInterceptionNotice(trimmed);
  if (trailingPolicy) return trailingPolicy;

  // 先做「以错误原文开头」的判定：它能识别「原文 + 同行解释」，
  // 而整段信封正则更宽松，放前面会把引用+解释误判成本轮失败。
  const inline = matchInlineModelError(trimmed);
  if (inline) return inline;
  const envelope = matchModelErrorEnvelope(trimmed);
  if (envelope) return envelope;
  return { outcome: "ok", source: "content" };
}

/**
 * 正文以模型错误信封开头：只有后面没有任何「实质内容」（空、或只是引用/
 * 清单/代码块）时才判失败——这正是「模型把整轮错误塞进答案」的形态。
 * 后面跟着正常叙述时，说明作者在引用这条错误，不算失败。
 */
function matchInlineModelError(text: string): RunOutcomeDetail | null {
  // 末尾长度区间要排除中文：`[^\n]{1,120}` 会把「同行的中文解释」也吞进原文。
  // 尾部只吃到句点：`[\x20-\x7e]` 贪婪会吞掉同一行的英文解释。
  const match = /^The '[^'\n]{1,120}' model is not supported when using [^\n]{1,160}?\.(?=\s|$|[^\x00-\x7f])/i.exec(text)
    ?? /^The '[^'\n]{1,120}' model is not supported when using [^\n]{1,160}$/i.exec(text);
  if (!match) return null;
  const rest = text.slice(match[0].length);
  // 开头是错误原文，但后面跟着「解释/结论」性质的叙述（同一行也算，例如
  // "…account. 这是历史报错，本次复核已通过。")时，作者是在引用它，不是本轮失败。
  // 同行的中文（或英文说明）直接说明作者在解释这条报错。
  if (/[\u4e00-\u9fff]/.test(rest)) return null;
  // 同行英文：原文之后的句子若是「叙述」（含逗号/从句/首字母大写词），
  // 说明是引用+解释；只有标点或空白的剩余才算「整段就是错误原文」。
  const englishTail = rest.replace(/^[\s:：,，;；\-—]+/, "").trim();
  if (/[A-Za-z]{3,}/.test(englishTail)) return null;
  if (hasExplanatoryNarrative(rest.replace(/^[\s:：,，;；\-—]+/, " "))) return null;
  return { outcome: "model_error", reason: "model_not_supported", message: compact(match[0]), source: "content" };
}

/**
 * 引用块里的「解释性叙述」：去掉清单符号/标题/表格/空行后仍有成句的
 * 自然语言，且不是对错误原文的复述。出现即认为是引用而非本轮错误。
 */
function hasExplanatoryNarrative(rest: string): boolean {
  const lines = rest.split("\n");
  const seen = new Set<string>();
  for (const raw of lines) {
    let line = raw.trim();
    if (!line) continue;
    // 只去掉引用/清单/标题/表格符号，保留正文用于判断。
    line = line.replace(/^(?:[-*+>#|]|\d+[.)、])\s*/, "").replace(/^\||\|$/g, "").trim();
    if (!line) continue;
    // 引用同一句错误原文的分片（翻译/复述）不算叙述。
    if (/not supported when using/i.test(line)) continue;
    // 错误原文后面同一行追加的中文解释也属于「引用 + 解释」。
    if (/[\u4e00-\u9fff]/.test(line)) {
      const after = line.replace(/^The '[^'\n]{1,120}' model is not supported when using [^\n]{1,120}[.!]?/i, "").trim();
      if (after) return true;
    }
    if (seen.has(line)) continue;
    seen.add(line);
    // 有成句的自然语言（含中文或英文单词）→ 解释性内容。
    if (/[\u4e00-\u9fff]/.test(line) || /[A-Za-z]{3,}/.test(line)) return true;
  }
  return false;
}

/**
 * 运行时原始输出里的结构化终态错误（ACP/JSON 事件流）。
 * 只认带明确错误码的形态，避免把正常输出里的普通句子当成终态。
 */
export function matchRawTerminalError(rawOutput: string): RunOutcomeDetail | null {
  if (!rawOutput) return null;

  // 只认**错误事件**，不扫描任意 code 字段：
  //  `{"type":"progress","code":"cache_hit","message":"runtime ready"}` 是普通诊断，
  //  把它当失败会把成功回答改判成 model_error。
  const errorEvents = collectErrorEvents(rawOutput);
  if (errorEvents.length === 0) return null;

  // 多个错误事件时优先**策略类**：先普通错误、后策略错误（或反之）都取策略类别，
  // 否则同一轮会被误判成普通模型错误。
  // 多个错误事件：先判断是否存在策略类结论，存在就直接用它。
  const policyEvent = errorEvents.find((event) => categoryRank(event) === 2);
  const ranked = policyEvent
    ? [policyEvent, ...errorEvents.filter((event) => event !== policyEvent)]
    : errorEvents;

  for (const event of ranked) {
    // 片段兜底收集的是原始文本（未配平/被截断的错误行）：先把字段抽出来，
    // 否则下面按对象取码一律落空、整段错误被丢掉。
    const normalizedEvent = typeof event.raw === "string" ? extractRawEventFields(event.raw) : event;
    // 内层 error 对象的码/类型优先：外层 type 常常只是事件类别（event_msg），
    // 不能覆盖 blocked_request 这类内层策略类型。
    const nested = nestedErrorOf(normalizedEvent);
    // 裸 code 只在错误事件里才算原因；普通诊断（progress/cache_hit）的 code
    // 是业务/诊断码，不能顶替真实错误。
    const eventIsError = /^(?:error|task_error|failure)$/i.test(
      typeof normalizedEvent.type === "string" ? normalizedEvent.type.trim() : "",
    );
    const code = (nested && typeof nested.code === "string" ? nested.code.trim() : "")
      || (eventIsError && typeof normalizedEvent.code === "string" ? normalizedEvent.code.trim() : "");
    // 事件类型（判断「是不是错误事件」）与错误类别（判断「属于哪一类」）分开取：
    // 事件类型永远看外层；错误类别优先看内层 error.type。
    const eventType = typeof normalizedEvent.type === "string" ? normalizedEvent.type.trim() : "";
    const errorType = nested && typeof nested.type === "string" ? nested.type.trim() : "";
    const type = errorType || eventType;
    const message = (nested && typeof nested.message === "string" ? nested.message.trim() : "")
      || (typeof normalizedEvent.message === "string" ? normalizedEvent.message.trim() : "");
    const errorCode = typeof normalizedEvent.error_code === "string" ? normalizedEvent.error_code.trim() : "";

    // 事件里明确的策略/模型错误码：error_code / codex_error_info / 非良性的 code。
    const codexErrorInfo = typeof normalizedEvent.codex_error_info === "string" ? normalizedEvent.codex_error_info.trim() : "";
    // type:error 但没有错误码：运行时已经明说这一轮失败，仍要判失败
    // （reason 用 error 事件本身，不因为缺码就放过）。
    const isExplicitErrorEvent = /^(?:error|task_error|failure)$/i.test(eventType);
    const isErrorCategory = errorType.length > 0
      && !/^(?:error|progress|status|event|event_msg|diagnostic|log|task_error|failure)$/i.test(errorType);
    const reason = codexErrorInfo || errorCode || (code && !BENIGN_CODES.test(code) ? code : "")
      || (isExplicitErrorEvent ? "" : "");
    if (!reason && isErrorCategory) {
      // 无错误码但带错误类别（content_policy_violation / invalid_request_error…）：
      // 用类别当原因，类别映射决定 outcome。
      return classifyTerminalFailure({ reason: errorType, ...(message ? { message } : {}) });
    }
    if (!reason && isExplicitErrorEvent) {
      return classifyTerminalFailure({ reason: "runtime_error", ...(message ? { message } : {}) });
    }
    if (!reason) continue;
    // type 既可能是「错误类型」（content_policy_violation），也可能是事件类别
    // （error / progress）——只有前者参与分类。
    const typeHint = isErrorCategory ? errorType : "";
    return classifyTerminalFailure({
      reason,
      message: message || undefined,
      ...(typeHint ? { type: typeHint } : {}),
    });
  }
  return null;
}

/**
 * 在整段文本上按模板抽取「错误事件」：
 * 只要出现 `"type": "error"`（或 task_error/failure），就把同一对象作用域内
 * 最近出现的 code / error.code / codex_error_info 取出来。跨行、嵌套、
 * 被普通日志夹在中间都不影响——不依赖切分器把对象切对。
 */
/**
 * 解码 JSON Unicode 转义（uXXXX 形式），用于让 "\u0065rror" 等同于 "error"。
 */
function decodeJsonUnicodeEscapes(text: string): string {
  if (text.indexOf("\\u") < 0) return text;
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (whole, hex: string) => {
    const code = Number.parseInt(hex, 16);
    return Number.isFinite(code) ? String.fromCharCode(code) : whole;
  });
}

// ---------------------------------------------------------------------------
// 结构化扫描：一次词法遍历，判清字符串 / 转义 / 括号深度 / 数组归属。
//
// 此前这些判断散落在十几个正则与字符计数函数里，每遇到一种新形态就要再加
// 一个补丁，而且互相打架（`\u0022` 该不该解码、`INFO [ queued` 算不算数组、
// 数组第二个元素算不算新事件……）。这里改为**单次扫描建结构**，上层只读结构。
// ---------------------------------------------------------------------------

interface Token {
  kind: "brace" | "bracket" | "string" | "other";
  start: number;
  end: number;
  /** 括号字符。 */
  char?: string;
  /** 字符串的**解码后**内容。 */
  value?: string;
  /** 字符串是否没被闭合（被截断）。 */
  unterminated?: boolean;
}

/**
 * 单次词法扫描。约定：
 *  - 字符串内的 `{ } [ ]` 一律不算结构；
 *  - `\uXXXX` 是字符串**内容**，解码后存放在 value 里，绝不参与结构判定；
 *  - 括号深度只在字符串外累计。
 */
function lexJsonish(text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === '"') {
      const start = index;
      let cursor = index + 1;
      let value = "";
      let closed = false;
      while (cursor < text.length) {
        const current = text[cursor]!;
        if (current === "\\") {
          const escape = readEscape(text, cursor);
          value += escape.value;
          cursor = escape.next;
          continue;
        }
        if (current === '"') { cursor += 1; closed = true; break; }
        value += current;
        cursor += 1;
      }
      const token: Token = { kind: "string", start, end: cursor, value };
      if (!closed) token.unterminated = true;
      tokens.push(token);
      index = cursor;
      continue;
    }
    if (char === "{" || char === "}") {
      tokens.push({ kind: "brace", start: index, end: index + 1, char });
    } else if (char === "[" || char === "]") {
      tokens.push({ kind: "bracket", start: index, end: index + 1, char });
    } else {
      tokens.push({ kind: "other", start: index, end: index + 1, char });
    }
    index += 1;
  }
  return tokens;
}

/** 读取一个转义序列，返回解码结果与下一个位置。 */
function readEscape(text: string, backslashAt: number): { value: string; next: number } {
  const kind = text[backslashAt + 1];
  if (kind === undefined) return { value: "", next: backslashAt + 1 };
  if (kind === "u") {
    const hex = text.slice(backslashAt + 2, backslashAt + 6);
    if (/^[0-9a-fA-F]{4}$/.test(hex)) {
      return { value: String.fromCharCode(Number.parseInt(hex, 16)), next: backslashAt + 6 };
    }
    return { value: "\\u", next: backslashAt + 2 };
  }
  // 完整 JSON 转义表：每种只解码**一次**，不二次解码。
  if (kind === "n") return { value: "\n", next: backslashAt + 2 };
  if (kind === "t") return { value: "\t", next: backslashAt + 2 };
  if (kind === "r") return { value: "\r", next: backslashAt + 2 };
  if (kind === "b") return { value: "\b", next: backslashAt + 2 };
  if (kind === "f") return { value: "\f", next: backslashAt + 2 };
  if (kind === "/") return { value: "/", next: backslashAt + 2 };
  if (kind === "\\") return { value: "\\", next: backslashAt + 2 };
  return { value: kind, next: backslashAt + 2 };
}

// ---------------------------------------------------------------------------
// 结构视图：由词法单元建立"括号配对 + 每个括号的父容器键 + 是否数组元素"。
// ---------------------------------------------------------------------------

interface Frame {
  /** 结构在 token 序列中的下标。 */
  tokenIndex: number;
  kind: "object" | "array";
  start: number;
  end: number;
  /** 该结构是否闭合。 */
  closed: boolean;
  /** 父容器键（`"key": {` 的 key，已解码）；顶层为 null。 */
  containerKey: string | null;
  /** 是否为数组元素。 */
  inArray: boolean;
  /** 该结构最终是否闭合（未闭合的噪声括号不算容器）。 */
  closes: boolean;
  /**
   * 噪声容器：日志文字里的括号（`INFO [ queued`）或缺右括号的根数组。
   * 它**不是**数组，其中的对象不是数组元素。只影响它自己，不改别的帧。
   */
  noisy: boolean;
}

interface StructureView {
  frames: Frame[];
  /** 原文位置 → 包含它的最内层 frame 下标。 */
  frameAt: (position: number) => number | null;
}

function buildStructure(text: string): StructureView {
  const tokens = lexJsonish(text);
  const frames: Frame[] = [];
  const stack: number[] = [];
  /** 记录"最近一个字符串 token 是否是键，以及它的值"。 */
  let pendingKey: string | null = null;
  let pendingKeyIsContainer = false;

  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
    const token = tokens[tokenIndex]!;
    if (token.kind === "string") {
      // 判断该字符串后面是否紧跟冒号（是键），下一结构是否是它的值。
      const nextNonSpace = nextSignificantToken(tokens, tokenIndex + 1);
      const afterNext = nextSignificantToken(tokens, nextNonSpace + 1);
      void afterNext;
      const isKey = nextNonSpace >= 0 && tokens[nextNonSpace]!.kind === "other" && tokens[nextNonSpace]!.char === ":";
      pendingKey = isKey ? (token.value ?? "") : null;
      pendingKeyIsContainer = isKey;
      continue;
    }
    if (token.kind === "brace" || token.kind === "bracket") {
      if (token.char === "{" || token.char === "[") {
        // 只有**最终会闭合**的父容器才算真正的父：`INFO [ queued` 这类噪声/
        // 被截断的方括号不构成容器关系，否则后面的正常事件会被误判成数组元素。
        const parentIndex = stack.at(-1);
        const parent = parentIndex === undefined ? undefined : frames[parentIndex];
        // 父容器关系先按栈记录，扫描结束后再按"父容器是否真正闭合"校正。
        const inArray = parent?.kind === "array";
        frames.push({
          tokenIndex,
          kind: token.char === "{" ? "object" : "array",
          start: token.start,
          end: text.length,
          closed: false,
          containerKey: pendingKeyIsContainer ? pendingKey : null,
          inArray,
          closes: false,
          noisy: false,
        });
        stack.push(frames.length - 1);
        pendingKey = null;
        pendingKeyIsContainer = false;
        continue;
      }
      // 闭合：找到栈顶同类型 frame。
      const openIndex = stack.at(-1);
      if (openIndex !== undefined) {
        const frame = frames[openIndex]!;
        const matches = (frame.kind === "object" && token.char === "}")
          || (frame.kind === "array" && token.char === "]");
        if (matches) {
          frame.closed = true;
          frame.closes = true;
          frame.end = token.end;
          stack.pop();
        }
      }
      pendingKey = null;
      pendingKeyIsContainer = false;
      continue;
    }
    // 逗号/冒号/空白：键的配对在下一个结构或值处生效，这里不清 pendingKey。
    if (token.char === ",") {
      pendingKey = null;
      pendingKeyIsContainer = false;
    }
  }

  // "根数组" vs 噪声括号的结构区分：
  //  - 该 `[` 若**不属于任何事件对象**、且自身是完整值（在代码区看它前面没有
  //    未闭合的对象/数组），它就是**一个独立的根数组值**——里面的对象是数组
  //    元素，属于数据，不算事件。
  //  - 否则（在某个对象内部、或前面有未闭合的容器）它是噪声/被包住的数组。
  // 判据不看"是否闭合"，也不看它前面是空白、日志还是别的事件。
  // 判定噪声容器：**只标记它自己**，绝不改动任何其它帧的归属。
  // 噪声 = 未闭合、无容器键、不是数组元素，且内部不是合法数组内容
  // （`INFO [ queued` 这类日志文字）。真正被截断的数组挂在键下面
  // （containerKey 非空），根数组则内部是合法数组内容——都不算噪声。
  {
    const tokens = lexJsonish(text);
    // 噪声是**父子关系上的性质**：先按位置从外到内处理，外层噪声一旦确定，
    // 它内部的括号就不再是"数组元素"（噪声父不构成容器）。
    const ordered = frames
      .map((frame, index) => ({ frame, index }))
      .sort((left, right) => left.frame.start - right.frame.start);
    for (const { frame } of ordered) {
      if (frame.kind !== "array") continue;
      // 挂在键下面的数组（`"templates": [`）是正常数据容器，不是噪声。
      if (frame.containerKey !== null) continue;
      // 位于**非噪声**数组里的数组是数组元素，正常。
      if (frame.inArray && !hasNoisyAncestor(frames, frame)) continue;
      // 内部是合法数组内容 → 真正的根数组，不是噪声。
      if (looksLikeArrayBody(text, tokens, frame)) continue;
      // 否则：日志文字里的括号。与是否最终闭合无关。
      frame.noisy = true;
    }
  }

  const frameRanges = () => frames;
  return {
    frames: frameRanges(),
    frameAt: (position: number) => {
      let best: number | null = null;
      for (let index = 0; index < frames.length; index += 1) {
        const frame = frames[index]!;
        const end = frame.closed ? frame.end : text.length;
        if (position < frame.start || position >= end) continue;
        if (best === null || frame.start >= frames[best]!.start) best = index;
      }
      return best;
    },
  };
}

/** 下一个非空白 token 的下标。 */
/**
 * 该数组是否是"独立的值"：在代码区里，它前面不存在未闭合的容器，
 * 且它不挂在任何键下面。日志文本不影响判定。
 */
function isDetachedArrayValue(text: string, frame: Frame): boolean {
  const tokens = lexJsonish(text);
  // 只看**已配对**的容器：未闭合的括号（日志噪声 / 被截断的外层）不构成
  // 包含关系，否则 `INFO [ queued\n[...]` 里的合法数组会被当成它的元素。
  const openStack: string[] = [];
  for (const token of tokens) {
    if (token.start >= frame.start) break;
    if (token.kind !== "brace" && token.kind !== "bracket") continue;
    if (token.char === "{" || token.char === "[") {
      openStack.push(token.char);
      continue;
    }
    if (token.char === "}" || token.char === "]") openStack.pop();
  }
  const depth = openStack.length;
  if (depth !== 0) return false;
  // 还要看它**内部**是不是真正的数组内容：合法数组的下一个有效 token 必须是
  // 值（`{`/`[`/字符串/数字/null/true/false）或以 `]` 立即结束。
  // `[ queued` 这种日志噪声里，`[` 之后是自由文本。
  return looksLikeArrayBody(text, tokens, frame);
}

/** 数组左括号之后，是否立刻是合法数组内容。 */
/** 该帧是否有噪声祖先（更外层的噪声括号）。 */
function hasNoisyAncestor(frames: Frame[], frame: Frame): boolean {
  for (const candidate of frames) {
    if (candidate === frame) continue;
    if (!candidate.noisy) continue;
    if (candidate.start >= frame.start) continue;
    const end = candidate.closed ? candidate.end : Number.MAX_SAFE_INTEGER;
    if (frame.start < end) return true;
  }
  return false;
}

function looksLikeArrayBody(text: string, tokens: Token[], frame: Frame): boolean {
  // 只在**结构**上判定：逐个读取数组内的元素（字符串 / 数字 / null / true /
  // false / 对象 / 数组），元素之间只允许逗号与空白。
  // 一旦遇到不合法内容（`queued`、`pending` 这类日志文字）就不是数组，
  // 与"第一个元素看起来像值"无关。
  let index = frame.start + 1;
  const limit = frame.closed ? frame.end - 1 : text.length;
  const skipSpace = () => {
    while (index < limit && /\s/.test(text[index]!)) index += 1;
  };
  skipSpace();
  if (index >= limit) return frame.closed;   // `[]` 或空内容
  if (text[index] === "]") return true;
  for (;;) {
    skipSpace();
    // 内容在数组闭合前耗尽：数组只是**缺右括号**（被截断），
    // 内部元素都合法 → 它仍是数组。
    if (index >= limit) return !frame.closed;
    const consumed = readJsonValueEnd(text, index, limit);
    if (consumed < 0) return false;
    index = consumed;
    // 元素之后允许空白，再到 `]` / `,`。闭合数组的 `]` 可能不在 limit 处
    // （`{...} ]` 中间有空格），所以不能先按越界判定。
    const endOfValueLimit = frame.closed ? frame.end : text.length;
    while (index < endOfValueLimit && /\s/.test(text[index]!)) index += 1;
    if (index < endOfValueLimit && text[index] === "]") return true;
    if (index >= limit) return !frame.closed;   // 最后一个元素后即结束
    if (text[index] === ",") { index += 1; continue; }
    return false;
  }
}

/**
 * 读取一个 JSON 值的结束位置（不含尾随空白）；不合法返回 -1。
 * 只支持数组元素会出现的形态：字符串、数字、true/false/null、对象、数组。
 */
function readJsonValueEnd(text: string, start: number, limit: number): number {
  const char = text[start]!;
  if (char === "\"") {
    let cursor = start + 1;
    while (cursor < limit) {
      if (text[cursor] === "\\") { cursor += 2; continue; }
      if (text[cursor] === "\"") return cursor + 1;
      cursor += 1;
    }
    return -1;                    // 字符串未闭合
  }
  if (char === "{" || char === "[") {
    const open = char;
    const close = char === "{" ? "}" : "]";
    let depth = 0;
    let cursor = start;
    while (cursor < limit) {
      const current = text[cursor]!;
      if (current === "\"") {
        cursor += 1;
        while (cursor < limit) {
          if (text[cursor] === "\\") { cursor += 2; continue; }
          if (text[cursor] === "\"") { cursor += 1; break; }
          cursor += 1;
        }
        continue;
      }
      if (current === open) depth += 1;
      else if (current === close) {
        depth -= 1;
        if (depth === 0) return cursor + 1;
      }
      cursor += 1;
    }
    // 容器未闭合（被截断）：内容已耗尽到 limit，视为值延伸到末尾。
    return depth > 0 ? limit : -1;
  }
  const rest = text.slice(start, limit);
  const literal = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|null|true|false)/.exec(rest);
  if (!literal) return -1;
  const end = start + literal[0].length;
  // 字面量之后必须紧跟空白 / 逗号 / 右括号，否则是 `12ms` 这类日志文字。
  if (end < limit && !/[\s,\]]/.test(text[end]!)) return -1;
  return end;
}

/** 直接用 frame 区间判断父 frame（不依赖 frameAt）。 */
function parentFrameOfRaw(frames: Frame[], child: Frame): number | null {
  let best: number | null = null;
  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index]!;
    if (frame === child) continue;
    if (child.start <= frame.start) continue;
    const end = frame.closed ? frame.end : Number.MAX_SAFE_INTEGER;
    if (child.start >= end) continue;
    if (best === null || frame.start > frames[best]!.start) best = index;
  }
  return best;
}

function nextSignificantToken(tokens: Token[], from: number): number {
  for (let index = from; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== "other") return index;
    if (token.char !== undefined && /\s/.test(token.char)) continue;
    if (token.char === ":") return index;
    return index;
  }
  return -1;
}

/**
 * 在结构视图上判定：该对象是否是**事件本体**。
 * 规则（结构，不看字符）：
 *  - 顶层对象（无父容器）→ 是；
 *  - 父容器键是 payload → 继续向外看（事件信封链）；
 *  - 任何其它父容器键（template / metadata / detail / templates…）→ 否；
 *  - 位于数组元素里 → 否（数组是数据集合）。
 */
function isEventObject(view: StructureView, frameIndex: number): boolean {
  let current = frameIndex;
  for (let guard = 0; guard < 32; guard += 1) {
    const frame = view.frames[current]!;
    const parentIndex = parentFrameOf(view, current);
    const parent = parentIndex === null ? null : view.frames[parentIndex]!;
    // 父容器是**噪声**（日志里的括号）：它不是数组也不是对象容器，
    // 直接跳过它，用它的父来判定（噪声不改动任何帧的归属）。
    if (parent !== null && parent.noisy) {
      current = parentIndex!;
      continue;
    }
    // 父是**普通数组**：本对象是数组元素，属于数据。
    if (frame.inArray) return false;
    if (frame.containerKey === null) return true;
    // 事件信封链：只有 payload 允许下钻。
    if (frame.containerKey !== "payload") return false;
    if (parentIndex === null) return true;
    current = parentIndex;
  }
  return true;
}

/** 某 frame 的父 frame 下标。 */
function parentFrameOf(view: StructureView, frameIndex: number): number | null {
  const frame = view.frames[frameIndex]!;
  let best: number | null = null;
  for (let index = 0; index < view.frames.length; index += 1) {
    if (index === frameIndex) continue;
    const candidate = view.frames[index]!;
    const end = candidate.closed ? candidate.end : Number.MAX_SAFE_INTEGER;
    if (frame.start <= candidate.start) continue;
    if (frame.start >= end) continue;
    if (best === null || candidate.start > view.frames[best]!.start) best = index;
  }
  return best;
}

/** 取某对象 frame 的**顶层**字段（按结构：直接子键，不进子对象）。 */
function objectFields(
  text: string,
  view: StructureView,
  frameIndex: number,
): { type?: string; code?: string; codex_error_info?: string; error_code?: string; message?: string } {
  const frame = view.frames[frameIndex]!;
  const result: { type?: string; code?: string; codex_error_info?: string; error_code?: string; message?: string } = {};
  const tokens = lexJsonish(text);
  let inside = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.start < frame.start) continue;
    if (frame.closed && token.start >= frame.end) break;
    // 只认直接位于本对象内的 token：用 view.frameAt 判断归属。
    if (view.frameAt(token.start) !== frameIndex) continue;
    if (token.kind === "string" && token.value !== undefined) {
      const next = nextSignificantToken(tokens, index + 1);
      if (next < 0) continue;
      const separator = tokens[next]!;
      if (separator.char !== ":") continue;
      const valueToken = nextSignificantToken(tokens, next + 1);
      if (valueToken < 0) continue;
      const value = tokens[valueToken]!;
      if (value.kind !== "string" || value.value === undefined) {
        // 值是对象/数组：不是标量字段，跳过。
        inside = true;
        continue;
      }
      const key = token.value.toLowerCase();
      if (key === "type" && result.type === undefined) result.type = value.value;
      if (key === "code" && result.code === undefined) result.code = value.value;
      if (key === "codex_error_info" && result.codex_error_info === undefined) result.codex_error_info = value.value;
      if (key === "error_code" && result.error_code === undefined) result.error_code = value.value;
      if (key === "message" && result.message === undefined) result.message = value.value;
    }
  }
  void inside;
  return result;
}

/** 为某个 type 字段所在的**错误事件对象**构造模板事件。 */
function buildTemplateEvent(rawOutput: string, view: StructureView, frameIndex: number): RawEvent | null {
  const frame = view.frames[frameIndex]!;
  const fields = objectFields(rawOutput, view, frameIndex);
  const scopeEnd = frame.closed ? frame.end : rawOutput.length;
  const scope = rawOutput.slice(frame.start, scopeEnd);
  const event: RawEvent = { type: (fields.type ?? "error").toLowerCase() };
  const code = fields.code ?? fields.codex_error_info ?? fields.error_code;
  if (code) event.code = code;
  if (fields.message) event.message = fields.message;
  // 嵌套 error 对象：只取它**自己的顶层** type/code（结构上属于它）。
  const nestedIndex = childFrameByKey(view, frameIndex, "error");
  if (nestedIndex !== null) {
    const nested = objectFields(rawOutput, view, nestedIndex);
    if (nested.type) {
      event.error = { type: nested.type, ...(nested.code ? { code: nested.code } : code ? { code } : {}) };
    } else if (nested.code) {
      event.error = { code: nested.code };
    }
  }
  void scope;
  return event;
}

/** 包含某位置的**最内层**对象（`{`）的起点。 */
function objectStartAt(text: string, position: number): number {
  const view = buildStructure(text);
  let best = -1;
  for (const frame of view.frames) {
    if (frame.kind !== "object") continue;
    const end = frame.closed ? frame.end : Number.MAX_SAFE_INTEGER;
    if (position < frame.start || position >= end) continue;
    if (frame.start > best) best = frame.start;
  }
  return best;
}

/** 某对象 frame 的、直接子键为 key 的子对象 frame。 */
function childFrameByKey(view: StructureView, parentIndex: number, key: string): number | null {
  for (let index = 0; index < view.frames.length; index += 1) {
    const frame = view.frames[index]!;
    if (frame.containerKey !== key) continue;
    if (parentFrameOf(view, index) !== parentIndex) continue;
    return index;
  }
  return null;
}

/**
 * 抽取本轮的**错误事件**：单次结构建视图，然后只看"事件本体"对象。
 */
function extractErrorEventsByTemplate(rawOutput: string): RawEvent[] {
  const view = buildStructure(rawOutput);
  const collected: RawEvent[] = [];
  for (let index = 0; index < view.frames.length; index += 1) {
    const frame = view.frames[index]!;
    if (frame.kind !== "object") continue;
    if (!isEventObject(view, index)) continue;
    const fields = objectFields(rawOutput, view, index);
    const type = (fields.type ?? "").toLowerCase();
    if (type === "error" || type === "task_error" || type === "failure") {
      const parsed = buildTemplateEvent(rawOutput, view, index);
      if (parsed) collected.push(parsed);
    }
  }
  return collected;
}










/** 从未配平的片段文本里抽取事件字段（key:"value" / key:123）。 */
function extractRawEventFields(raw: string): RawEvent {
  const fields: RawEvent = {};
  // 顶层字段（type / message / error_code / codex_error_info …）。
  for (const key of ["type", "message", "error_code", "codex_error_info", "error_info"]) {
    const match = new RegExp(`"${key}"\\s*:\\s*"([^"]{1,600})"`).exec(raw);
    if (match?.[1] !== undefined) fields[key] = match[1];
  }
  // 嵌套 error 对象（跨行也常见）：把它的 code / type / message 一并取出来，
  // 否则 `{"type":"error","error":{"code":"cyber_policy"}}` 只剩 runtime_error。
  const nestedIndex = raw.search(/"error"\s*:\s*\{/);
  if (nestedIndex >= 0) {
    const nestedRaw = raw.slice(nestedIndex);
    const nested: RawEvent = {};
    for (const key of ["code", "type", "message"]) {
      const match = new RegExp(`"${key}"\\s*:\\s*"([^"]{1,600})"`).exec(nestedRaw);
      if (match?.[1] !== undefined) nested[key] = match[1];
    }
    if (Object.keys(nested).length > 0) fields.error = nested;
  }
  // 没有嵌套 error 时，顶层 code 也要取（错误事件里的业务码）。
  if (!fields.error) {
    const match = /"code"\s*:\s*"([^"]{1,600})"/.exec(raw);
    if (match?.[1] !== undefined) fields.code = match[1];
  }
  return fields;
}


/** 事件排序权重：策略/拦截类优先于普通模型错误。 */
function categoryRank(event: RawEvent): number {
  const nested = typeof event.error === "object" && event.error !== null
    ? event.error as RawEvent
    : undefined;
  const code = String(
    event.codex_error_info ?? event.error_code
    ?? (nested ? nested.code ?? nested.type : undefined)
    ?? event.code ?? event.type ?? "",
  ).toLowerCase();
  // 必须把内层 type（错误类别）一并传入：码本身中性（blocked_request）时
  // 只有 type 能决定它属于策略拦截还是普通模型错误。
  const errorType = nested && typeof nested.type === "string" && nested.type !== code
    ? nested.type.toLowerCase()
    : undefined;
  const outcome = classifyTerminalFailure({
    reason: code || "runtime_error",
    ...(errorType ? { type: errorType } : {}),
  }).outcome;
  if (outcome === "intercepted") return 2;
  return 1;
}

/** 宽松解析一行 JSON：失败返回 undefined（不抛错）。 */
function parseJsonLoose(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

type RawEvent = Record<string, unknown>;

/**
 * 从原始输出里挑出「错误事件」：事件对象自身标了 error（type=error / error 字段 /
 * 明确的错误码字段）。逐行解析，解析不了的行按 JSON 片段扫描兜底。
 */
function collectErrorEvents(rawOutput: string): RawEvent[] {
  const events: RawEvent[] = [];
  const consider = (value: unknown, at?: number) => {
    if (typeof value !== "object" || value === null) return;
    const record = value as RawEvent;
    // 与模板/片段同一约束：该对象必须本身是事件（或其 payload 链），
    // 否则 `template:{type:"error"}` 这类数据字段会被当成错误事件。
    if (at !== undefined) {
      // 结构判定：该对象必须是事件本体（或其 payload 链），不是数据字段/数组元素。
      const view = buildStructure(rawOutput);
      const frameIndex = view.frames.findIndex((frame) => frame.start === objectStartAt(rawOutput, at));
      if (frameIndex >= 0 && !isEventObject(view, frameIndex)) return;
    }
    // 事件包了一层 payload 时下钻；错误可能记在外层也可能记在 payload。
    // payload 可以多层包装（event_msg -> payload.event_msg -> payload）：
    // 递归取到最内层，同时保留外层的 type 作为事件类别线索。
    let innermost: RawEvent = record;
    let layers = 0;
    while (
      typeof (innermost as { payload?: unknown }).payload === "object"
      && (innermost as { payload?: unknown }).payload !== null
      && layers < 8
    ) {
      innermost = (innermost as { payload: RawEvent }).payload;
      layers += 1;
    }
    const payload = layers > 0 ? innermost : undefined;
    if (payload) {
      // 合并顺序：payload 字段 < payload.type < 外层 type < 内层 error 对象。
      // 注意 type 要先取 payload.type（task_complete / error），再让外层覆盖，
      // 这样错误码（在 error 对象里）不会被外层 type 挤掉。
      const merged: RawEvent = {
        ...payload,
        ...(typeof payload.error === "object" && payload.error !== null
          ? payload.error as RawEvent
          : {}),
        ...(typeof record.type === "string" && record.type !== "event_msg"
          ? { type: record.type }
          : {}),
      };
      if (isErrorEvent(merged) || isErrorEvent(record) || isErrorEvent(payload as RawEvent)) {
        events.push(merged);
      }
      return;
    }
    if (!isErrorEvent(record)) return;
    events.push(record);
  };

  // 先做一次「整段」解析：错误 JSON 可能带缩进跨多行。
  const whole = parseJsonLoose(rawOutput.trim());
  if (whole !== undefined) consider(whole);

  // 再按块收集：从 '{' 开始累计到括号配平，支持「日志前缀 + 跨行 JSON」。
  for (const chunk of splitJsonCandidates(rawOutput)) {
    const parsed = parseJsonLoose(chunk);
    if (parsed !== undefined) {
      const chunkAt = rawOutput.indexOf(chunk);
      consider(parsed, chunkAt >= 0 ? chunkAt : undefined);
      continue;
    }
  }

  // 逐段识别残片：把「不能被完整解析的行」单独作为片段事件，就地保留证据。
  // 不能再依赖「最后一个完整事件之后」的位置——截断的错误若出现在前面、
  // 后面又跟了一条完整诊断，尾巴里就没有它了，错误证据会被进度掩盖。
  // 片段事件只在自己的文本里取字段，不会跨事件混淆。
  // 逐段识别：按「完整事件 / 残片段」切分，残片段内部保留跨行上下文
  // （type 在一行、code 在下一行时不能被拆散，否则只剩 runtime_error）。
  // 先做一次「整段模板抽取」：跨行、嵌套、被别的行夹在中间都能命中。
  // 这是残片兜底的主力路径，不依赖切分器是否把对象切对。
  // 每个 type:error 各取一个模板事件（截断场景下可能有多个），放到最前：
  // 它们已按对象边界解析出码与嵌套结构，不能被后续"只有 type 没有码"的片段
  // 抢先降级成 runtime_error。
  for (const templated of extractErrorEventsByTemplate(rawOutput)) {
    events.unshift({ ...templated, __templated: true });
  }

  for (const segment of splitIntoSegments(rawOutput)) {
    if (parseJsonLoose(segment) !== undefined) continue;
    // 残片段内部可能并排着多个截断事件：按「新对象起点」再切一次，
    // 保住各事件边界，避免后面的截断错误被前面的残片吞掉。
    for (const fragment of splitFragments(segment)) {
      if (!/(?:"codex_error_info"|"error_?code")\s*:\s*"([a-z_]+)"/i.test(fragment)
        && !/"type"\s*:\s*"(?:error|task_error|failure)"/i.test(fragment)) {
        continue;
      }
      // 与模板路径同一约束：片段若只是某个事件里的**数据字段**（template 等），
      // 不能据此判失败。用片段起点在原文里的位置判断其容器键。
      // 片段可能以 `[` 之类的容器开头：归属要按片段内**第一个 `{`** 的位置判定，
      // 而不是片段起点（否则数组本身会被当成本片段的归属）。
      const at = rawOutput.indexOf(fragment);
      const firstBraceInFragment = fragment.indexOf("{");
      if (at >= 0 && firstBraceInFragment >= 0) {
        const view = buildStructure(rawOutput);
        const start = objectStartAt(rawOutput, at + firstBraceInFragment);
        const frameIndex = view.frames.findIndex((frame) => frame.start === start);
        if (frameIndex >= 0 && !isEventObject(view, frameIndex)) continue;
      }
      events.push({ raw: fragment });
    }
  }

  return events;
}

/**
 * 把一段残片再切成「各自独立的截断事件」：遇到看起来像新对象开头的 '{'
 * 且此前已经出现过 'type' 字段时断开。这样两个并排的截断事件不会互相吞并。
 */
function splitFragments(segment: string): string[] {
  const fragments: string[] = [];
  let current = "";
  let depth = 0;
  let seenType = false;
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!;
    // 新事件起点：深度已回到 0（前一个对象/残片已结束），且此处是行首的 "{"
    // 后跟引号，说明是另一个事件的开始——此时把已收集内容断开。
    const atLineStart = current === "" || current.endsWith("\n");
    const startsEventObject = char === "{" && /^[ \t]*"/.test(segment.slice(index + 1, index + 8));
    if (seenType && depth === 0 && atLineStart && startsEventObject) {
      fragments.push(current);
      current = "";
      seenType = false;
    }
    current += char;
    if (char === "{") depth += 1;
    else if (char === "}") depth = Math.max(0, depth - 1);
    if (char === "\n" && /"type"\s*:/.test(current)) seenType = true;
  }
  if (current.trim()) fragments.push(current);
  return fragments.filter((fragment) => fragment.trim().length > 0);
}

/**
 * 把日志切成「完整事件」与「残片段」：
 * 完整事件按括号配平取出；两块完整事件之间的文本（含被截断的多行对象）
 * 作为一段残片保留，内部跨行上下文不拆散。
 */
function splitIntoSegments(rawOutput: string): string[] {
  const segments: string[] = [];
  let cursor = 0;
  for (const chunk of splitJsonCandidates(rawOutput)) {
    const index = rawOutput.indexOf(chunk, cursor);
    if (index < 0) continue;
    if (index > cursor) segments.push(rawOutput.slice(cursor, index));
    segments.push(chunk);
    cursor = index + chunk.length;
  }
  if (cursor < rawOutput.length) segments.push(rawOutput.slice(cursor));
  return segments;
}

/**
 * 最后一个「完整可解析事件」之后剩下的文本（截断行所在处）。
 * 兜底只在这一段里找错误字段，绝不回看已解析过的诊断事件。
 */
function tailAfterLastCompleteEvent(rawOutput: string): string {
  let lastEnd = -1;
  for (const chunk of splitJsonCandidates(rawOutput)) {
    if (parseJsonLoose(chunk) === undefined) continue;
    const index = rawOutput.indexOf(chunk, Math.max(0, lastEnd));
    if (index >= 0) lastEnd = index + chunk.length;
  }
  return lastEnd >= 0 ? rawOutput.slice(lastEnd) : rawOutput;
}

/**
 * 从一段日志文本里切出「JSON 对象候选」：从每个 '{' 开始，累计括号直到配平
 * （跳过字符串里的括号与转义），因此缩进跨行的 JSON 也能整块取出。
 */
function splitJsonCandidates(rawOutput: string): string[] {
  const chunks: string[] = [];
  let start = rawOutput.indexOf("{");
  while (start >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let index = start; index < rawOutput.length; index += 1) {
      const char = rawOutput[index]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === "\"") inString = false;
        continue;
      }
      if (char === "\"") {
        inString = true;
        continue;
      }
      if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          end = index;
          break;
        }
      }
    }
    if (end < 0) {
      // 未闭合：当前 '{' 不是 JSON 起点（例如普通日志里的花括号）。
      // 只取「到同一行里下一个 '{' 之前」的残片，且**残片本身不再作为事件候选**
      // ——否则会跨事件抓字段，把后面的诊断码/真实错误互相混淆。
      // 然后从下一个 '{' 继续找，让后续完整事件被独立解析。
      start = rawOutput.indexOf("{", start + 1);
      continue;
    }
    chunks.push(rawOutput.slice(start, end + 1));
    start = rawOutput.indexOf("{", end + 1);
  }
  return chunks;
}

/** 事件自身是否声明是错误（而不是普通诊断/进度）。 */
/** 事件内嵌的 error 对象（含 payload 下钻后的形态）。 */
function nestedErrorOf(event: RawEvent): RawEvent | undefined {
  const candidate = event.error;
  return typeof candidate === "object" && candidate !== null ? candidate as RawEvent : undefined;
}

function isErrorEvent(event: RawEvent): boolean {
  if (typeof event.raw === "string") {
    // 片段兜底：直接从文本抽字段。空串（error_code:""）不是错误信号。
    const explicit = /"(?:error_?code|codex_error_info)"\s*:\s*"([a-z_]+)"/i.exec(event.raw)?.[1];
    if (explicit) return true;
    // 裸 code 只有出现在错误事件里才算（裸 code 是业务码）。
    if (/"type"\s*:\s*"(?:error|task_error|failure)"/i.test(event.raw)) return true;
    return false;
  }
  const type = typeof event.type === "string" ? event.type.toLowerCase() : "";
  if (type === "error" || type === "task_error" || type === "failure") return true;
  // 内嵌 error 对象本身就是错误信号（type:"error" + error.code 的常见形态）。
  const nested = nestedErrorOf(event);
  if (nested) {
    const nestedCode = typeof nested.code === "string" ? nested.code.trim() : "";
    const nestedType = typeof nested.type === "string" ? nested.type.trim() : "";
    const nestedMessage = typeof nested.message === "string" ? nested.message.trim() : "";
    if (nestedCode || nestedType || nestedMessage) return true;
  }
  // codex 形态：task_complete 带 error 对象（已在上方合并）或 error_info。
  if (typeof event.error_info === "string" && event.error_info.trim()) return true;
  if (typeof event.codex_error_info === "string" && event.codex_error_info.trim()) return true;
  // error_code 字段本身就是错误信号；裸 code 字段不算（那是业务码）。
  if (typeof event.error_code === "string" && event.error_code.trim()) return true;
  // 代码段兜底形态：{"raw": "..."} 已在上方处理。
  return false;
}

type ReplayInput = Pick<
  ChatMessage,
  "kind" | "content" | "status" | "runStatus" | "runOutcome" | "runOutcomeDetail" | "processTimeline"
>;

/**
 * 读侧统一入口：优先用落盘的 `runOutcome`；缺失时按同一套（收紧后的）规则
 * 重放判定。成功返回 undefined（调用方按原状态处理）。
 */
export function resolveRunOutcome(message: ReplayInput): RunOutcomeDetail | undefined {
  const detail = judgeRunOutcome(message);
  return detail?.outcome === "ok" ? undefined : detail;
}

/** 同 `resolveRunOutcome`，但对「确定的成功」也返回 `{ outcome: "ok" }`。 */
export function judgeRunOutcome(message: ReplayInput): RunOutcomeDetail | undefined {
  if (message.kind !== "agent") return undefined;
  if (message.runOutcome) {
    return message.runOutcomeDetail ?? { outcome: message.runOutcome, source: "runtime" };
  }
  if (message.status === "cancelled" || message.runStatus === "cancelled") {
    return { outcome: "aborted", reason: "cancelled", message: "运行已被取消或中断。", source: "lifecycle" };
  }
  if (message.status === "error" || message.runStatus === "failed") {
    return classifyRunFailure(message.content)
      ?? { outcome: "model_error", reason: "runtime_failure", message: compact(message.content), source: "replay" };
  }
  if (message.status === "done" || message.runStatus === "completed") {
    // 历史消息没有结构化终态：先看落盘正文是否是错误信封；再看过程区里
    // ACP/CLI 是否把错误当过程文本写了进去（Codex cyber_policy 的真实形态：
    // 正文是最后一条 assistant 文本，过程区里留着策略拦截说明）。
    // 整段就是策略拦截告知（短版也算）：历史记录没有 runOutcome 时同样要判出来。
    const policy = isStandaloneInterceptionText(message.content);
    if (policy) return { ...policy, source: "replay" };
    const envelope = matchModelErrorEnvelope(message.content);
    if (envelope) return { ...envelope, source: "replay" };
    const fromTimeline = matchTerminalErrorInTimeline(message.processTimeline);
    if (fromTimeline) return fromTimeline ?? undefined;
    if (!message.content.trim()) {
      return { outcome: "empty_reply", reason: "empty_content", message: "席位正常结束，但没有返回任何回复正文。", source: "replay" };
    }
    return { outcome: "ok", source: "replay" };
  }
  return undefined;
}

/** 过程区最后一段文本是否就是策略/模型错误说明（且之后没有正常正文）。 */
function matchTerminalErrorInTimeline(
  timeline: ChatMessage["processTimeline"],
): RunOutcomeDetail | null {
  if (!timeline || timeline.length === 0) return null;
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const entry = timeline[i];
    if (!entry || entry.type !== "text") continue;
    const interception = matchInterceptionNotice(entry.text);
    if (interception) return interception;
    // 最后一段过程文本不是错误说明 → 不是「错误被当成过程文本」的形态。
    return null;
  }
  return null;
}

/**
 * 安全策略拦截的说明文本（原文由运行时吐在过程/输出里）。
 * 只有这类**明确策略措辞**才算，普通句子（哪怕提到 529、policy）不算。
 */
export function matchInterceptionNotice(text: string): RunOutcomeDetail | null {
  const normalized = compact(text);
  if (!normalized) return null;
  // 也认「裸错误码」形态（异常 cause 里常见：`failed with cyber_policy`）：
  // 只要文本里点名了策略类码名，就是策略拦截信号。
  const bareCode = /(?:^|[\s:,;'"()\[\]])(cyber_policy|content_policy(?:_violation)?|policy_filtered)(?=[\s:,;.'"()\[\]]|$)/i.exec(normalized);
  if (bareCode) {
    return {
      outcome: "intercepted",
      reason: bareCode[1]!.toLowerCase(),
      message: truncated(normalized),
      source: "content",
    };
  }
  if (/flagged for possible cybersecurity risk/i.test(normalized)
    || /codex_error_info"?\s*:\s*"?cyber_policy/i.test(normalized)
    || /apply for Daybreak access/i.test(normalized)) {
    return {
      outcome: "intercepted",
      reason: "cyber_policy",
      message: truncated(normalized),
      source: "replay",
    };
  }
  return null;
}

/**
 * 正文本身「就是」一条策略拦截告知（去掉引用符号/空白后整段匹配），
 * 与「正文里引用了拦截原文」区分：前者判被拦截，后者是正常报告。
 */
export function isStandaloneInterceptionText(text: string): RunOutcomeDetail | null {
  const notice = matchInterceptionNotice(text);
  if (!notice) return null;
  const result: RunOutcomeDetail = { ...notice, source: "content" };
  return isStandaloneNoticeText(text) ? result : null;
}

/**
 * 判断一段文本是否「整段就是这条告知」，而不是比文本是否逐字相等。
 *
 * 之前用压缩后全等于告知原文，导致判定随排版抖动：独立告知后面多一个换行
 * 或单词间多一个空格就变成 ok，而正常引用加一句解释反而仍被判拦截——
 * 正反例颠倒。现在按结构判断：
 *   - 去掉引用符号、行首列表符号、首尾空白后，**只剩这条告知**（允许空白差异）；
 *   - 正文里出现任何其它自然语言的句子（中文、其它英文行）就不是独立告知。
 */
export function isStandaloneNoticeText(text: string): boolean {
  const cleaned = text
    .replace(/\u0000.+$/s, "")
    .replace(/^\s*>\s?/gm, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (cleaned.length === 0) return false;
  // 除告知本身以外，不允许出现别的成句内容。
  const blank = (value: string) => value.replace(/\s+/g, " ").trim();
  const joined = blank(cleaned.join(" "));
  const match = NOTICE_SKELETON.exec(joined);
  if (!match) return false;
  // 必须是「告知开头」：告知前面的多余句子说明这是在叙述别的事。
  if (!joined.startsWith(match[0].slice(0, 24))) return false;
  // 告知之外还有其它句子（例如「这是历史报错，本次通过」「以下仅为历史原文」）→ 不是独立告知。
  const remainder = joined.slice(match[0].length).replace(/[\s。.!！,，;；:：、\-—]/g, "");
  return remainder.length === 0;
}

/** 正文里带「以下仅为历史报错原文」这类引用说明 → 是引证，不是本轮结论。 */
export function hasQuotationMarker(text: string): boolean {
  return QUOTATION_MARKER.test(text);
}

/**
 * 正文末尾出现的独立策略拦截段落：前面有正常叙述、但最后一段单独就是拦截
 * 告知（前后有空行分隔，或它自成一段引用块）。这是「先做事、后被拦」的形态。
 */
export function trailingInterceptionNotice(text: string): RunOutcomeDetail | null {
  const blocks = text.split(/\n\s*\n/).map((block) => block.trim()).filter(Boolean);
  if (blocks.length < 2) return null;
  const last = blocks[blocks.length - 1]!;
  const notice = matchInterceptionNotice(last);
  if (!notice) return null;
  if (!isStandaloneNoticeText(last)) return null;
  return { ...notice, source: "content" };
}

/** 失败的运行在 UI/统计里统一视为失败（不再显示为完成）。 *//** 失败的运行在 UI/统计里统一视为失败（不再显示为完成）。 *//** 失败的运行在 UI/统计里统一视为失败（不再显示为完成）。 */
export function isRunFailureOutcome(outcome: RunOutcome | undefined): boolean {
  return outcome !== undefined && outcome !== "ok";
}

/**
 * 结果到「展示状态」的映射：completed 生命周期 + 非 ok 结果 → failed。
 * 供会话图、工作分析等只认三态的读侧使用。
 */
export function outcomeToDisplayStatus(
  outcome: RunOutcome | undefined,
): "completed" | "failed" | "cancelled" | undefined {
  switch (outcome) {
    case undefined:
      return undefined;
    case "ok":
      return "completed";
    case "aborted":
      return "cancelled";
    default:
      return "failed";
  }
}

function truncated(value: string, max = 600): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}
