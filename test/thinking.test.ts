import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, thinkingVariants, type DiscoveredModel, type DiscoveredServer } from "../core/config.js";
import { discoverModels, thinkingFromProps } from "../core/detectors.js";
import type { LiveOrigin } from "../core/discovery.js";
import { sameModels, type FoundServer } from "../core/scan.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension, { piThinkingFields } from "../extensions/pi-local-server/index.js";
import { toOpenCodeProvider, toV2Entry, v1Variants } from "../opencode/src/provider.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(routes: Record<string, unknown>): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const key = url.pathname + url.search;
    return key in routes ? new Response(JSON.stringify(routes[key]), { status: 200 }) : new Response("{}", { status: 404 });
  }) as typeof fetch;
}

const config = loadConfig({});
const live = (extra: Partial<LiveOrigin>): LiveOrigin => ({
  origin: "http://100.64.0.5:8080",
  host: "100.64.0.5",
  port: 8080,
  latencyMs: 1,
  ...extra,
});

/** Shape of a recent llama.cpp `/props` (`chat_template_caps`), anonymised. */
const llamaCaps = {
  supports_reasoning_effort: true,
  supports_tool_calls: true,
  reasoning_effort_levels: ["low", "high", "xhigh"],
  reasoning_effort_rejected: ["minimal", "medium", "max"],
};

describe("thinking controls from /props", () => {
  it("takes the levels the template renders, never the rejected ones, and can switch thinking off", () => {
    assert.deepEqual(thinkingFromProps({ chat_template_caps: llamaCaps }), {
      off: "reasoning_effort",
      levels: ["low", "high", "xhigh"],
    });
  });

  it("a server that supports reasoning_effort but lists no levels only offers 'off'", () => {
    assert.deepEqual(thinkingFromProps({ chat_template_caps: { supports_reasoning_effort: true } }), {
      off: "reasoning_effort",
      levels: [],
    });
  });

  it("an older server: the template's enable_thinking switch", () => {
    assert.deepEqual(thinkingFromProps({ chat_template: "{% if enable_thinking %}<think>{% endif %}" }), {
      off: "enable_thinking",
      levels: [],
    });
  });

  it("a level list that rejects 'none' gives levels without an off switch", () => {
    const caps = { supports_reasoning_effort: true, reasoning_effort_levels: ["low", "high"], reasoning_effort_rejected: ["none"] };
    assert.deepEqual(thinkingFromProps({ chat_template_caps: caps }), { levels: ["low", "high"] });
  });

  it("nothing advertised: no controls", () => {
    assert.equal(thinkingFromProps({ chat_template: "plain", chat_template_caps: { supports_tools: true } }), undefined);
    assert.equal(thinkingFromProps(null), undefined);
  });
});

describe("thinking controls on discovered models", () => {
  it("single-model server: from /props, and the model is marked as reasoning", async () => {
    const props = { default_generation_settings: { n_ctx: 32768 }, chat_template_caps: llamaCaps };
    stubFetch({ "/props": props });
    const [m] = await discoverModels(live({ llamaProps: props, v1Models: { data: [{ id: "plain-name" }] } }), "llamacpp", "100.64.0.5:8080", config);
    assert.deepEqual(m!.thinking, { off: "reasoning_effort", levels: ["low", "high", "xhigh"] });
    assert.equal(m!.reasoning, true);
  });

  it("router mode: only a loaded model's own /props, an unloaded one is never asked", async () => {
    const routerProps = { role: "router", default_generation_settings: { n_ctx: 0 } };
    stubFetch({
      "/props": routerProps,
      "/props?model=loaded": { default_generation_settings: { n_ctx: 8192 }, chat_template_caps: llamaCaps },
    });
    const models = await discoverModels(
      live({
        llamaProps: routerProps,
        v1Models: {
          data: [
            { id: "loaded", status: { value: "loaded", args: ["--ctx-size", "8192"] } },
            { id: "unloaded", status: { value: "unloaded", args: ["--ctx-size", "8192"] } },
          ],
        },
      }),
      "llamacpp",
      "100.64.0.5:8080",
      config,
    );
    const byId = Object.fromEntries(models.map((m) => [m.id, m]));
    assert.deepEqual(byId.loaded!.thinking?.levels, ["low", "high", "xhigh"]);
    assert.equal(byId.unloaded!.thinking, undefined);
  });
});

const base: DiscoveredModel = { id: "m", contextWindow: 32768, contextSource: "server", maxTokens: 16384, reasoning: true };

