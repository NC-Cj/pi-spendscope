/**
 * L1 确定性验证 —— 工具调用参数逐项比对 + 缓存结构比对（纯本地、纯函数、零 IO、零网络）。
 *
 * 约定来源：
 * - inferopt 的验证流程：先用**真实日志里的请求**跑候选配置，但**先做确定性工具调用对比检查**，
 *   再进入盲评 A/B（docs/01 §2「验证流程（replay）」）。本模块只实现 L1 这一层：
 *   **本地确定性比对**，不联网、不盲评、不回放。
 * - 「可验证节省」纪律：没有证据不下断言（docs/04 §1 第 3 条）→ 证据不足时 verdict = "inconclusive"，
 *   绝不把「说不清」写成「省了」。
 * - 金额一律「目录估算」口径（cost.totalFromProvider=false，AGENTS.md）：
 *   **金额由调用方传入**，本模块只回显，不做任何金额计算。
 *
 * - 本模块**不读文件、不发起任何网络请求**：不 import 任何 http/https/net/fetch 能力，
 *   全部逻辑是纯函数（同样输入 → 同样输出）。
 * - L1 的缓存结论是**结构等价判定**，不是「provider 报告命中」：结构等价 → 等价缓存命中。
 *
 * 复用（只读依赖）：lib/prefix.ts 的稳定序列化 / 规范化 / 哈希。
 */
import { canonicalizePayload, hashCanonical, stableStringify } from "./prefix.ts";

/* ------------------------------------------------------------------ *
 * 差异模型
 * ------------------------------------------------------------------ */

/** 差异种类。 */
export type DifferenceKind = "missing" | "extra" | "type-mismatch" | "value-mismatch";

/** 一处差异。 */
export interface Difference {
  /** 差异路径（点号 + 数组下标），如 `toolCalls[0].arguments.path`。 */
  path: string;
  /** 差异种类。 */
  kind: DifferenceKind;
  /** 期望值（`missing` / `type-mismatch` / `value-mismatch` 时有）。 */
  expected?: unknown;
  /** 实际值（`extra` / `type-mismatch` / `value-mismatch` 时有）。 */
  actual?: unknown;
}

/* ------------------------------------------------------------------ *
 * 工具调用比对
 * ------------------------------------------------------------------ */

/** 一次工具调用（参数部分为对象）。 */
export interface ToolCall {
  /** 工具名（如 `read_file`）。 */
  name?: string;
  /** 工具参数（对象）。 */
  arguments?: Record<string, unknown>;
  /** 调用 id（运行时生成，默认**不参与**等价判定）。 */
  id?: string;
}

/** compareToolCalls 的输入形态：单次调用或调用列表。 */
export type ToolCallInput = ToolCall | readonly ToolCall[];

/** 比对选项。 */
export interface CompareToolCallsOptions {
  /**
   * 按**无序集合**比较的字段名（默认见 {@link DEFAULT_UNORDERED_FIELDS}）。
   *
   * 数组顺序规则：
   * - 默认**顺序敏感**（`["a","b"]` ≠ `["b","a"]`）；
   * - 命中本列表的字段（如 `tools` / `allowedTools`）按**多重集合**比较：
   *   顺序无关，但元素个数敏感（`["a","a"]` ≠ `["a"]`）。
   */
  unorderedFields?: Iterable<string>;
  /** 是否比对工具名（默认 true）。 */
  compareName?: boolean;
  /** 是否比对调用 id（默认 false：id 是运行时生成的，不代表重复劳动）。 */
  compareIds?: boolean;
}

/**
 * 默认按无序集合比较的字段名。
 *
 * 这些字段语义上是「一组可选项 / 允许项」，书写顺序不代表语义顺序；
 * 其余数组（参数列表、步骤列表等）默认顺序敏感。
 */
export const DEFAULT_UNORDERED_FIELDS: readonly string[] = [
  "tools",
  "allowedTools",
  "allowed_tools",
  "disallowedTools",
  "disallowed_tools",
];

/** 工具调用比对结果。 */
export interface ToolCallComparison {
  /** 是否等价（无任何差异）。 */
  equivalent: boolean;
  /** 逐项差异（空数组 = 等价）。 */
  differences: Difference[];
  /** 参与比对的调用条数。 */
  comparedCalls: number;
}

