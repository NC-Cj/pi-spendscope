/**
 * 定价层 —— 单价解析（Pi 内置目录 → 用户覆盖 → models.dev 兜底 → 内置兜底表）、
 * 长上下文档（tiers）与时段定价（deepseek 峰/谷）。
 *
 * 约定来源：
 * - 目录字段与计价语义（`cost.tiers` / `inputTokensAbove`，USD per 1M tokens）：
 *   docs/02-Pi-扩展能力与数据落盘.md §2
 * - 分档判定与 Pi 自带 `calculateCost()` 等价（输入 token 总量 = input + cacheRead + cacheWrite，
 *   档位条件为「严格大于门槛」）：`@earendil-works/pi-ai` dist/models.js
 * - deepseek 峰谷时段（北京时间 09:00-12:00 与 14:00-18:00 = UTC 01:00-04:00 与 06:00-10:00；
 *   off-peak 单价恰为 peak 的一半）：docs/05-里程碑与验收.md §B
 * - 金额口径「目录估算」（cost.totalFromProvider=false）：docs/02 §6
 *
 * 本模块**不联网**：目录来源只读本机文件（Pi 缓存副本 / pi-ai provider data /
 * 用户放置的 models.dev 副本），取不到时用模块内置兜底表，并在 `source` 字段如实标注来源。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/** 单价（USD / 1M tokens）。 */
export interface PriceRates {
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM: number;
  cacheWritePerM: number;
}

/**
 * 长上下文档：输入 token 总量**严格大于** `inputTokensAbove` 时生效，
 * 生效后 input / output / cacheRead / cacheWrite 全部改用该档单价。
 */
export interface TierRates extends PriceRates {
  inputTokensAbove: number;
}

/** 价格来源。 */
export type PriceSource = "pi-catalog" | "models-dev" | "user-override" | "fallback";

/** 时段档（仅 deepseek 系列适用）。 */
export type TimeTier = "peak" | "off-peak";

/** 通用上下文规模区间标签。 */
export type ContextBand = "≤200k" | "≤1M" | ">1M";

/** 归一化后的目录价格条目。 */
export interface CatalogPriceEntry {
  /** 模型 id（不含 provider 前缀）。 */
  id: string;
  /** provider 名（如 `deepseek`、`minimax-cn`）。 */
  provider?: string;
  /** 上下文窗口（tokens）。 */
  contextWindow?: number;
  /** 基础档单价。 */
  rates: PriceRates;
  /** 长上下文档阶梯（按 `inputTokensAbove` 升序）。 */
  tiers?: readonly TierRates[];
}

/** 用户覆盖价格条目（prices.json）。 */
export interface UserPriceEntry {
  /** 模型 id，可带 provider 前缀（`provider/model`）。 */
  modelId: string;
  /** 单价。 */
  rates: PriceRates;
  /** 长上下文档阶梯。 */
  tiers?: readonly TierRates[];
  /** 用户标注的来源说明。 */
  source?: string;
  /** 用户表的更新时间。 */
  updatedAt?: string;
}

/** models.dev 条目（兜底价格表）。 */
export interface ModelsDevEntry {
  /** 模型 id（`provider/model`）。 */
  id: string;
  /** 单价。 */
  rates: PriceRates;
}

/** 档位选择结果。 */
export interface TierSelection {
  /** 上下文规模区间标签（≤200k / ≤1M / >1M）。 */
  band: ContextBand;
  /** 命中的长上下文档序号：0 = 基础档，1..n = 第 n 个长上下文档。 */
  index: number;
  /** 命中档的输入 token 门槛（tokens；基础档为 0）。 */
  inputTokensAbove: number;
}