describe("variants", () => {
  it("'none' first, then each level, as request body fields", () => {
    assert.deepEqual(thinkingVariants({ thinking: { off: "reasoning_effort", levels: ["low", "high"] } }), [
      { id: "none", body: { reasoning_effort: "none" } },
      { id: "low", body: { reasoning_effort: "low" } },
      { id: "high", body: { reasoning_effort: "high" } },
    ]);
    assert.deepEqual(thinkingVariants({ thinking: { off: "enable_thinking", levels: [] } }), [
      { id: "none", body: { chat_template_kwargs: { enable_thinking: false } } },
    ]);
    assert.deepEqual(thinkingVariants({}), []);
  });

  const server: DiscoveredServer = {
    type: "llamacpp",
    label: "llama.cpp",
    host: "100.64.0.5",
    port: 8080,
    origin: "http://100.64.0.5:8080",
    baseUrl: "http://100.64.0.5:8080/v1",
    latencyMs: 1,
    source: "tailscale",
  };
  const found: FoundServer = {
    providerId: "local-llamacpp-100-64-0-5-8080",
    server,
    models: [{ ...base, thinking: { off: "reasoning_effort", levels: ["low", "xhigh"] } }, { ...base, id: "plain", reasoning: false }],
  };

  it("OpenCode 2.x: Model.Variant entries with a request body", () => {
    const entry = toV2Entry(found, config);
    assert.deepEqual(entry.models[0]!.variants, [
      { id: "none", body: { reasoning_effort: "none" } },
      { id: "low", body: { reasoning_effort: "low" } },
      { id: "xhigh", body: { reasoning_effort: "xhigh" } },
    ]);
    assert.deepEqual(entry.models[1]!.variants, []);
  });

  it("OpenCode 1.x: variants as provider options (the AI SDK's reasoningEffort)", () => {
    const p = toOpenCodeProvider(found, config);
    assert.deepEqual(p.models.m!.variants, {
      none: { reasoningEffort: "none" },
      low: { reasoningEffort: "low" },
      xhigh: { reasoningEffort: "xhigh" },
    });
    assert.equal("variants" in p.models.plain!, false);
    assert.deepEqual(v1Variants({ ...base, thinking: { off: "enable_thinking", levels: [] } }), {
      none: { chat_template_kwargs: { enable_thinking: false } },
    });
  });

  it("a server that changes its levels makes the providers reload", () => {
    const a = { ...base, thinking: { off: "reasoning_effort" as const, levels: ["low", "high"] } };
    assert.equal(sameModels([a], [{ ...a }]), true);
    assert.equal(sameModels([a], [{ ...a, thinking: { off: "reasoning_effort", levels: ["low"] } }]), false);
    assert.equal(sameModels([a], [base]), false);
  });
});

describe("Pi: /thinking offers what the server accepts", () => {
  it("server effort levels: same-named Pi levels, off = 'none', the rest hidden", () => {
    const f = piThinkingFields({ ...base, thinking: { off: "reasoning_effort", levels: ["low", "high", "xhigh"] } });
    assert.equal(f.reasoning, true);
    assert.deepEqual(f.thinkingLevelMap, { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh", max: null });
    assert.deepEqual(f.compat, { supportsReasoningEffort: true, thinkingFormat: "openai" });
  });

  it("levels without an off switch hide 'off'", () => {
    const f = piThinkingFields({ ...base, thinking: { levels: ["low", "high"] } });
    assert.equal(f.thinkingLevelMap?.off, null);
  });

  it("on/off only: chat_template_kwargs.enable_thinking, one 'on' level", () => {
    const f = piThinkingFields({ ...base, thinking: { off: "reasoning_effort", levels: [] } });
    assert.deepEqual(f.thinkingLevelMap, { minimal: null, low: null, high: null, xhigh: null, max: null });
    assert.deepEqual(f.compat, {
      supportsReasoningEffort: false,
      thinkingFormat: "chat-template",
      chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } },
    });
  });

  it("nothing published: unchanged, no effort sent", () => {
    assert.deepEqual(piThinkingFields({ ...base, reasoning: false }), { reasoning: false, compat: { supportsReasoningEffort: false } });
  });

  it("follows the model that is online now: a server restarted with another model re-registers its levels", async () => {
    process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-thinking-"));
    process.env.PI_LOCAL_SERVER_NO_LAN = "1";
    process.env.PI_LOCAL_SERVER_NO_TAILSCALE = "1";
    let caps: Record<string, unknown> = llamaCaps;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.host !== "127.0.0.1:8080") throw new TypeError("connection refused");
      const routes: Record<string, unknown> = {
        "/v1/models": { data: [{ id: "m" }] },
        "/props": { default_generation_settings: { n_ctx: 32768 }, chat_template_caps: caps },
      };
      return url.pathname in routes ? new Response(JSON.stringify(routes[url.pathname]), { status: 200 }) : new Response("{}", { status: 404 });
    }) as typeof fetch;

    const maps: Array<Record<string, unknown> | undefined> = [];
    const handlers = new Map<string, (e: unknown, c: unknown) => Promise<void> | void>();
    try {
      await extension({
        registerProvider: (_id: string, cfg: { models: Array<{ thinkingLevelMap?: Record<string, unknown> }> }) => {
          maps.push(cfg.models[0]?.thinkingLevelMap);
        },
        unregisterProvider: () => {},
        registerCommand: () => {},
        exec: async () => ({ stdout: "" }),
        on: (name: string, h: (e: unknown, c: unknown) => Promise<void> | void) => {
          handlers.set(name, h);
          return () => {};
        },
      } as never);
      assert.equal(maps.at(-1)?.xhigh, "xhigh");

      // The server now runs a model whose template only knows low/medium/high.
      caps = { supports_reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high"] };
      const ctx = { hasUI: false, ui: { notify: () => {} } };
      await handlers.get("model_select")!({ model: { provider: "local-llamacpp-127-0-0-1-8080", id: "m" } }, ctx);
      assert.deepEqual(maps.at(-1), { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null });
    } finally {
      delete process.env.PI_LOCAL_SERVER_NO_LAN;
      delete process.env.PI_LOCAL_SERVER_NO_TAILSCALE;
    }
  });
});