function kindOf(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** 对象里是否有一个「有值」的键（undefined 视为缺省）。 */
function hasValue(source: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined;
}

/** 按多重集合比较两个数组（顺序无关，元素个数敏感）。 */
function compareUnordered(
  expected: readonly unknown[],
  actual: readonly unknown[],
  path: string,
  out: Difference[],
): void {
  const expectedCounts = new Map<string, number>();
  const actualCounts = new Map<string, number>();
  for (const element of expected) {
    const key = stableStringify(element);
    expectedCounts.set(key, (expectedCounts.get(key) ?? 0) + 1);
  }
  for (const element of actual) {
    const key = stableStringify(element);
    actualCounts.set(key, (actualCounts.get(key) ?? 0) + 1);
  }
  const keys = new Set<string>([...expectedCounts.keys(), ...actualCounts.keys()]);
  let differs = false;
  for (const key of keys) {
    if ((expectedCounts.get(key) ?? 0) === (actualCounts.get(key) ?? 0)) continue;
    differs = true;
    break;
  }
  if (!differs) return;
  out.push({
    path,
    kind: "value-mismatch",
    expected: [...expected],
    actual: [...actual],
  });
}

/**
 * 逐项比对两个值（递归）。
 *
 * 规则：
 * - 对象：键顺序无关；expected 有而 actual 无 → `missing`；actual 多出 → `extra`；
 *   共有键继续递归。
 * - 数组：默认顺序敏感（按下标逐项比对，长度不同 → 多出/缺省）；
 *   命中无序字段集合时按多重集合比较（顺序无关）。
 * - 类型不同 → `type-mismatch`（如 `5` vs `"5"`、`[]` vs `{}`）。
 * - 类型相同但值不同 → `value-mismatch`。
 */
function diffValues(
  expected: unknown,
  actual: unknown,
  path: string,
  out: Difference[],
  unordered: boolean,
  unorderedFields: ReadonlySet<string>,
): void {
  const expectedKind = kindOf(expected);
  const actualKind = kindOf(actual);

  if (expectedKind === "undefined") {
    out.push({ path, kind: "extra", actual });
    return;
  }
  if (actualKind === "undefined") {
    out.push({ path, kind: "missing", expected });
    return;
  }
  if (expectedKind !== actualKind) {
    out.push({ path, kind: "type-mismatch", expected, actual });
    return;
  }

  if (expectedKind === "array") {
    const expectedArray = expected as readonly unknown[];
    const actualArray = actual as readonly unknown[];
    if (unordered) {
      compareUnordered(expectedArray, actualArray, path, out);
      return;
    }
    const length = Math.max(expectedArray.length, actualArray.length);
    for (let index = 0; index < length; index += 1) {
      diffValues(
        expectedArray[index],
        actualArray[index],
        `${path}[${index}]`,
        out,
        false,
        unorderedFields,
      );
    }
    return;
  }

  if (expectedKind === "object") {
    const expectedObject = expected as Record<string, unknown>;
    const actualObject = actual as Record<string, unknown>;
    const keys = new Set<string>([
      ...Object.keys(expectedObject),
      ...Object.keys(actualObject),
    ]);
    for (const key of [...keys].sort()) {
      const childPath = path ? `${path}.${key}` : key;
      const expectedHas = hasValue(expectedObject, key);
      const actualHas = hasValue(actualObject, key);
      if (expectedHas && !actualHas) {
        out.push({ path: childPath, kind: "missing", expected: expectedObject[key] });
        continue;
      }
      if (!expectedHas && actualHas) {
        out.push({ path: childPath, kind: "extra", actual: actualObject[key] });
        continue;
      }
      if (!expectedHas && !actualHas) continue;
      diffValues(
        expectedObject[key],
        actualObject[key],
        childPath,
        out,
        unorderedFields.has(key),
        unorderedFields,
      );
    }
    return;
  }

  if (expected !== actual) {
    out.push({ path, kind: "value-mismatch", expected, actual });
  }
}

/** 比对单次工具调用（工具名 + 参数）。 */
function diffToolCall(
  expected: ToolCall,
  actual: ToolCall,
  path: string,
  out: Difference[],
  options: CompareToolCallsOptions,
  unorderedFields: ReadonlySet<string>,
): void {
  if (options.compareName !== false) {
    if (expected.name !== actual.name) {
      out.push({
        path: `${path}.name`,
        kind: "value-mismatch",
        expected: expected.name,
        actual: actual.name,
      });
    }
  }
  if (options.compareIds === true && expected.id !== actual.id) {
    out.push({
      path: `${path}.id`,
      kind: "value-mismatch",
      expected: expected.id,
      actual: actual.id,
    });
  }

  const expectedArgs = expected.arguments;
  const actualArgs = actual.arguments;
  if (expectedArgs === undefined && actualArgs === undefined) return;
  if (expectedArgs === undefined) {
    out.push({ path: `${path}.arguments`, kind: "extra", actual: actualArgs });
    return;
  }
  if (actualArgs === undefined) {
    out.push({ path: `${path}.arguments`, kind: "missing", expected: expectedArgs });
    return;
  }
  diffValues(expectedArgs, actualArgs, `${path}.arguments`, out, false, unorderedFields);
}

/**
 * 工具调用逐项比对。
 *
 * - 接受单次调用或调用列表（列表按下标配对，多出/少掉的调用分别记 `extra` / `missing`）；
 *   两侧形态不一致（一边单次调用、一边列表）时记 `type-mismatch`（不静默猜）。
 * - 对象键顺序**无关**；数组默认顺序**敏感**，命中无序字段集合的数组按集合比较。
 * - 缺字段（`missing`）、多字段（`extra`）、类型不同（`type-mismatch`）、
 *   值不同（`value-mismatch`）分别识别。
 */
export function compareToolCalls(
  a: ToolCallInput,
  b: ToolCallInput,
  options: CompareToolCallsOptions = {},
): ToolCallComparison {
  const unorderedFields = new Set<string>(
    options.unorderedFields === undefined
      ? DEFAULT_UNORDERED_FIELDS
      : [...options.unorderedFields],
  );
  const differences: Difference[] = [];

  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray !== bIsArray) {
    differences.push({
      path: "toolCalls",
      kind: "type-mismatch",
      expected: aIsArray ? "array" : "object",
      actual: bIsArray ? "array" : "object",
    });
    return { equivalent: false, differences, comparedCalls: 0 };
  }

  const listA = (aIsArray ? a : [a]) as readonly ToolCall[];
  const listB = (bIsArray ? b : [b]) as readonly ToolCall[];
  const length = Math.max(listA.length, listB.length);
  for (let index = 0; index < length; index += 1) {
    const path = `toolCalls[${index}]`;
    const callA = listA[index];
    const callB = listB[index];
    if (callA === undefined) {
      differences.push({ path, kind: "extra", actual: callB });
      continue;
    }
    if (callB === undefined) {
      differences.push({ path, kind: "missing", expected: callA });
      continue;
    }
    diffToolCall(callA, callB, path, differences, options, unorderedFields);
  }

  return {
    equivalent: differences.length === 0,
    differences,
    comparedCalls: Math.min(listA.length, listB.length),
  };
}