/** 解析出的单价。 */
export interface ResolvedPrice {
  /** 传入的模型 id（原样保留）。 */
  modelId: string;
  /** provider（若能确定）。 */
  provider?: string;
  /** 基础档 input 单价（USD / 1M tokens）。 */
  inputPerM: number;
  /** 基础档 output 单价。 */
  outputPerM: number;
  /** 基础档 cacheRead 单价。 */
  cacheReadPerM: number;
  /** 基础档 cacheWrite 单价。 */
  cacheWritePerM: number;
  /** 价格来源。 */
  source: PriceSource;
  /** 长上下文档阶梯（升序）；无分档信息时为 undefined。 */
  tiers?: readonly TierRates[];
  /** 时段档；模型不适用时段定价时为 undefined。 */
  timeTier?: TimeTier;
  /** 时段乘数：peak = 1，off-peak = 0.5；不适用时段定价时为 1。 */
  timeMultiplier: number;
  /** 时段生效后的基础档单价（= 基础档 × 时段乘数）。 */
  effectiveRates: PriceRates;
  /** 上下文窗口（tokens）。 */
  contextWindow?: number;
}

/** resolvePrice 的可注入参数（全部可注入，便于测试且避免隐式读盘）。 */
export interface ResolvePriceOptions {
  /** 注入的 Pi 内置目录条目（优先于磁盘来源）。 */
  catalog?: readonly CatalogPriceEntry[];
  /** 用户覆盖价格表（优先级最高）。 */
  userPrices?: readonly UserPriceEntry[];
  /** models.dev 兜底价格表。 */
  modelsDev?: readonly ModelsDevEntry[];
  /** Pi 目录文件或目录路径（优先于环境变量）。 */
  modelsStorePath?: string;
  /** models.dev 本地副本路径。 */
  modelsDevPath?: string;
  /** 用户覆盖表路径（prices.json）。 */
  userPricesPath?: string;
  /** 环境变量来源，默认 `process.env`。 */
  env?: Record<string, string | undefined>;
  /** 是否允许读盘，默认 true。 */
  allowDisk?: boolean;
  /** 计价时间点（时段定价判定用），默认当前时间。 */
  at?: Date;
}

/** 计价入参。 */
export interface ComputeCostInput {
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** 计价时间点（deepseek 峰/谷判定用），缺省当前时间。 */
  at?: Date;
  /** 解析选项（目录注入、用户覆盖、路径等）。 */
  options?: ResolvePriceOptions;
}

/** 计价明细行：tokens × 单价（USD / 1M tokens）即可核对。 */
export interface CostBreakdownLine {
  tokens: number;
  ratePerM: number;
  cost: number;
}

/** 计价明细。 */
export interface CostBreakdown {
  /** 用于分档判定的输入 token 总量（input + cacheRead + cacheWrite，与 Pi calculateCost 一致）。 */
  tierInputTokens: number;
  /** 命中的长上下文档门槛（tokens；基础档为 0）。 */
  tierInputTokensAbove: number;
  /** 时段乘数（1 或 0.5）。 */
  timeMultiplier: number;
  input: CostBreakdownLine;
  output: CostBreakdownLine;
  cacheRead: CostBreakdownLine;
  cacheWrite: CostBreakdownLine;
}

/** 计价结果。 */
export interface ComputeCostResult {
  /** 合计金额（USD，目录估算口径）。 */
  costUsd: number;
  /** 价格来源。 */
  source: PriceSource;
  /** 命中的档位。 */
  tier: TierSelection;
  /** 时段档；模型不适用时段定价时为 undefined。 */
  timeTier?: TimeTier;
  /** 计价明细。 */
  breakdown: CostBreakdown;
  /** 币种。 */
  currency: "USD";
  /** 口径：目录估算。 */
  costBasis: "catalog-estimate";
  /** 金额不是 provider 实报值。 */
  totalFromProvider: false;
}

/** Pi 目录路径环境变量。 */
export const MODELS_STORE_ENV = "PI_SPENDSCOPE_MODELS_STORE";
/** models.dev 副本路径环境变量。 */
export const MODELS_DEV_ENV = "PI_SPENDSCOPE_MODELS_DEV";
/** 用户覆盖表路径环境变量。 */
export const USER_PRICES_ENV = "PI_SPENDSCOPE_PRICES";

/** deepseek 峰时段的 UTC 小时区间（左闭右开）：北京时间 09:00-12:00 / 14:00-18:00。 */
export const PEAK_UTC_WINDOWS: readonly (readonly [number, number])[] = [
  [1, 4],
  [6, 10],
];

