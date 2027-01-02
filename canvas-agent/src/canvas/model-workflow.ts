export const WORKFLOW_ROUTE_UNSUPPORTED = "__unsupported__";

const CHANNEL_MODEL_SEPARATOR = "::";

export type ModelInputScenario = "text" | "single" | "multi";

/**
 * 一个输入场景实际使用的内部实现。
 *
 * `comfyui` 用本地工作流文件名，`runninghub` 用 RunningHub 工作流档案的稳定 id；
 * 两者不能用同一个字符串表达，否则无法区分执行器、字段 schema 和失效原因。
 * 旧的 `workflows` / `workflowRouting` 只存文件名，继续按 comfyui 解析。
 */
export type WorkflowBinding =
  | { provider: "comfyui"; workflow: string }
  | { provider: "runninghub"; profileId: string };

type ChannelModel = {
  name?: unknown;
  capability?: unknown;
  script?: unknown;
  supportsImages?: unknown;
  workflows?: unknown;
  workflowRouting?: unknown;
  workflowParams?: unknown;
  workflowBindings?: unknown;
};

type ModelChannel = {
  id?: unknown;
  models?: unknown;
  kind?: unknown;
};

export type WorkflowResolution =
  | {
      ok: true;
      workflow: string;
      scenario: ModelInputScenario;
      params: Record<string, unknown>;
      channelId?: string;
    }
  | {
      ok: false;
      reason: "unsupported" | "no-workflow";
      scenario: ModelInputScenario;
      channelId?: string;
      modelName: string;
    };

export function scenarioFromReferenceCount(count: number): ModelInputScenario {
  return count <= 0 ? "text" : count === 1 ? "single" : "multi";
}

export function encodeChannelModel(channelId: string, model: string) {
  return `${channelId}${CHANNEL_MODEL_SEPARATOR}${model.trim()}`;
}

export function decodeChannelModel(
  value: string,
): { channelId: string; model: string } | null {
  const index = String(value || "").indexOf(CHANNEL_MODEL_SEPARATOR);
  if (index < 0) return null;
  return {
    channelId: value.slice(0, index),
    model: value.slice(index + CHANNEL_MODEL_SEPARATOR.length),
  };
}

export function modelOptionName(value: string): string {
  return decodeChannelModel(String(value || ""))?.model || String(value || "");
}

/** Browser and MCP share the same stable option identity and hidden policy.
 * This is a projection of configured entries, not a health/engine probe. */
export function configuredModelCatalog(aiConfig: unknown, options: { capability?: string; includeHidden?: boolean } = {}) {
  const channels = asRecord(aiConfig).channels;
  if (!Array.isArray(channels)) return [];
  const seen = new Set<string>();
  return channels.filter(isRecord).flatMap(channel => {
    const channelId = String(channel.id || "");
    if (!channelId) return [];
    return modelsOf(channel).flatMap(model => {
      const name = typeof model.name === "string" ? model.name.trim() : "";
      const capability = String(model.capability || "text");
      const hidden = (model as Record<string, unknown>).hidden === true;
      const id = encodeChannelModel(channelId, name);
      if (!name || seen.has(id) || (hidden && !options.includeHidden) || (options.capability && capability !== options.capability)) return [];
      seen.add(id);
      return [{ id, name, capability, ...(hidden ? { hidden: true as const } : {}) }];
    });
  });
}

export function findChannelModel(
  aiConfig: unknown,
  value: string,
): { channel: ModelChannel; model: ChannelModel } | null {
  const config = asRecord(aiConfig);
  const channels = Array.isArray(config.channels)
    ? config.channels.filter(isRecord)
    : [];
  const decoded = decodeChannelModel(value);
  const name = decoded?.model || value;
  const channel = decoded
    ? channels.find((item) => String(item.id || "") === decoded.channelId)
    : channels.find((item) =>
        modelsOf(item).some((model) => String(model.name || "") === name),
      );
  const model = modelsOf(channel).find(
    (item) => String(item.name || "") === name,
  );
  return channel && model ? { channel, model } : null;
}

/** Exact model identity for new commands. Legacy display lookups can still use
 * findChannelModel, but a bare duplicate is not a valid execution identity. */