/* ------------------------------------------------------------------ *
 * 缓存结构比对
 * ------------------------------------------------------------------ */

/**
 * 一次请求的**缓存结构**（由调用方注入；本模块不探测 provider）。
 *
 * 语义：
 * - `stablePrefixFingerprint`：稳定前缀（system + tools 段）指纹 —— 决定缓存能否复用；
 * - `systemFingerprint` / `toolsFingerprint`：更细的分段指纹（可选）；
 * - `breakpoints`：缓存断点位置（字节偏移；按集合比较，顺序无关）；
 * - `hitSegments`：命中段数；
 * - `cachedPrefixBytes`：被缓存覆盖的前缀字节数。
 */
export interface CacheStructure {
  /** 稳定前缀指纹（system + tools 段规范化后的哈希）。 */
  stablePrefixFingerprint?: string;
  /** system 段指纹。 */
  systemFingerprint?: string;
  /** tools 段指纹。 */
  toolsFingerprint?: string;
  /** 缓存断点位置（字节偏移）。 */
  breakpoints?: number[];
  /** 命中段数。 */
  hitSegments?: number;
  /** 被缓存覆盖的前缀字节数。 */
  cachedPrefixBytes?: number;
}

/** 缓存结构比对结果。 */
export interface CacheStructureComparison {
  /** 结构是否等价。 */
  equivalent: boolean;
  /** 等价缓存命中：结构等价 → 视为等价命中（可省一次调用）。 */
  cacheHitEquivalent: boolean;
  /** 结构差异（空数组 = 等价）。 */
  differences: Difference[];
  /** 实际参与比对的字段名。 */
  comparedFields: string[];
}