/** off-peak 单价相对 peak 的乘数（off-peak 恰为 peak 的一半）。 */
export const OFF_PEAK_MULTIPLIER = 0.5;

/** 通用上下文区间上界（tokens）。 */
const BAND_200K = 200_000;
const BAND_1M = 1_000_000;

const ZERO_RATES: PriceRates = {
  inputPerM: 0,
  outputPerM: 0,
  cacheReadPerM: 0,
  cacheWritePerM: 0,
};

/**
 * 内置兜底价格表（不联网，仅在目录与 models.dev 都取不到时使用）。
 * 取值与 Pi 内置目录一致：docs/05-里程碑与验收.md §B。
 */
const FALLBACK_CATALOG: readonly CatalogPriceEntry[] = [
  {
    id: "MiniMax-M3.1-Flash",
    provider: "minimax-cn",
    contextWindow: 1_000_000,
    rates: { inputPerM: 0.1494, outputPerM: 0.5976, cacheReadPerM: 0.0149, cacheWritePerM: 0 },
  },
  {
    id: "MiniMax-M3",
    provider: "minimax-cn",
    contextWindow: 1_000_000,
    rates: { inputPerM: 0.3137, outputPerM: 1.2549, cacheReadPerM: 0.0627, cacheWritePerM: 0 },
    tiers: [
      {
        inputTokensAbove: 512_000,
        inputPerM: 0.6275,
        outputPerM: 2.5098,
        cacheReadPerM: 0.1255,
        cacheWritePerM: 0,
      },
    ],
  },
  {
    id: "deepseek-flash",
    provider: "deepseek",
    contextWindow: 1_000_000,
    rates: { inputPerM: 0.3, outputPerM: 1.2, cacheReadPerM: 0.006, cacheWritePerM: 0 },
  },
  {
    id: "deepseek-v4-pro",
    provider: "deepseek",
    contextWindow: 1_000_000,
    rates: { inputPerM: 1.32, outputPerM: 3.96, cacheReadPerM: 0.044, cacheWritePerM: 0 },
  },
];

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function nonNegTokens(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

/** 把 `provider/model` 拆开；无前缀时 provider 为 undefined。 */
function splitModelId(modelId: string): { provider?: string; bare: string } {
  const trimmed = modelId.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return { bare: trimmed };
  return { provider: trimmed.slice(0, slash), bare: trimmed.slice(slash + 1) };
}

/** 模型是否适用 deepseek 峰谷时段定价。 */
export function isTimeTieredModel(modelId: string): boolean {
  const { provider, bare } = splitModelId(modelId);
  if (provider && provider.toLowerCase() === "deepseek") return true;
  return bare.toLowerCase().startsWith("deepseek");
}

/** UTC 小时是否落在峰时段。 */
export function isPeakUtcHour(hour: number): boolean {
  return PEAK_UTC_WINDOWS.some(([start, end]) => hour >= start && hour < end);
}

/**
 * 判定模型在给定时刻的时段档（按 UTC 小时判定）。
 * 非 deepseek 系列返回 undefined（不适用时段定价）。
 */
export function resolveTimeTier(modelId: string, at: Date = new Date()): TimeTier | undefined {
  if (!isTimeTieredModel(modelId)) return undefined;
  return isPeakUtcHour(at.getUTCHours()) ? "peak" : "off-peak";
}

/** 上下文规模区间标签。 */
export function resolveBand(inputTokens: number): ContextBand {
  const tokens = num(inputTokens);
  if (tokens <= BAND_200K) return "≤200k";
  if (tokens <= BAND_1M) return "≤1M";
  return ">1M";
}

/** 按门槛升序排列分档（副本，不改原数组）。 */
function sortedTiers(tiers: readonly TierRates[] | undefined): TierRates[] {
  if (!tiers) return [];
  return [...tiers].sort((a, b) => num(a.inputTokensAbove) - num(b.inputTokensAbove));
}

/**
 * 解析档位。
 * 有 `tiers` 时按「输入 token 总量严格大于门槛」取门槛最高的一档（与 Pi `calculateCost()` 一致）；
 * 无 `tiers` 时只有基础档。`band` 始终给出上下文规模区间。
 */
export function resolveTier(inputTokens: number, tiers?: readonly TierRates[]): TierSelection {
  const tokens = num(inputTokens);
  let index = 0;
  let inputTokensAbove = 0;
  for (const tier of sortedTiers(tiers)) {
    const threshold = num(tier.inputTokensAbove);
    if (tokens > threshold && threshold > inputTokensAbove) {
      index += 1;
      inputTokensAbove = threshold;
    }
  }
  return { band: resolveBand(tokens), index, inputTokensAbove };
}

/** 取命中的档位单价（基础档为 index 0）。 */
function ratesForTier(base: PriceRates, tiers: readonly TierRates[] | undefined, index: number): PriceRates {
  if (!tiers || index <= 0) return base;
  const tier = sortedTiers(tiers)[index - 1];
  if (!tier) return base;
  return {
    inputPerM: num(tier.inputPerM),
    outputPerM: num(tier.outputPerM),
    cacheReadPerM: num(tier.cacheReadPerM),
    cacheWritePerM: num(tier.cacheWritePerM),
  };
}

/** 按乘数缩放单价。 */
function scaleRates(rates: PriceRates, multiplier: number): PriceRates {
  return {
    inputPerM: num(rates.inputPerM) * multiplier,
    outputPerM: num(rates.outputPerM) * multiplier,
    cacheReadPerM: num(rates.cacheReadPerM) * multiplier,
    cacheWritePerM: num(rates.cacheWritePerM) * multiplier,
  };
}

/** 解析 Pi 内置目录条目（归一化）。 */
function normalizeCatalogEntry(
  model: Record<string, unknown>,
  providerHint?: string,
  idHint?: string,
): CatalogPriceEntry | undefined {
  const cost = (model.cost ?? {}) as Record<string, unknown>;
  const id = typeof model.id === "string" && model.id.length > 0 ? model.id : idHint;
  if (!id) return undefined;
  const tiersRaw = Array.isArray(cost.tiers) ? (cost.tiers as Record<string, unknown>[]) : [];
  const tiers: TierRates[] = [];
  for (const raw of tiersRaw) {
    const threshold = num(raw.inputTokensAbove);
    if (threshold <= 0) continue;
    tiers.push({
      inputTokensAbove: threshold,
      inputPerM: num(raw.input),
      outputPerM: num(raw.output),
      cacheReadPerM: num(raw.cacheRead),
      cacheWritePerM: num(raw.cacheWrite),
    });
  }
  tiers.sort((a, b) => a.inputTokensAbove - b.inputTokensAbove);
  const provider =
    typeof model.provider === "string" && model.provider.length > 0 ? model.provider : providerHint;
  return {
    id,
    provider,
    contextWindow: typeof model.contextWindow === "number" ? model.contextWindow : undefined,
    rates: {
      inputPerM: num(cost.input),
      outputPerM: num(cost.output),
      cacheReadPerM: num(cost.cacheRead),
      cacheWritePerM: num(cost.cacheWrite),
    },
    tiers: tiers.length > 0 ? tiers : undefined,
  };
}

/**
 * 解析 Pi 目录 JSON 文档。
 * 支持两种形态：
 * 1. Pi 本机缓存 `models-store.json`：`{ "<provider>": { "models": [ ... ] } }`
 * 2. pi-ai provider data：`{ "<api>": { "chat:<modelId>": { cost: {...} } } }`
 */
export function parseCatalogDocument(raw: unknown): CatalogPriceEntry[] {
  const entries: CatalogPriceEntry[] = [];
  if (!raw || typeof raw !== "object") return entries;
  const root = raw as Record<string, unknown>;
  for (const [key, value] of Object.entries(root)) {
    if (!value || typeof value !== "object") continue;
    const container = value as Record<string, unknown>;
    if (Array.isArray(container.models)) {
      // 形态 1：{ provider: { models: [...] } }
      for (const model of container.models) {
        if (!model || typeof model !== "object") continue;
        const entry = normalizeCatalogEntry(model as Record<string, unknown>, key);
        if (entry) entries.push(entry);
      }
      continue;
    }
    // 形态 2：{ api: { "chat:model-id": { cost: {...} } } }
    for (const [modelKey, model] of Object.entries(container)) {
      if (!model || typeof model !== "object") continue;
      const modelRecord = model as Record<string, unknown>;
      if (!("cost" in modelRecord)) continue;
      const idHint = modelKey.includes(":") ? modelKey.slice(modelKey.indexOf(":") + 1) : modelKey;
      const entry = normalizeCatalogEntry(modelRecord, key, idHint);
      if (entry) entries.push(entry);
    }
  }
  return entries;
}

/** 读取 Pi 目录文件或目录（目录下的 *.json 全部合并）。 */
export function readCatalogFromDisk(target: string): CatalogPriceEntry[] {
  if (!existsSync(target)) return [];
  const stats = statSync(target);
  const files: string[] = [];
  if (stats.isDirectory()) {
    for (const name of readdirSync(target)) {
      if (!name.endsWith(".json")) continue;
      files.push(path.join(target, name));
    }
  } else {
    files.push(target);
  }
  const entries: CatalogPriceEntry[] = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf-8")) as unknown;
      entries.push(...parseCatalogDocument(parsed));
    } catch {
      // 坏文件跳过，不中断解析。
    }
  }
  return entries;
}

