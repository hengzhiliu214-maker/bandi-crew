/**
 * 正文副本清洗的公共实现。
 *
 * 原则：判定与替换发生在**字段真实值**层，而不是对已 `JSON.stringify` 的
 * 序列化字节做无界猜层。
 *
 * - 对象/数组：递归走到每个字符串叶子，在真实 JS 字符串值上清洗后再序列化。
 * - 合法 JSON 字符串（如嵌套 `JSON.stringify({ copy })` 或纯字符串 JSON）：
 *   解析成结构递归清洗；有改动才重新序列化，无改动原样保留字节。
 * - 叶子字符串：
 *   - 第 0 层匹配正文明文（短正文要求真实词边界，且不被紧跟的 `\uXXXX` 拼成同一词）；
 *   - 第 1..MAX_INLINE_DECODE_LAYERS 层只匹配**确实经过编码**的副本（原文片段 !== body），
 *     避免把 `C:\test` 这类字面反斜线+t 过度解码成 tab 边界（B51.2），同时限制内联解码深度
 *     以杜绝级联 `\u005cu005c...` 退化为 O(N²)（B51.11）。
 */

/** JSON 单字符转义到实际字符的映射。 */
const JSON_SHORT_ESCAPES: Record<string, string> = {
  n: "\n", t: "\t", r: "\r", b: "\b", f: "\f",
  '"': '"', "\\": "\\", "/": "/",
};

/**
 * 叶子字符串内联转义解码的最大层数。
 * 嵌套 JSON 对象/数组由 `JSON.parse` 逐层剥离，不占此深度；
 * 真实的多层字符串转义（每层反斜线翻倍）到 12 层已放大 4096 倍，
 * 设上限可防止级联 `\u005cu005c...` 退化为 O(N²) 时间与内存（B51.11）。
 */
const MAX_INLINE_DECODE_LAYERS = 12;

/** 默认整段替换长度阈值。 */
const DEFAULT_WHOLE_BODY_MIN_LENGTH = 8;

/** 在 start 处尝试解一个转义序列，返回 [解出的字符, 消耗的原文长度]；不是转义返回 null。 */
function readEscape(text: string, start: number): [string, number] | null {
  if (text[start] !== "\\" || start + 1 >= text.length) return null;
  const next = text[start + 1]!;
  const short = JSON_SHORT_ESCAPES[next];
  if (short !== undefined) return [short, 2];
  // \uXXXX（含代理对：两个 \uXXXX 合起来是一个字符）
  if (next === "u" && start + 5 < text.length + 1) {
    const hex = text.slice(start + 2, start + 6);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
    const code = Number.parseInt(hex, 16);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = text.slice(start + 6, start + 12);
      if (/^\\u[0-9a-fA-F]{4}$/.test(low)) {
        const lowCode = Number.parseInt(low.slice(2), 16);
        if (lowCode >= 0xdc00 && lowCode <= 0xdfff) {
          return [String.fromCharCode(code, lowCode), 12];
        }
      }
    }
    return [String.fromCharCode(code), 6];
  }
  return null;
}

/**
 * 解一层 JSON 转义。
 * 返回解码视图，以及 `localStarts[i]`：解码视图第 i 个字符对应本层视图的起点。
 * 无法再解码返回 null。单次扫描，O(n)。
 */
function decodeLayer(
  text: string,
): { view: string; localStarts: number[] } | null {
  let view = "";
  const localStarts: number[] = [];
  let changed = false;
  for (let index = 0; index < text.length;) {
    const escape = readEscape(text, index);
    if (escape !== null) {
      const [char, consumed] = escape;
      // 一个转义可能产出多个 UTF-16 单元（代理对），逐个登记同一起点。
      for (let unit = 0; unit < char.length; unit += 1) {
        localStarts.push(index);
      }
      view += char;
      index += consumed;
      changed = true;
      continue;
    }
    view += text[index]!;
    localStarts.push(index);
    index += 1;
  }
  if (!changed) return null;
  localStarts.push(text.length);
  return { view, localStarts };
}