/** 缓存结构里参与比对的标量字段。 */
const CACHE_SCALAR_FIELDS = [
  "stablePrefixFingerprint",
  "systemFingerprint",
  "toolsFingerprint",
  "hitSegments",
  "cachedPrefixBytes",
] as const;

/** 缓存断点：按集合（排序后）比较 → 顺序无关。 */
function diffBreakpoints(
  expected: readonly number[],
  actual: readonly number[],
  path: string,
  out: Difference[],
): void {
  const sortedExpected = [...expected].sort((x, y) => x - y);
  const sortedActual = [...actual].sort((x, y) => x - y);
  if (stableStringify(sortedExpected) === stableStringify(sortedActual)) return;
  out.push({
    path,
    kind: "value-mismatch",
    expected: sortedExpected,
    actual: sortedActual,
  });
}

/**
 * 缓存结构比对。
 *
 * 等价 → `cacheHitEquivalent = true`（等价缓存命中）；不等价 → 给出结构差异。
 * 两侧都缺失的字段不参与比对（不臆造结论）；只在一侧存在的字段记 `missing` / `extra`。
 */
export function compareCacheStructure(
  a: CacheStructure | undefined,
  b: CacheStructure | undefined,
): CacheStructureComparison {
  const differences: Difference[] = [];
  const comparedFields: string[] = [];

  if (a === undefined || b === undefined) {
    if (a !== b) {
      differences.push({
        path: "cache",
        kind: a === undefined ? "missing" : "extra",
        expected: a,
        actual: b,
      });
    }
    return {
      equivalent: differences.length === 0,
      cacheHitEquivalent: differences.length === 0,
      differences,
      comparedFields,
    };
  }

  for (const field of CACHE_SCALAR_FIELDS) {
    const expected = a[field];
    const actual = b[field];
    const expectedHas = expected !== undefined;
    const actualHas = actual !== undefined;
    if (!expectedHas && !actualHas) continue;
    if (expectedHas && !actualHas) {
      differences.push({ path: field, kind: "missing", expected });
      continue;
    }
    if (!expectedHas && actualHas) {
      differences.push({ path: field, kind: "extra", actual });
      continue;
    }
    comparedFields.push(field);
    if (expected !== actual) {
      differences.push({
        path: field,
        kind: kindOf(expected) !== kindOf(actual) ? "type-mismatch" : "value-mismatch",
        expected,
        actual,
      });
    }
  }

  const expectedBreakpoints = a.breakpoints;
  const actualBreakpoints = b.breakpoints;
  if (expectedBreakpoints !== undefined || actualBreakpoints !== undefined) {
    if (expectedBreakpoints === undefined) {
      differences.push({ path: "breakpoints", kind: "extra", actual: actualBreakpoints });
    } else if (actualBreakpoints === undefined) {
      differences.push({
        path: "breakpoints",
        kind: "missing",
        expected: expectedBreakpoints,
      });
    } else {
      comparedFields.push("breakpoints");
      diffBreakpoints(expectedBreakpoints, actualBreakpoints, "breakpoints", differences);
    }
  }

  const equivalent = differences.length === 0;
  return {
    equivalent,
    cacheHitEquivalent: equivalent,
    differences,
    comparedFields,
  };
}

/**
 * 从请求 payload 推导缓存结构（稳定前缀指纹）。
 *
 * 指纹口径与 lib/prefix.ts 一致：先规范化（剔除时间戳 / 追踪 id 等不影响缓存的字段），
 * 再按键排序哈希 → 只差易变内容的两条请求得到同一指纹。
 *
 * ⚠ 本函数**不**推断断点位置与命中段数：这两项必须由调用方（捕获层）注入。
 */