export function resolveConfiguredModelIdentity(aiConfig: unknown, value: string) {
  const raw = String(value || "").trim();
  const decoded = decodeChannelModel(raw);
  const channels = asRecord(aiConfig).channels;
  const entries = Array.isArray(channels) ? channels.filter(isRecord) : [];
  const name = decoded?.model ?? raw;
  const owners = entries.filter(channel => String(channel.id || "") && (!decoded || String(channel.id) === decoded.channelId));
  const matches = owners.flatMap(channel => modelsOf(channel).filter(model => String(model.name || "") === name).map(model => ({ channel, model, id: encodeChannelModel(String(channel.id), name) })));
  if (matches.length === 1) return { status: "resolved" as const, ...matches[0] };
  if (matches.length > 1) return { status: "ambiguous" as const, candidates: [...new Set(matches.map(match => match.id))] };
  // An old channel may have no stored inventory at all. Keep this distinct
  // from an explicitly registered empty list or a removed model.
  if (decoded && owners.length === 1 && !Array.isArray(owners[0].models) && name) return { status: "legacy-unlisted" as const, channel: owners[0], id: raw };
  return { status: "missing" as const };
}

export function modelIdentityError(value: string, status: "ambiguous" | "missing") {
  return Object.assign(new Error(status === "ambiguous"
    ? `模型「${value}」存在多个配置，请选择完整渠道模型标识`
    : `模型「${value}」未在原渠道登记，请重新选择模型`), { code: status === "ambiguous" ? "MODEL_AMBIGUOUS" : "MODEL_NOT_FOUND" });
}

/** Returns the immutable browser-side executor body attached to a model. */
export function resolveModelScript(aiConfig: unknown, value: string): string {
  return String(findChannelModel(aiConfig, value)?.model.script || "").trim();
}

export function builtinWorkflowName(value: string): string {
  const name = modelOptionName(value).trim();
  if (/^z-image$/i.test(name)) return "Z-Image.json";
  if (/^flux2-klein$/i.test(name)) return "Flux2-Klein.json";
  if (/^flashvsr-1\.1$/i.test(name)) return "custom/视频修复FlashVSR1.1.json";
  return "";
}

export function resolveWorkflowForModel(
  aiConfig: unknown,
  model: string,
  referenceCount: number,
): WorkflowResolution {
  const resolved = resolveWorkflowBindingForModel(aiConfig, model, referenceCount);
  if (!resolved.ok) return resolved;
  if (resolved.binding.provider === "comfyui") {
    const { binding, ...rest } = resolved;
    return { ...rest, workflow: binding.workflow };
  }
  return { ok: false, reason: "no-workflow", scenario: resolved.scenario,
    channelId: resolved.channelId, modelName: modelOptionName(model) };
}

export function usesWorkflowExecutor(
  aiConfig: unknown,
  value: string,
): boolean {
  const found = findChannelModel(aiConfig, value);
  if (!found) return false;
  return (
    String(found.channel.kind || "") === "comfyui" ||
    asStringArray(found.model.workflows).length > 0 ||
    Object.keys(asRecord(found.model.workflowRouting)).length > 0 ||
    // 只挂 RunningHub 绑定的模型没有本地工作流，但仍要走模型路由到云端执行器。
    Object.keys(asRecord(found.model.workflowBindings)).length > 0
  );
}

/** 读取单个场景的显式绑定；旧 routing 里的文件名不算 RunningHub 绑定。 */
function workflowBindingFor(
  model: ChannelModel,
  scenario: ModelInputScenario,
): WorkflowBinding | null {
  const bindings = asRecord(model.workflowBindings);
  const raw = bindings[scenario];
  if (!isRecord(raw)) return null;
  const provider = String(raw.provider || "");
  if (provider === "runninghub") {
    const profileId = String(raw.profileId || "").trim();
    return profileId ? { provider: "runninghub", profileId } : null;
  }
  if (provider === "comfyui") {
    const workflow = String(raw.workflow || "").trim();
    return workflow ? { provider: "comfyui", workflow } : null;
  }
  return null;
}

function asBinding(value: unknown): WorkflowBinding | null {
  if (!isRecord(value)) return null;
  const provider = String(value.provider || "");
  if (provider === "runninghub") {
    const profileId = String(value.profileId || "").trim();
    return profileId ? { provider: "runninghub", profileId } : null;
  }
  if (provider === "comfyui") {
    const workflow = String(value.workflow || "").trim();
    return workflow ? { provider: "comfyui", workflow } : null;
  }
  return null;
}