/** 去掉重复与完全被包含的区间，按起点升序。 */
function dedupeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].sort((left, right) => left[0] - right[0] || right[1] - left[1]);
  const out: Array<[number, number]> = [];
  for (const range of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && range[0] >= last[0] && range[1] <= last[1]) continue;
    out.push(range);
  }
  return out;
}

/**
 * 边界字符集：**清洗与残留判定必须共用同一份定义**。
 * 反斜线也算边界：字段里的换行/引号可能是 `\n`、`\"` 这类转义序列或路径分隔。
 */
export function isBoundary(char: string): boolean {
  return char === "" || char === "\\" || /[\s\n,.;:!?'"()\[\]{}<>|—－]/.test(char);
}

/** 判断文本是否为合法 JSON 对象或数组文本；不是返回 null。 */
function tryParseJsonContainer(text: string): Record<string, unknown> | unknown[] | null {
  const trimmed = text.trim();
  const isObject = trimmed.startsWith("{") && trimmed.endsWith("}");
  const isArray = trimmed.startsWith("[") && trimmed.endsWith("]");
  if (!isObject && !isArray) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as Record<string, unknown> | unknown[];
    }
    return null;
  } catch {
    return null;
  }
}

/** 判断片段本身是否形如 JSON 容器文本（如完整 JSON 事件正文）。 */
function isJsonContainerText(text: string): boolean {
  const trimmed = text.trim();
  return (trimmed.startsWith("{") && trimmed.endsWith("}"))
    || (trimmed.startsWith("[") && trimmed.endsWith("]"));
}

type DecodedLayer = {
  view: string;
  /** null 表示恒等映射（第 0 层：index => index）。 */
  starts: number[] | null;
};

/** 逐层解码叶子字符串，最多解 MAX_INLINE_DECODE_LAYERS 层。 */
function buildDecodeLayers(text: string): DecodedLayer[] {
  const layers: DecodedLayer[] = [{ view: text, starts: null }];
  let currentView = text;
  let currentStarts: number[] | null = null;
  for (let depth = 0; depth < MAX_INLINE_DECODE_LAYERS; depth += 1) {
    const next = decodeLayer(currentView);
    if (next === null) break;
    let mappedStarts: number[];
    if (currentStarts === null) {
      mappedStarts = next.localStarts;
    } else {
      mappedStarts = new Array<number>(next.localStarts.length);
      for (let i = 0; i < next.localStarts.length; i += 1) {
        mappedStarts[i] = currentStarts[next.localStarts[i]!] ?? text.length;
      }
    }
    layers.push({ view: next.view, starts: mappedStarts });
    currentView = next.view;
    currentStarts = mappedStarts;
  }
  return layers;
}

/** 按原文区间一次性替换为占位符。 */
function applyReplacements(
  text: string,
  hits: Array<[number, number]>,
  placeholder: string,
): string {
  if (hits.length === 0) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (const [from, to] of hits) {
    if (from < cursor) continue;
    parts.push(text.slice(cursor, from), placeholder);
    cursor = to;
  }
  parts.push(text.slice(cursor));
  return parts.join("");
}