export function cacheStructureFromPayload(
  payload: unknown,
  extra: {
    breakpoints?: number[];
    hitSegments?: number;
    cachedPrefixBytes?: number;
  } = {},
): CacheStructure {
  const source = (payload ?? {}) as Record<string, unknown>;
  const system = source.system;
  const tools = source.tools;
  const structure: CacheStructure = {
    stablePrefixFingerprint: hashCanonical(
      canonicalizePayload({ system, tools }),
    ),
    systemFingerprint: hashCanonical(canonicalizePayload(system)),
    toolsFingerprint: hashCanonical(canonicalizePayload(tools)),
  };
  if (extra.breakpoints !== undefined) structure.breakpoints = [...extra.breakpoints];
  if (extra.hitSegments !== undefined) structure.hitSegments = extra.hitSegments;
  if (extra.cachedPrefixBytes !== undefined) {
    structure.cachedPrefixBytes = extra.cachedPrefixBytes;
  }
  return structure;
}

/* ------------------------------------------------------------------ *
 * 网络钩子（默认拒绝；L1 永不调用）
 * ------------------------------------------------------------------ */

/**
 * 可注入的传输钩子。
 *
 * **L1 不会调用它**：L1 是纯本地确定性比对，不允许发起任何 provider 请求。
 * 这里保留钩子是为了给 L2（回放 / 盲评）留接口，并让「误用」在默认实现下立刻炸掉。
 */
export interface VerifyTransport {
  /** 发送一次请求。 */
  send(request: unknown): unknown;
}

/** 默认传输钩子：一调用即抛错（保证本模块永不联网）。 */
export const DENY_NETWORK_TRANSPORT: VerifyTransport = {
  send(): never {
    throw new Error(
      "pi-spendscope verify: L1 是纯本地确定性比对，不允许发起 provider 请求",
    );
  },
};

/* ------------------------------------------------------------------ *
 * L1 汇总
 * ------------------------------------------------------------------ */

/** 一次调用的样本（工具调用 + 缓存结构）。 */
export interface L1Sample {
  /** 工具调用（可多步）。 */
  toolCalls?: readonly ToolCall[];
  /** 缓存结构（由捕获层注入）。 */
  cache?: CacheStructure;
  /** 标识（call site / 请求 id 等），仅作证据展示。 */
  label?: string;
}

/** verifyL1 的输入。 */
export interface VerifyL1Input {
  /** 前一次调用。 */
  before: L1Sample;
  /** 后一次调用。 */
  after: L1Sample;
  /** 金额影响（USD，**目录估算**口径）；由调用方传入，本模块不计算。 */
  amountImpactUsd?: number;
  /** 传输钩子（可注入；L1 永不调用，仅用于记录「未发起外呼」）。 */
  transport?: VerifyTransport;
  /** 工具调用比对选项。 */
  compareOptions?: CompareToolCallsOptions;
}

/** L1 结论。 */
export type L1Verdict = "equivalent" | "different" | "inconclusive";

/** L1 汇总结果。 */
export interface L1Verification {
  /** 结论：等价 / 不同 / 证据不足。 */
  verdict: L1Verdict;
  /** 工具调用参数是否等价（undefined = 未能比对）。 */
  toolParamsEquivalent?: boolean;
  /** 缓存结构是否等价（undefined = 未能比对）。 */
  cacheStructureEquivalent?: boolean;
  /** 等价缓存命中（缓存结构等价 → true）。 */
  cacheHitEquivalent: boolean;
  /** 是否判定为「重复劳动」（第二次调用可省）：需要工具参数与缓存结构**同时**等价。 */
  redundant: boolean;
  /** 全部差异（工具 + 缓存）。 */
  differences: Difference[];
  /** 工具调用差异。 */
  toolDifferences: Difference[];
  /** 缓存结构差异。 */
  cacheDifferences: Difference[];
  /** 证据（可读的判定依据，逐条对应差异）。 */
  evidence: string[];
  /** 金额影响（USD，目录估算口径；调用方传入，原样回显）。 */
  amountImpactUsd?: number;
  /** 金额口径标记（恒为「目录估算」）。 */
  costBasis: "catalog-estimate";
  /** 网络痕迹：L1 恒为「未发起」。 */
  network: {
    /** 是否发起过外呼（恒为 false）。 */
    attempted: false;
    /** 外呼次数（恒为 0）。 */
    externalCalls: 0;
    /** 是否注入了传输钩子（注入也不调用）。 */
    transportProvided: boolean;
  };
}