/** 解析 models.dev `api.json`：`{ "<provider>": { "models": { "<id>": { cost: {...} } } } }`。 */
export function parseModelsDevDocument(raw: unknown): ModelsDevEntry[] {
  const entries: ModelsDevEntry[] = [];
  if (!raw || typeof raw !== "object") return entries;
  const root = raw as Record<string, unknown>;
  for (const [provider, value] of Object.entries(root)) {
    if (!value || typeof value !== "object") continue;
    const models = (value as Record<string, unknown>).models;
    if (!models || typeof models !== "object") continue;
    for (const [modelId, model] of Object.entries(models as Record<string, unknown>)) {
      if (!model || typeof model !== "object") continue;
      const cost = ((model as Record<string, unknown>).cost ?? {}) as Record<string, unknown>;
      const id = modelId.includes("/") ? modelId : `${provider}/${modelId}`;
      entries.push({
        id,
        rates: {
          inputPerM: num(cost.input),
          outputPerM: num(cost.output),
          cacheReadPerM: num(cost.cache_read),
          cacheWritePerM: num(cost.cache_write),
        },
      });
    }
  }
  return entries;
}

/** 读取 models.dev 本地副本。 */
export function readModelsDevFromDisk(filePath: string): ModelsDevEntry[] {
  if (!existsSync(filePath)) return [];
  try {
    return parseModelsDevDocument(JSON.parse(readFileSync(filePath, "utf-8")) as unknown);
  } catch {
    return [];
  }
}