/** 在叶子字符串（无外层 JSON 序列化包装）上按单条正文清洗。 */
function redactLeafString(
  text: string,
  body: string,
  placeholder: string,
  minWholeLength: number,
): string {
  if (!body || !text) return text;

  // 快路径：不含反斜线时无需解码，零位置表分配（B44.9）。
  if (!text.includes("\\")) {
    if (body.length >= minWholeLength) {
      return text.includes(body) ? text.split(body).join(placeholder) : text;
    }
    const hits: Array<[number, number]> = [];
    let at = text.indexOf(body);
    while (at >= 0) {
      const end = at + body.length;
      const before = at === 0 ? "" : text[at - 1]!;
      const after = end >= text.length ? "" : text[end]!;
      if (isBoundary(before) && isBoundary(after)) {
        hits.push([at, end]);
        at = text.indexOf(body, end);
      } else {
        // 被边界拒绝时只步进 1，防止跳过重叠的合法整词命中（B51.9）。
        at = text.indexOf(body, at + 1);
      }
    }
    return applyReplacements(text, hits, placeholder);
  }

  const layers = buildDecodeLayers(text);

  if (body.length >= minWholeLength) {
    const collected: Array<[number, number]> = [];
    for (const layer of layers) {
      let at = layer.view.indexOf(body);
      while (at >= 0) {
        const start = layer.starts ? (layer.starts[at] ?? text.length) : at;
        const end = layer.starts ? (layer.starts[at + body.length] ?? text.length) : at + body.length;
        if (end > start) collected.push([start, end]);
        at = layer.view.indexOf(body, at + body.length);
      }
    }
    return applyReplacements(text, dedupeRanges(collected), placeholder);
  }

  // 短正文（< minWholeLength）：
  // - 第 0 层：匹配正文明文，要求本层词边界，且若紧跟 `\` 则在最终视图确认不是 `\uXXXX` 拼词（B47.1~B47.3）；
  // - 第 1..L 层：只接受确实经过编码的副本（原文片段 !== body），防止把 `C:\test` 的 `\t` 解成 tab 边界（B51.2），
  //   同样要求本层词边界且不被后续 `\uXXXX` 拼词（B47.4~B47.6），并保留紧邻引号的终点（B51.8）。
  const finalLayer = layers[layers.length - 1]!;
  const finalIndexOf = new Map<number, number>();
  if (finalLayer.starts === null) {
    for (let i = 0; i <= finalLayer.view.length; i += 1) finalIndexOf.set(i, i);
  } else {
    for (let i = 0; i < finalLayer.starts.length; i += 1) {
      const source = finalLayer.starts[i]!;
      if (!finalIndexOf.has(source)) finalIndexOf.set(source, i);
    }
  }

  const collected: Array<[number, number]> = [];
  for (let layerIndex = 0; layerIndex < layers.length; layerIndex += 1) {
    const layer = layers[layerIndex]!;
    let at = layer.view.indexOf(body);
    while (at >= 0) {
      const end = at + body.length;
      const startSource = layer.starts ? layer.starts[at] : at;
      const endSource = layer.starts ? layer.starts[end] : end;
      let accepted = false;
      if (startSource !== undefined && endSource !== undefined && endSource > startSource) {
        const isEncodedCopy = layerIndex === 0 || text.slice(startSource, endSource) !== body;
        if (isEncodedCopy) {
          const before = at === 0 ? "" : layer.view[at - 1]!;
          const after = end >= layer.view.length ? "" : layer.view[end]!;
          if (isBoundary(before) && isBoundary(after)) {
            let splitNormalWord = false;
            if (after === "\\") {
              const endFinal = finalIndexOf.get(endSource);
              if (endFinal !== undefined && !isBoundary(finalLayer.view[endFinal] ?? "")) {
                splitNormalWord = true;
              }
            }
            if (!splitNormalWord) {
              collected.push([startSource, endSource]);
              accepted = true;
            }
          }
        }
      }
      at = layer.view.indexOf(body, accepted ? end : at + 1);
    }
  }

  return applyReplacements(text, dedupeRanges(collected), placeholder);
}