export { asBinding };

/**
 * 场景 → 内部实现的统一解析：显式绑定优先，未绑定时回落到旧的本地工作流路由。
 * RunningHub 档案不在这里校验存在性，由 Backend 执行器确认并给出可诊断错误。
 */
export function resolveWorkflowBindingForModel(
  aiConfig: unknown,
  model: string,
  referenceCount: number,
):
  | {
      ok: true;
      binding: WorkflowBinding;
      scenario: ModelInputScenario;
      params: Record<string, unknown>;
      channelId?: string;
    }
  | {
      ok: false;
      reason: "unsupported" | "no-workflow";
      scenario: ModelInputScenario;
      channelId?: string;
      modelName: string;
    } {
  const scenario = scenarioFromReferenceCount(referenceCount);
  const decoded = decodeChannelModel(String(model || ""));
  const found = findChannelModel(aiConfig, String(model || ""));
  const modelName = modelOptionName(String(model || ""));
  const channelId =
    decoded?.channelId || (found ? String(found.channel.id || "") : undefined);
  const params = found ? workflowParamsFor(found.model, scenario) : {};
  if (found) {
    // Both the display and execution must honor the exact scenario before
    // considering the legacy single-workflow video model convention.
    const routing = asRecord(found.model.workflowRouting);
    const routed = String(routing[scenario] || "").trim();
    if (routed === WORKFLOW_ROUTE_UNSUPPORTED)
      return { ok: false, reason: "unsupported", scenario, channelId, modelName };
    const explicit = workflowBindingFor(found.model, scenario);
    if (explicit) return { ok: true, binding: explicit, scenario, channelId, params };
    if (routed)
      return { ok: true, binding: { provider: "comfyui", workflow: routed }, scenario, channelId, params };
    if (String(found.model.capability || "") === "video") {
      // A legacy video model configured with just one route can use that route
      // for all inputs. Multiple conflicting routes must not be guessed.
      const candidates = (["text", "single", "multi"] as const).flatMap(key => {
        const route = String(routing[key] || "").trim();
        if (route === WORKFLOW_ROUTE_UNSUPPORTED) return [];
        const binding = workflowBindingFor(found.model, key) ||
          (route ? { provider: "comfyui" as const, workflow: route } : null);
        return binding ? [binding] : [];
      });
      const unique = new Map(candidates.map(binding => [JSON.stringify(binding), binding]));
      if (unique.size === 1) return { ok: true, binding: [...unique.values()][0], scenario, channelId, params };
      if (unique.size > 1) return { ok: false, reason: "no-workflow", scenario, channelId, modelName };
    }
    const workflows = asStringArray(found.model.workflows);
    if (workflows.length)
      return {
        ok: true,
        binding: { provider: "comfyui", workflow: workflows[0] },
        scenario,
        channelId,
        params,
      };
  }
  const builtin = decoded && !found ? "" : builtinWorkflowName(model);
  if (builtin)
    return {
      ok: true,
      binding: { provider: "comfyui", workflow: builtin },
      scenario,
      channelId,
      params: {},
    };
  return { ok: false, reason: "no-workflow", scenario, channelId, modelName };
}

/** 模型是否把某个输入场景指向 RunningHub 工作流档案。 */
export function usesRunningHubBinding(
  aiConfig: unknown,
  model: string,
  referenceCount: number,
): boolean {
  const resolved = resolveWorkflowBindingForModel(
    aiConfig,
    model,
    referenceCount,
  );
  return resolved.ok && resolved.binding.provider === "runninghub";
}

export function workflowParamsFor(
  model: ChannelModel,
  scenario: ModelInputScenario,
): Record<string, unknown> {
  return { ...asRecord(asRecord(model.workflowParams)[scenario]) };
}

export function workflowResolutionMessage(
  result: Extract<WorkflowResolution, { ok: false }>,
): string {
  const scenario = { text: "文生图", single: "单图", multi: "多图" }[
    result.scenario
  ];
  return result.reason === "unsupported"
    ? `模型「${result.modelName}」不支持${scenario}输入，请改用其它模型或调整模型配置`
    : `模型「${result.modelName}」没有可用的本地实现，请到模型设置里完成配置`;
}

