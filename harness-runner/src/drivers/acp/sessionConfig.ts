// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import type {
  LoadSessionResponse,
  NewSessionResponse,
  SessionConfigOption,
  SessionConfigSelectGroup,
  SessionConfigSelectOption,
} from "@agentclientprotocol/sdk";

import type { AgentProviderModel } from "../../protocol/types.js";

const MAX_MODELS = 256;
const MAX_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 160;

export interface AcpSessionModeOption {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface ParsedAcpSessionConfig {
  readonly hasConfigOptions: boolean;
  readonly models: AgentProviderModel[];
  readonly modelConfigId?: string;
  readonly currentModel?: string;
  readonly usesLegacyModelSet: boolean;
  readonly thoughtLevelConfigId?: string;
  readonly supportedEfforts: string[];
  readonly currentThoughtLevel?: string;
  readonly modeConfigId?: string;
  readonly currentModeId?: string;
  readonly availableModes: ReadonlyArray<AcpSessionModeOption>;
  readonly usesLegacySessionModes: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function boundedOpaqueId(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_ID_LENGTH ? trimmed : undefined;
}

function boundedName(value: string | null | undefined, fallback: string): string {
  const trimmed = (value ?? "").trim().slice(0, MAX_NAME_LENGTH);
  return trimmed || fallback;
}

/**
 * Mistral Vibe 3.1 sends its reasoning level under `thinking`, a category ACP reserves
 * but never defined, in addition to the standard `thought_level`.
 */
export function isAcpThoughtLevelOption(
  option: Pick<SessionConfigOption, "category" | "type" | "id">,
): boolean {
  if (option.type !== "select") return false;
  return (
    option.category === "thought_level" ||
    option.category === "thinking" ||
    option.id === "thought_level" ||
    option.id === "reasoning_effort"
  );
}

export function flattenSelectOptions(
  options: ReadonlyArray<SessionConfigSelectOption | SessionConfigSelectGroup>,
): SessionConfigSelectOption[] {
  const out: SessionConfigSelectOption[] = [];
  for (const entry of options) {
    if ("options" in entry && Array.isArray(entry.options)) {
      for (const nested of entry.options) {
        out.push(nested);
      }
    } else if ("value" in entry && typeof entry.value === "string") {
      out.push(entry);
    }
  }
  return out;
}

interface ModelMetaReasoningInfo {
  readonly supportsReasoning: boolean;
  readonly supportedEfforts?: ReadonlyArray<string>;
  readonly defaultEffort?: string;
}

function extractModelMetaReasoning(meta: unknown): ModelMetaReasoningInfo | undefined {
  if (!isRecord(meta)) return undefined;
  if (meta.supportsReasoningEffort === false) {
    return { supportsReasoning: false };
  }
  if (!Array.isArray(meta.reasoningEfforts)) return undefined;
  const efforts: string[] = [];
  const seen = new Set<string>();
  for (const entry of meta.reasoningEfforts) {
    const val = isRecord(entry) ? asString(entry.value) : asString(entry);
    const id = val ? boundedOpaqueId(val) : undefined;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    efforts.push(id);
  }
  const defaultEffort = asString(meta.reasoningEffort);
  return {
    supportsReasoning: efforts.length > 0,
    ...(efforts.length > 0 ? { supportedEfforts: efforts } : {}),
    ...(defaultEffort && efforts.includes(defaultEffort) ? { defaultEffort } : {}),
  };
}

export function parseAcpSessionConfig(
  response: NewSessionResponse | LoadSessionResponse | Record<string, unknown>,
  opts?: { readonly defaultSupportsReasoning?: boolean },
): ParsedAcpSessionConfig {
  const defaultSupportsReasoning = opts?.defaultSupportsReasoning ?? true;
  const rawConfigOptions = (response as { configOptions?: unknown }).configOptions;
  const hasConfigOptions = Array.isArray(rawConfigOptions) && rawConfigOptions.length > 0;
  const configOptions: ReadonlyArray<SessionConfigOption> = Array.isArray(rawConfigOptions)
    ? (rawConfigOptions as ReadonlyArray<SessionConfigOption>)
    : [];

  const selectOptions = configOptions.filter(
    (opt): opt is Extract<SessionConfigOption, { type: "select" }> =>
      opt.type === "select" && Array.isArray(opt.options),
  );

  const thoughtOpt =
    selectOptions.find((opt) => opt.category === "thought_level") ??
    selectOptions.find((opt) => isAcpThoughtLevelOption(opt));
  const supportedEfforts = thoughtOpt
    ? Array.from(
        new Set(
          flattenSelectOptions(thoughtOpt.options)
            .map((o) => o.value.trim())
            .filter((v) => v.length > 0),
        ),
      )
    : [];
  const currentThoughtLevel = thoughtOpt?.currentValue || undefined;

  const modelOpt =
    selectOptions.find((opt) => opt.category === "model") ??
    selectOptions.find((opt) => opt.id === "model" || opt.id.toLowerCase().includes("model"));

  const rawModels = (response as Record<string, unknown>).models;
  const legacyModelMetaById = new Map<string, Record<string, unknown>>();
  if (isRecord(rawModels) && Array.isArray(rawModels.availableModels)) {
    for (const entry of rawModels.availableModels) {
      if (!isRecord(entry)) continue;
      const id = asString(entry.modelId) ?? asString(entry.id);
      if (id && isRecord(entry._meta)) {
        legacyModelMetaById.set(id, entry._meta);
      }
    }
  }

  const models: AgentProviderModel[] = [];
  const seen = new Set<string>();
  let usesLegacyModelSet = false;
  let currentModel: string | undefined;

  if (modelOpt) {
    currentModel = asString(modelOpt.currentValue);
    for (const opt of flattenSelectOptions(modelOpt.options)) {
      if (models.length >= MAX_MODELS) break;
      const id = boundedOpaqueId(opt.value);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const metaReasoning = extractModelMetaReasoning(legacyModelMetaById.get(id));
      const modelEfforts = metaReasoning
        ? metaReasoning.supportedEfforts
        : supportedEfforts.length > 0
          ? supportedEfforts
          : undefined;
      const modelDefaultEffort = metaReasoning
        ? metaReasoning.defaultEffort
        : currentThoughtLevel;
      const supportsReasoning = metaReasoning
        ? metaReasoning.supportsReasoning
        : defaultSupportsReasoning || (modelEfforts !== undefined && modelEfforts.length > 0);
      models.push({
        id,
        display_name: boundedName(opt.name, id),
        supports_reasoning: supportsReasoning,
        ...(modelEfforts && modelEfforts.length > 0 ? { supported_efforts: [...modelEfforts] } : {}),
        ...(modelDefaultEffort && modelEfforts?.includes(modelDefaultEffort)
          ? { default_effort: modelDefaultEffort }
          : !metaReasoning && currentThoughtLevel
            ? { default_effort: currentThoughtLevel }
            : {}),
        ...(currentModel === id ? { is_default: true } : {}),
      });
    }
  }

  // Fallback for legacy ACP servers exposing `models.availableModels`.
  if (models.length === 0 && isRecord(rawModels)) {
    const legacyModels = rawModels;
    const currentModelId = asString(legacyModels.currentModelId);
    const available = Array.isArray(legacyModels.availableModels)
      ? legacyModels.availableModels
      : [];
    if (available.length > 0) {
      usesLegacyModelSet = true;
      currentModel = currentModelId;
    }
    for (const entry of available) {
      if (models.length >= MAX_MODELS) break;
      if (!isRecord(entry)) continue;
      const rawId = asString(entry.modelId) ?? asString(entry.id);
      const id = rawId ? boundedOpaqueId(rawId) : undefined;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const metaReasoning = extractModelMetaReasoning(entry._meta);
      const modelEfforts = metaReasoning
        ? metaReasoning.supportedEfforts
        : supportedEfforts.length > 0
          ? supportedEfforts
          : undefined;
      const modelDefaultEffort = metaReasoning
        ? metaReasoning.defaultEffort
        : currentThoughtLevel;
      const supportsReasoning = metaReasoning
        ? metaReasoning.supportsReasoning
        : defaultSupportsReasoning || (modelEfforts !== undefined && modelEfforts.length > 0);
      models.push({
        id,
        display_name: boundedName(asString(entry.name), id),
        supports_reasoning: supportsReasoning,
        ...(modelEfforts && modelEfforts.length > 0 ? { supported_efforts: [...modelEfforts] } : {}),
        ...(modelDefaultEffort ? { default_effort: modelDefaultEffort } : {}),
        ...(currentModelId === id ? { is_default: true } : {}),
      });
    }
  }

  // Session mode parsing: prefer `configOptions` with category="mode" / "collaboration_mode",
  // falling back to legacy `response.modes.availableModes`.
  const modeOpt =
    selectOptions.find((opt) => opt.category === "collaboration_mode") ??
    selectOptions.find((opt) => opt.category === "mode");

  const availableModes: AcpSessionModeOption[] = [];
  let modeConfigId: string | undefined;
  let currentModeId: string | undefined;
  let usesLegacySessionModes = false;

  if (modeOpt) {
    modeConfigId = modeOpt.id;
    currentModeId = asString(modeOpt.currentValue);
    const seenModes = new Set<string>();
    for (const opt of flattenSelectOptions(modeOpt.options)) {
      const id = boundedOpaqueId(opt.value);
      if (!id || seenModes.has(id)) continue;
      seenModes.add(id);
      availableModes.push({
        id,
        name: boundedName(opt.name, id),
        ...(asString(opt.description) ? { description: asString(opt.description) } : {}),
      });
    }
  } else {
    const rawModes = (response as Record<string, unknown>).modes;
    if (isRecord(rawModes) && Array.isArray(rawModes.availableModes)) {
      usesLegacySessionModes = true;
      currentModeId = asString(rawModes.currentModeId);
      const seenModes = new Set<string>();
      for (const entry of rawModes.availableModes) {
        if (!isRecord(entry)) continue;
        const rawId = asString(entry.id);
        const id = rawId ? boundedOpaqueId(rawId) : undefined;
        if (!id || seenModes.has(id)) continue;
        seenModes.add(id);
        availableModes.push({
          id,
          name: boundedName(asString(entry.name), id),
          ...(asString(entry.description) ? { description: asString(entry.description) } : {}),
        });
      }
    }
  }

  return {
    hasConfigOptions,
    models,
    ...(modelOpt ? { modelConfigId: modelOpt.id } : {}),
    ...(currentModel ? { currentModel } : {}),
    usesLegacyModelSet,
    ...(thoughtOpt ? { thoughtLevelConfigId: thoughtOpt.id } : {}),
    ...(currentThoughtLevel ? { currentThoughtLevel } : {}),
    supportedEfforts,
    ...(modeConfigId ? { modeConfigId } : {}),
    ...(currentModeId ? { currentModeId } : {}),
    availableModes,
    usesLegacySessionModes,
  };
}

export function findPlanModeId(config: ParsedAcpSessionConfig): string | undefined {
  const exact = config.availableModes.find(
    (m) => m.id.toLowerCase() === "plan" || m.name.toLowerCase() === "plan",
  );
  if (exact) return exact.id;
  const fuzzy = config.availableModes.find(
    (m) => /\bplan\b/i.test(m.id) || /\bplan\b/i.test(m.name),
  );
  return fuzzy?.id;
}

export function findDefaultModeId(config: ParsedAcpSessionConfig): string | undefined {
  const exact = config.availableModes.find((m) =>
    ["default", "code", "agent", "ask", "build"].includes(m.id.toLowerCase()),
  );
  if (exact) return exact.id;
  const nonPlan = config.availableModes.find(
    (m) => !/\bplan\b/i.test(m.id) && !/\bplan\b/i.test(m.name),
  );
  return nonPlan?.id;
}