/** 统计占位符在文本中出现的次数。 */
function countOccurrences(text: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let index = text.indexOf(needle);
  while (index >= 0) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * 在真实 JS 字符串值上按给定正文片段集合清洗。
 * 若字符串本身是合法 JSON 对象/数组文本，会先检查完整 JSON 片段匹配，
 * 再解析进内部结构逐字段清洗——有改动才重新序列化，无改动原样保留字节（B43.5/B45.6~8/B51.4）。
 */
export function redactStringWithFragments(
  text: string,
  fragments: readonly string[],
  placeholder: string,
  minWholeLength = DEFAULT_WHOLE_BODY_MIN_LENGTH,
): string {
  if (!text || fragments.length === 0) return text;

  const parsed = tryParseJsonContainer(text);
  if (parsed !== null) {
    // 若正文片段本身就是完整 JSON 容器（如 B30.12），先检查直接匹配。
    let direct = text;
    for (const fragment of fragments) {
      if (isJsonContainerText(fragment)) {
        direct = redactLeafString(direct, fragment, placeholder, minWholeLength);
      }
    }
    if (direct !== text) {
      // 整段已被替换或不再是原 JSON，按普通字符串补完剩余片段。
      let result = direct;
      for (const fragment of fragments) {
        if (!fragment) continue;
        result = redactLeafString(result, fragment, placeholder, minWholeLength);
      }
      return result;
    }
    const nested = redactStructuredValue(parsed, fragments, placeholder, { minWholeLength });
    return nested.didRedact ? JSON.stringify(nested.value) : text;
  }

  let result = text;
  for (const fragment of fragments) {
    if (!fragment) continue;
    result = redactLeafString(result, fragment, placeholder, minWholeLength);
  }
  return result;
}

/** 在真实 JS 字符串值上按单条正文清洗。 */
export function redactStringValue(
  text: string,
  body: string,
  placeholder: string,
  minWholeLength = DEFAULT_WHOLE_BODY_MIN_LENGTH,
): string {
  if (!body || !text) return text;
  return redactStringWithFragments(text, [body], placeholder, minWholeLength);
}

/**
 * 在**字段真实值**层递归清洗任意结构（字符串 / 数组 / 对象 / 原始值）。
 *
 * 返回清洗后的结构、是否实际发生过替换、以及实际新增的占位符计数。
 * 未发生替换时保持原引用与原内容不变；原始审批里自带的占位符文字不会计入 redactedCount（B38.1）。
 */
export function redactStructuredValue(
  value: unknown,
  fragments: readonly string[],
  placeholder: string,
  options?: {
    protocolKeys?: ReadonlySet<string>;
    skipFields?: ReadonlySet<string>;
    minWholeLength?: number;
  },
): { value: unknown; didRedact: boolean; redactedCount: number } {
  const activeFragments = fragments.filter((fragment) => fragment.length > 0);
  if (activeFragments.length === 0) {
    return { value, didRedact: false, redactedCount: 0 };
  }
  const protocolKeys = options?.protocolKeys;
  const skipFields = options?.skipFields;
  const minWholeLength = options?.minWholeLength ?? DEFAULT_WHOLE_BODY_MIN_LENGTH;
  let didRedact = false;
  let redactedCount = 0;

  const walk = (node: unknown, key?: string): unknown => {
    if (typeof node === "string") {
      if (key && skipFields?.has(key)) return node;
      if (key && protocolKeys?.has(key) && key !== "enum") return node;
      const next = redactStringWithFragments(node, activeFragments, placeholder, minWholeLength);
      if (next !== node) {
        didRedact = true;
        const delta = countOccurrences(next, placeholder) - countOccurrences(node, placeholder);
        redactedCount += delta > 0 ? delta : 1;
      }
      return next;
    }
    if (Array.isArray(node)) {
      let changed = false;
      const mapped = node.map((item) => {
        const next = walk(item, key);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? mapped : node;
    }
    if (typeof node === "object" && node !== null) {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [nestedKey, nested] of Object.entries(node)) {
        const next = walk(nested, nestedKey);
        if (next !== nested) changed = true;
        out[nestedKey] = next;
      }
      return changed ? out : node;
    }
    return node;
  };

  const nextValue = walk(value);
  return { value: nextValue, didRedact, redactedCount };
}

/** 兼容入口：长正文在真实字符串值上的多深度清洗。 */
export function replaceBodyAtAnyEscapeDepth(
  text: string,
  body: string,
  placeholder: string,
): string {
  return redactStringValue(text, body, placeholder, 0);
}

/** 兼容入口：短正文在真实字符串值上的多深度清洗。 */
export function replaceShortBodyAnyDepth(
  text: string,
  body: string,
  placeholder: string,
): string {
  return redactStringValue(text, body, placeholder, Number.MAX_SAFE_INTEGER);
}
