import { apiKeyFor, inputLimitFor, providerNameFor, type DiscoveredModel, type LocalServerConfig } from "../../core/config.js";
import type { FoundServer } from "../../core/scan.js";

/** The slice of OpenCode's `provider` config entry this plugin writes (see @opencode-ai/sdk `Config`). */
export interface OpenCodeProvider {
  name: string;
  npm: string;
  options: { baseURL: string; apiKey: string; timeout: false };
  models: Record<string, OpenCodeModel>;
}

export interface OpenCodeModel {
  name: string;
  tool_call: boolean;
  reasoning: boolean;
  attachment: boolean;
  temperature: boolean;
  limit: { context: number; output: number };
  modalities: { input: Array<"text" | "image">; output: Array<"text"> };
  cost: { input: number; output: number };
}

/**
 * OpenCode 1.x: the published 1.x config types only know `limit.{context,output}`. Where requests share
 * one KV pool the window OpenCode plans with is lowered to what one request may fill, so it compacts
 * early enough for a parallel request (the compaction summary, a sub-agent) to still find room.
 */
export function toOpenCodeModel(m: DiscoveredModel, config: Pick<LocalServerConfig, "parallelHeadroom">): OpenCodeModel {
  const context = inputLimitFor(m, config) ?? m.contextWindow;
  return {
    name: m.name ?? m.id,
    // Local agents are used for coding: expose tools. Servers that can't do tool calls fail loudly.
    tool_call: true,
    reasoning: m.reasoning,
    attachment: !!m.vision,
    temperature: true,
    limit: { context, output: Math.min(m.maxTokens, context) },
    modalities: { input: m.vision ? ["text", "image"] : ["text"], output: ["text"] },
    cost: { input: 0, output: 0 },
  };
}

export function toOpenCodeProvider(found: FoundServer, config: LocalServerConfig): OpenCodeProvider {
  const { server, models } = found;
  return {
    name: providerNameFor(server),
    npm: "@ai-sdk/openai-compatible",
    options: {
      baseURL: server.baseUrl,
      apiKey: apiKeyFor(server.host, server.port, config),
      // Local prefill of a long prompt can take minutes: don't let the default 5 min timeout cut it.
      timeout: false,
    },
    models: Object.fromEntries(models.map((m) => [m.id, toOpenCodeModel(m, config)])),
  };
}

// --- OpenCode 2.x -----------------------------------------------------------------------------
// The 2.x plugin API (setup + ctx.provider.transform) takes Provider.Info / Model.Info records.
// Shapes follow @opencode/schema (packages/schema/src/provider.ts and model.ts at v2.2.6); plain
// objects are enough, the branded ids are ordinary strings at runtime.

export interface V2ModelInfo {
  id: string;
  modelID: string;
  providerID: string;
  name: string;
  capabilities: { tools: boolean; input: string[]; output: string[]; temperature: boolean };
  compatibility: { maxTokensField: "max_tokens" };
  variants: never[];
  time: { released: number };
  cost: never[];
  status: "active";
  enabled: boolean;
  /** `input`: how much of `context` one request may fill (OpenCode compacts against it). */
  limit: { context: number; input?: number; output: number };
}

export interface V2ProviderInfo {
  id: string;
  name: string;
  activation: "enabled";
  package: string;
  settings: { baseURL: string; apiKey: string; timeout: false };
}

export interface V2ProviderEntry {
  info: V2ProviderInfo;
  models: V2ModelInfo[];
}

/**
 * OpenCode 2.x has `limit.input`: compaction runs against it while a single request can still use the
 * whole `context`. Set only where parallel requests share one KV pool (see [inputLimitFor]).
 */
export function v2Limit(m: DiscoveredModel, config: Pick<LocalServerConfig, "parallelHeadroom">): V2ModelInfo["limit"] {
  const input = inputLimitFor(m, config);
  return input === undefined
    ? { context: m.contextWindow, output: m.maxTokens }
    : { context: m.contextWindow, input, output: Math.min(m.maxTokens, input) };
}

export function toV2Entry(found: FoundServer, config: LocalServerConfig): V2ProviderEntry {
  const { server, models, providerId } = found;
  return {
    info: {
      id: providerId,
      name: providerNameFor(server),
      activation: "enabled",
      package: "@opencode/ai/providers/openai-compatible",
      settings: {
        baseURL: server.baseUrl,
        apiKey: apiKeyFor(server.host, server.port, config),
        // Long local prefills must not hit the default request timeout.
        timeout: false,
      },
    },
    models: models.map((m) => ({
      id: m.id,
      modelID: m.id,
      providerID: providerId,
      name: m.name ?? m.id,
      capabilities: {
        tools: true,
        input: m.vision ? ["text", "image"] : ["text"],
        output: ["text"],
        temperature: true,
      },
      compatibility: { maxTokensField: "max_tokens" },
      variants: [],
      time: { released: 0 },
      cost: [],
      status: "active",
      enabled: true,
      limit: v2Limit(m, config),
    })),
  };
}