function modelsOf(channel: ModelChannel | undefined): ChannelModel[] {
  return Array.isArray(channel?.models) ? channel.models.filter(isRecord) : [];
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Shared model capability contract. Missing fields remain unknown; consumer defaults are separate. */
export type ModelVideoCapabilities = {
  videoRatios?: string[];
  videoResolutions?: string[];
  generateAudio?: boolean;
  tailFrameChain?: boolean;
  maxVideoSeconds?: number;
  /** 模型级提示词字数硬上限（影策 VideoReferenceConfig.PromptMaxChars，按码点/RuneCount 计）。 */
  promptMaxChars?: number;
};

export function capabilityStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return items.length === value.length ? items.slice() : undefined;
}

function booleanOf(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * 画幅选项归一到影策/DramaModelOption 契约的裸 "16:9" 形式。
 * H3 下拉选项是 "16:9 (Widescreen)" 这类带后缀写法，直接登记会让设置页按
 * "16:9" 比对时永远不匹配、误报「不支持画幅」。只保留能解析出比例的项，
 * "原图比例" 这种非比例选项不属于 videoRatios 的可枚举取值，不登记。
 */
export function canonicalVideoRatios(value: unknown): string[] | undefined {
  const options = capabilityStringArray(value);
  if (!options) return undefined;
  const out: string[] = [];
  for (const option of options) {
    const match = /^(\d+)\s*:\s*(\d+)/.exec(option.trim());
    if (!match) continue;
    const a = Number(match[1]);
    const b = Number(match[2]);
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a <= 0 || b <= 0) continue;
    const gcd = (x: number, y: number): number => (y ? gcd(y, x % y) : x);
    const divisor = gcd(a, b);
    const canonical = `${a / divisor}:${b / divisor}`;
    if (!out.includes(canonical)) out.push(canonical);
  }
  return out;
}

/** 从一个记录里原样读取全部能力字段（兼容引擎 snake_case 与影策 camelCase）。
 * 只做类型校验与画幅归一，不做任何猜测/补默认；非法或缺失的键一律不返回。
 */
export function normalizeVideoCapabilities(record: unknown): ModelVideoCapabilities {
  if (!isRecord(record)) return {};
  const out: ModelVideoCapabilities = {};
  const ratios = canonicalVideoRatios(record.videoRatios ?? record.video_ratios);
  if (ratios?.length) out.videoRatios = ratios;
  const resolutions = capabilityStringArray(record.videoResolutions ?? record.video_resolutions);
  if (resolutions) out.videoResolutions = resolutions;
  const generateAudio = booleanOf(record.generateAudio ?? record.generate_audio);
  if (generateAudio !== undefined) out.generateAudio = generateAudio;
  const tailFrameChain = booleanOf(record.tailFrameChain ?? record.tail_frame_chain);
  if (tailFrameChain !== undefined) out.tailFrameChain = tailFrameChain;
  const maxVideoSeconds = positiveNumber(record.maxVideoSeconds ?? record.max_video_seconds);
  if (maxVideoSeconds !== undefined) out.maxVideoSeconds = maxVideoSeconds;
  const promptMaxChars = positiveInt(record.promptMaxChars ?? record.prompt_max_chars);
  if (promptMaxChars !== undefined) out.promptMaxChars = promptMaxChars;
  return out;
}

/** Compatibility default for native H3 reference audio slots; not a declared provider capability. */
export const DEFAULT_VIDEO_MAX_AUDIOS = 3;
export function normalizeMaxAudios(value: unknown): number | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  if (String(value).trim() === "") return undefined;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}
export function isAudioReferenceMode(taskMode: unknown): boolean {
  return String(taskMode || "").toLowerCase() === "ref2va";
}
/** Configured capabilities only, no engine probe, no implicit audio/default claims. */
export function configuredModelCapabilities(config: unknown, modelId: string) {
  const found = findChannelModel(config, modelId);
  if (!found) return {};
  const record = asRecord(found.model);
  const maxAudios = normalizeMaxAudios(record.maxAudios);
  return {
    ...normalizeVideoCapabilities(record),
    ...(maxAudios !== undefined ? { maxAudios } : {}),
    ...(typeof record.supportsImages === "boolean" ? { supportsImages: record.supportsImages } : {}),
  };
}