/**
 * 解析用户覆盖价格表 `prices.json`。
 * 支持 `{ "models": { "<provider/model>": { input, output, cacheRead, cacheWrite, source, updatedAt } } }`
 * 与扁平 `{ "<provider/model>": {...} }` 两种形态。
 */
export function parseUserPrices(raw: unknown): UserPriceEntry[] {
  const entries: UserPriceEntry[] = [];
  if (!raw || typeof raw !== "object") return entries;
  const root = raw as Record<string, unknown>;
  const container =
    root.models && typeof root.models === "object" ? (root.models as Record<string, unknown>) : root;
  for (const [modelId, value] of Object.entries(container)) {
    if (!value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    const tiersRaw = Array.isArray(record.tiers) ? (record.tiers as Record<string, unknown>[]) : [];
    const tiers: TierRates[] = [];
    for (const tier of tiersRaw) {
      const threshold = num(tier.inputTokensAbove);
      if (threshold <= 0) continue;
      tiers.push({
        inputTokensAbove: threshold,
        inputPerM: num(tier.input),
        outputPerM: num(tier.output),
        cacheReadPerM: num(tier.cacheRead),
        cacheWritePerM: num(tier.cacheWrite),
      });
    }
    tiers.sort((a, b) => a.inputTokensAbove - b.inputTokensAbove);
    entries.push({
      modelId,
      rates: {
        inputPerM: num(record.input),
        outputPerM: num(record.output),
        cacheReadPerM: num(record.cacheRead),
        cacheWritePerM: num(record.cacheWrite),
      },
      tiers: tiers.length > 0 ? tiers : undefined,
      source: typeof record.source === "string" ? record.source : undefined,
      updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : undefined,
    });
  }
  return entries;
}

/** 读取用户覆盖价格表文件。 */
export function readUserPricesFromDisk(filePath: string): UserPriceEntry[] {
  if (!existsSync(filePath)) return [];
  try {
    return parseUserPrices(JSON.parse(readFileSync(filePath, "utf-8")) as unknown);
  } catch {
    return [];
  }
}

function loadCatalog(options: ResolvePriceOptions): CatalogPriceEntry[] {
  if (options.catalog) return [...options.catalog];
  if (options.allowDisk === false) return [];
  const env = options.env ?? process.env;
  const target = options.modelsStorePath ?? env[MODELS_STORE_ENV];
  if (target && target.length > 0) return readCatalogFromDisk(path.resolve(target));
  return [];
}

function loadModelsDev(options: ResolvePriceOptions): ModelsDevEntry[] {
  if (options.modelsDev) return [...options.modelsDev];
  if (options.allowDisk === false) return [];
  const env = options.env ?? process.env;
  const target = options.modelsDevPath ?? env[MODELS_DEV_ENV];
  if (target && target.length > 0) return readModelsDevFromDisk(path.resolve(target));
  return [];
}

function loadUserPrices(options: ResolvePriceOptions): UserPriceEntry[] {
  if (options.userPrices) return [...options.userPrices];
  if (options.allowDisk === false) return [];
  const env = options.env ?? process.env;
  const target = options.userPricesPath ?? env[USER_PRICES_ENV];
  if (target && target.length > 0) return readUserPricesFromDisk(path.resolve(target));
  return [];
}

/** 在目录里查模型：先按 provider + id 精确匹配，再按裸 id 匹配。 */
function findCatalogEntry(
  entries: readonly CatalogPriceEntry[],
  modelId: string,
): CatalogPriceEntry | undefined {
  const { provider, bare } = splitModelId(modelId);
  if (provider) {
    const exact = entries.find(
      (entry) => entry.provider === provider && entry.id === bare,
    );
    if (exact) return exact;
  }
  return entries.find((entry) => entry.id === bare);
}

function findUserEntry(
  entries: readonly UserPriceEntry[],
  modelId: string,
): UserPriceEntry | undefined {
  const { provider, bare } = splitModelId(modelId);
  if (provider) {
    const exact = entries.find((entry) => entry.modelId === `${provider}/${bare}`);
    if (exact) return exact;
  }
  return (
    entries.find((entry) => entry.modelId === modelId) ??
    entries.find((entry) => splitModelId(entry.modelId).bare === bare)
  );
}

function findModelsDevEntry(
  entries: readonly ModelsDevEntry[],
  modelId: string,
): ModelsDevEntry | undefined {
  const { provider, bare } = splitModelId(modelId);
  if (provider) {
    const exact = entries.find((entry) => entry.id === `${provider}/${bare}`);
    if (exact) return exact;
  }
  return entries.find((entry) => splitModelId(entry.id).bare === bare);
}

/**
 * 解析模型单价。
 *
 * 来源优先级：用户覆盖（user-override）> Pi 内置目录（pi-catalog）> models.dev（models-dev）
 * > 模块内置兜底表（fallback）。全程不联网；取不到时单价为 0 且 `source` 如实标注。
 */
export function resolvePrice(modelId: string, options: ResolvePriceOptions = {}): ResolvedPrice {
  const at = options.at ?? new Date();
  const timeTier = resolveTimeTier(modelId, at);
  const timeMultiplier = timeTier === "off-peak" ? OFF_PEAK_MULTIPLIER : 1;

  let rates: PriceRates = ZERO_RATES;
  let source: PriceSource = "fallback";
  let tiers: readonly TierRates[] | undefined;
  let provider: string | undefined;
  let contextWindow: number | undefined;

  const user = findUserEntry(loadUserPrices(options), modelId);
  if (user) {
    source = "user-override";
    rates = user.rates;
    tiers = user.tiers;
    provider = splitModelId(user.modelId).provider;
  } else {
    const catalogEntry = findCatalogEntry(loadCatalog(options), modelId);
    if (catalogEntry) {
      source = "pi-catalog";
      rates = catalogEntry.rates;
      tiers = catalogEntry.tiers;
      provider = catalogEntry.provider;
      contextWindow = catalogEntry.contextWindow;
    } else {
      const modelsDevEntry = findModelsDevEntry(loadModelsDev(options), modelId);
      if (modelsDevEntry) {
        source = "models-dev";
        rates = modelsDevEntry.rates;
        provider = splitModelId(modelsDevEntry.id).provider;
      } else {
        const fallbackEntry = findCatalogEntry(FALLBACK_CATALOG, modelId);
        if (fallbackEntry) {
          source = "fallback";
          rates = fallbackEntry.rates;
          tiers = fallbackEntry.tiers;
          provider = fallbackEntry.provider;
          contextWindow = fallbackEntry.contextWindow;
        }
      }
    }
  }

  return {
    modelId,
    provider,
    inputPerM: num(rates.inputPerM),
    outputPerM: num(rates.outputPerM),
    cacheReadPerM: num(rates.cacheReadPerM),
    cacheWritePerM: num(rates.cacheWritePerM),
    source,
    tiers,
    timeTier,
    timeMultiplier,
    effectiveRates: scaleRates(rates, timeMultiplier),
    contextWindow,
  };
}

/**
 * 计价（目录估算口径，cost.totalFromProvider=false）。
 *
 * 分档：按输入 token 总量（input + cacheRead + cacheWrite，与 Pi `calculateCost()` 一致）
 * 取命中的长上下文档单价；时段：deepseek 系列按 UTC 小时在 peak / off-peak 双档间切换，
 * off-peak 单价恰为 peak 的一半。两者可叠加。
 */
export function computeCost(input: ComputeCostInput): ComputeCostResult {
  const options = input.options ?? {};
  const at = input.at ?? options.at ?? new Date();
  const price = resolvePrice(input.modelId, { ...options, at });

  const inputTokens = nonNegTokens(input.inputTokens);
  const outputTokens = nonNegTokens(input.outputTokens);
  const cacheReadTokens = nonNegTokens(input.cacheReadTokens);
  const cacheWriteTokens = nonNegTokens(input.cacheWriteTokens);
  const tierInputTokens = inputTokens + cacheReadTokens + cacheWriteTokens;

  const tier = resolveTier(tierInputTokens, price.tiers);
  const tierRates = ratesForTier(
    {
      inputPerM: price.inputPerM,
      outputPerM: price.outputPerM,
      cacheReadPerM: price.cacheReadPerM,
      cacheWritePerM: price.cacheWritePerM,
    },
    price.tiers,
    tier.index,
  );
  const rates = scaleRates(tierRates, price.timeMultiplier);

  const line = (tokens: number, ratePerM: number): CostBreakdownLine => ({
    tokens,
    ratePerM,
    cost: (tokens * ratePerM) / 1_000_000,
  });

  const breakdown: CostBreakdown = {
    tierInputTokens,
    tierInputTokensAbove: tier.inputTokensAbove,
    timeMultiplier: price.timeMultiplier,
    input: line(inputTokens, rates.inputPerM),
    output: line(outputTokens, rates.outputPerM),
    cacheRead: line(cacheReadTokens, rates.cacheReadPerM),
    cacheWrite: line(cacheWriteTokens, rates.cacheWritePerM),
  };

  const costUsd =
    breakdown.input.cost +
    breakdown.output.cost +
    breakdown.cacheRead.cost +
    breakdown.cacheWrite.cost;

  return {
    costUsd,
    source: price.source,
    tier,
    timeTier: price.timeTier,
    breakdown,
    currency: "USD",
    costBasis: "catalog-estimate",
    totalFromProvider: false,
  };
}