/** 金额口径标记：恒为「目录估算」（本插件不读供应商账单）。 */
export const VERIFY_COST_BASIS = "catalog-estimate" as const;

/**
 * L1 确定性验证汇总。
 *
 * 判定：
 * 1. 工具调用参数逐项比对（顺序无关、缺字段可识别）；
 * 2. 缓存结构比对（等价 → 等价缓存命中）；
 * 3. 两类证据**都**成立 → `verdict = "equivalent"` 且 `redundant = true`（可省一次调用）；
 *    任一可比对的维度不等价 → `verdict = "different"`；
 *    两侧都缺少可比对的数据 → `verdict = "inconclusive"`（证据不足，不下断言）。
 *
 * **不联网**：本函数不调用 `transport`（即使注入），只把「未发起外呼」写进结果。
 */
export function verifyL1(input: VerifyL1Input): L1Verification {
  const before = input.before ?? {};
  const after = input.after ?? {};

  const toolCompared = before.toolCalls !== undefined && after.toolCalls !== undefined;
  const cacheCompared = before.cache !== undefined && after.cache !== undefined;

  let toolComparison: ToolCallComparison = {
    equivalent: false,
    differences: [],
    comparedCalls: 0,
  };
  if (toolCompared) {
    toolComparison = compareToolCalls(
      before.toolCalls as readonly ToolCall[],
      after.toolCalls as readonly ToolCall[],
      input.compareOptions ?? {},
    );
  }

  const cacheComparison = compareCacheStructure(before.cache, after.cache);

  const toolParamsEquivalent = toolCompared ? toolComparison.equivalent : undefined;
  const cacheStructureEquivalent = cacheCompared ? cacheComparison.equivalent : undefined;
  const cacheHitEquivalent = cacheCompared && cacheComparison.equivalent;

  const differences = [...toolComparison.differences, ...cacheComparison.differences];

  let verdict: L1Verdict;
  if (!toolCompared && !cacheCompared) {
    verdict = "inconclusive";
  } else if (differences.length > 0) {
    verdict = "different";
  } else {
    verdict = "equivalent";
  }

  // 「重复劳动」需要两类证据同时成立：工具参数等价（同一件事）+ 缓存结构等价（可复用）。
  const redundant =
    toolParamsEquivalent === true && cacheStructureEquivalent === true;

  const evidence: string[] = [];
  if (toolCompared) {
    evidence.push(
      toolComparison.equivalent
        ? `工具调用参数逐项比对：${toolComparison.comparedCalls} 次调用，0 处差异（等价）`
        : `工具调用参数逐项比对：${toolComparison.differences.length} 处差异（不等价）`,
    );
  } else {
    evidence.push("工具调用参数：两侧均未提供可比对的工具调用（未比对）");
  }
  if (cacheCompared) {
    evidence.push(
      cacheComparison.equivalent
        ? `缓存结构比对：等价（等价缓存命中，比对字段 ${cacheComparison.comparedFields.join("、")}）`
        : `缓存结构比对：${cacheComparison.differences.length} 处结构差异（不等价）`,
    );
  } else {
    evidence.push("缓存结构：两侧均未提供可比对的缓存结构（未比对）");
  }
  for (const difference of differences) {
    evidence.push(`${difference.path}：${difference.kind}`);
  }
  evidence.push("网络：未发起任何 provider 请求（纯本地确定性比对）");

  const result: L1Verification = {
    verdict,
    toolParamsEquivalent,
    cacheStructureEquivalent,
    cacheHitEquivalent,
    redundant,
    differences,
    toolDifferences: toolComparison.differences,
    cacheDifferences: cacheComparison.differences,
    evidence,
    costBasis: VERIFY_COST_BASIS,
    network: {
      attempted: false,
      externalCalls: 0,
      transportProvided: input.transport !== undefined,
    },
  };
  if (input.amountImpactUsd !== undefined) {
    result.amountImpactUsd = input.amountImpactUsd;
  }
  return result;
}
