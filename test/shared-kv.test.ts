import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "@opencode-ai/plugin";
import { loadCache, saveCache } from "../core/cache.js";
import {
  CACHE_VERSION,
  inputLimitFor,
  loadConfig,
  sharesKvPool,
  type DiscoveredModel,
  type DiscoveredServer,
} from "../core/config.js";
import { discoverModels } from "../core/detectors.js";
import type { LiveOrigin } from "../core/discovery.js";
import { sameModels, type FoundServer } from "../core/scan.js";
import extension from "../extensions/pi-local-server/index.js";
import { applyCompaction, applyToConfig, overridesFromOptions } from "../opencode/src/index.js";
import { toOpenCodeProvider, toV2Entry } from "../opencode/src/provider.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.PI_LOCAL_SERVER_PARALLEL_HEADROOM;
});

/** Serve canned JSON per path (query included); anything else is a 404. */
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

const singleModel = (n_ctx: number, total_slots?: number) => ({
  default_generation_settings: { n_ctx },
  ...(total_slots === undefined ? {} : { total_slots }),
});

async function discover(props: unknown, v1Models: unknown = { data: [{ id: "big-model" }] }): Promise<DiscoveredModel[]> {
  stubFetch({ "/props": props });
  return discoverModels(live({ v1Models, llamaProps: props }), "llamacpp", "100.64.0.5:8080", config);
}

const server: DiscoveredServer = {
  type: "llamacpp",
  label: "llama.cpp",
  host: "100.64.0.5",
  port: 8080,
  origin: "http://100.64.0.5:8080",
  baseUrl: "http://100.64.0.5:8080/v1",
  latencyMs: 3,
  source: "tailscale",
};
const foundWith = (models: DiscoveredModel[]): FoundServer => ({ providerId: "local-llamacpp-100-64-0-5-8080", server, models });

describe("shared KV pool detection (llama.cpp single model)", () => {
  it("reads total_slots and cannot tell whether the pool is shared", async () => {
    const [m] = await discover(singleModel(524288, 4));
    assert.equal(m!.contextWindow, 524288);
    assert.equal(m!.parallelSlots, 4);
    assert.equal(m!.sharedKv, null);
    assert.equal(sharesKvPool(m!), true);
  });

  it("a single slot has nothing to share", async () => {
    const [m] = await discover(singleModel(524288, 1));
    assert.equal(m!.parallelSlots, 1);
    assert.equal(m!.sharedKv, false);
    assert.equal(sharesKvPool(m!), false);
  });

  it("a server that does not report slots keeps today's behaviour", async () => {
    const [m] = await discover(singleModel(32768));
    assert.equal(m!.parallelSlots, undefined);
    assert.equal(m!.sharedKv, undefined);
    assert.equal(inputLimitFor(m!, config), undefined);
  });
});

describe("shared KV pool detection (router mode: launch args are certain)", () => {
  const routerModel = (args: string[]) => ({
    data: [{ id: "router-model", status: { value: "unloaded", args }, context_length: 1_000_000 }],
  });
  const routerProps = { role: "router", default_generation_settings: { n_ctx: 0 } };

  it("-np 4 --kv-unified: one shared pool", async () => {
    const [m] = await discover(routerProps, routerModel(["--ctx-size", "524288", "-np", "4", "--kv-unified"]));
    assert.equal(m!.contextWindow, 524288);
    assert.equal(m!.parallelSlots, 4);
    assert.equal(m!.sharedKv, true);
    assert.equal(inputLimitFor(m!, config), 393216);
  });

  it("-np 4 without --kv-unified: separate slots, context is ctx/4 as before, no limit.input", async () => {
    const [m] = await discover(routerProps, routerModel(["--ctx-size", "524288", "-np", "4"]));
    assert.equal(m!.contextWindow, 131072);
    assert.equal(m!.parallelSlots, 4);
    assert.equal(m!.sharedKv, false);
    assert.equal(inputLimitFor(m!, config), undefined);
  });

  it("neither flag: not determinable, no slot count claimed", async () => {
    const [m] = await discover(routerProps, routerModel(["--ctx-size", "8192"]));
    assert.equal(m!.parallelSlots, undefined);
    assert.equal(m!.sharedKv, null);
    assert.equal(inputLimitFor(m!, config), undefined);
  });

  it("a loaded model's own /props supplies the slot count", async () => {
    stubFetch({
      "/props": routerProps,
      "/props?model=router-model": singleModel(262144, 4),
    });
    const [m] = await discoverModels(
      live({
        llamaProps: routerProps,
        v1Models: { data: [{ id: "router-model", status: { value: "loaded", args: ["--kv-unified"] } }] },
      }),
      "llamacpp",
      "100.64.0.5:8080",
      config,
    );
    assert.equal(m!.parallelSlots, 4);
    assert.equal(m!.sharedKv, true);
  });
});

describe("OpenCode: limit.input / limit.context", () => {
  const shared: DiscoveredModel = {
    id: "big-model",
    contextWindow: 524288,
    contextSource: "server",
    maxTokens: 32768,
    reasoning: false,
    parallelSlots: 4,
    sharedKv: null,
  };
  const single: DiscoveredModel = { ...shared, id: "one-slot", parallelSlots: 1, sharedKv: false };

  it("2.x: compaction runs against 75% while one request can still use the whole window", () => {
    const entry = toV2Entry(foundWith([shared, single]), config);
    assert.deepEqual(entry.models[0]!.limit, { context: 524288, input: 393216, output: 32768 });
    assert.deepEqual(entry.models[1]!.limit, { context: 524288, output: 32768 });
    assert.equal("input" in entry.models[1]!.limit, false);
  });

  it("1.x has no limit.input: the window OpenCode plans with is lowered instead", () => {
    const p = toOpenCodeProvider(foundWith([shared, single]), config);
    assert.deepEqual(p.models["big-model"]!.limit, { context: 393216, output: 32768 });
    assert.deepEqual(p.models["one-slot"]!.limit, { context: 524288, output: 32768 });
  });

  it("the output budget never exceeds limit.input", () => {
    const tiny: DiscoveredModel = { ...shared, contextWindow: 8, maxTokens: 4 };
    const limit = toV2Entry(foundWith([tiny]), loadConfig({ PI_LOCAL_SERVER_PARALLEL_HEADROOM: "0.5" })).models[0]!.limit;
    assert.equal(limit.input, 4);
    assert.ok(limit.output <= limit.input!);
  });

  it("headroom 0 turns it off; the value follows the env var and the plugin option", () => {
    const off = loadConfig({ PI_LOCAL_SERVER_PARALLEL_HEADROOM: "0" });
    assert.equal(off.parallelHeadroom, 0);
    assert.equal(inputLimitFor(shared, off), undefined);
    assert.deepEqual(toV2Entry(foundWith([shared]), off).models[0]!.limit, { context: 524288, output: 32768 });

    assert.equal(loadConfig({ PI_LOCAL_SERVER_PARALLEL_HEADROOM: "0.5" }).parallelHeadroom, 0.5);
    assert.equal(loadConfig({}, overridesFromOptions({ parallelHeadroom: 0.1 })).parallelHeadroom, 0.1);
    assert.equal(loadConfig({ PI_LOCAL_SERVER_PARALLEL_HEADROOM: "0.5" }, overridesFromOptions({})).parallelHeadroom, 0.5);
    // nonsense falls back to the default, and the headroom is capped
    assert.equal(loadConfig({ PI_LOCAL_SERVER_PARALLEL_HEADROOM: "lots" }).parallelHeadroom, 0.25);
    assert.equal(loadConfig({ PI_LOCAL_SERVER_PARALLEL_HEADROOM: "7" }).parallelHeadroom, 0.9);
  });
});

describe("OpenCode 1.x: background compaction", () => {
  const shared = foundWith([
    { id: "m", contextWindow: 65536, contextSource: "server", maxTokens: 8192, reasoning: false, parallelSlots: 4, sharedKv: true },
  ]);
  const solo = foundWith([
    { id: "m", contextWindow: 65536, contextSource: "server", maxTokens: 8192, reasoning: false, parallelSlots: 1, sharedKv: false },
  ]);
  const compactionOf = (oc: Config) => (oc as { compaction?: { background?: boolean } }).compaction;

  it("turns it off when parallel slots share a pool and the user has not decided", () => {
    const oc: Config = {};
    assert.equal(applyCompaction(oc, [shared], config), true);
    assert.equal(compactionOf(oc)?.background, false);
  });

  it("never touches a value the user set, in either direction", () => {
    for (const background of [true, false]) {
      const oc = { compaction: { auto: true, background } } as Config;
      assert.equal(applyCompaction(oc, [shared], config), false);
      assert.deepEqual(compactionOf(oc), { auto: true, background });
    }
  });

  it("leaves other compaction settings alone", () => {
    const oc = { compaction: { auto: false } } as Config;
    applyCompaction(oc, [shared], config);
    assert.deepEqual(compactionOf(oc), { auto: false, background: false });
  });

  it("does nothing for single-slot servers, with PI_LOCAL_SERVER_COMPACTION=off, or with no server", () => {
    const a: Config = {};
    assert.equal(applyCompaction(a, [solo], config), false);
    assert.equal(compactionOf(a), undefined);
    const b: Config = {};
    assert.equal(applyCompaction(b, [shared], loadConfig({ PI_LOCAL_SERVER_COMPACTION: "off" })), false);
    assert.equal(compactionOf(b), undefined);
    const c: Config = {};
    assert.equal(applyCompaction(c, [], config), false);
    assert.equal(loadConfig({}, overridesFromOptions({ compaction: "off" })).compaction, "off");
  });

  it("applyToConfig + applyCompaction only act on servers that were added", () => {
    const oc: Config = { disabled_providers: [shared.providerId] };
    const added = applyToConfig(oc, [shared], config);
    assert.deepEqual(added, []);
    assert.equal(applyCompaction(oc, [], config), false);
  });
});

describe("what makes a provider reload, and the cache", () => {
  const base: DiscoveredModel = { id: "m", contextWindow: 1000, contextSource: "server", maxTokens: 500, reasoning: false };

  it("a changed slot count or KV sharing is a change", () => {
    assert.equal(sameModels([base], [{ ...base }]), true);
    assert.equal(sameModels([{ ...base, parallelSlots: 4, sharedKv: null }], [{ ...base, parallelSlots: 1, sharedKv: false }]), false);
    assert.equal(sameModels([{ ...base, parallelSlots: 4, sharedKv: true }], [{ ...base, parallelSlots: 4, sharedKv: null }]), false);
    assert.equal(sameModels([base], [{ ...base, parallelSlots: 4, sharedKv: null }]), false);
  });

  it("the new fields survive the cache, and a cache from before them is dropped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shared-kv-"));
    const path = join(dir, "cache.json");
    const model: DiscoveredModel = { ...base, parallelSlots: 4, sharedKv: null };
    await saveCache(path, [{ server, models: [model], seenAt: Date.now() }]);
    assert.deepEqual((await loadCache(path))[0]!.models[0], model);

    writeFileSync(path, JSON.stringify({ version: CACHE_VERSION - 1, entries: [{ server, models: [base], seenAt: Date.now() }] }));
    assert.deepEqual(await loadCache(path), []);
  });
});

describe("Pi extension: the window Pi plans compaction against", () => {
  async function registeredWindow(headroom?: string): Promise<{ contextWindow: number; maxTokens: number }> {
    if (headroom !== undefined) process.env.PI_LOCAL_SERVER_PARALLEL_HEADROOM = headroom;
    const dir = mkdtempSync(join(tmpdir(), "pi-shared-kv-"));
    process.env.PI_CODING_AGENT_DIR = dir;
    const model: DiscoveredModel = {
      id: "big-model",
      contextWindow: 524288,
      contextSource: "server",
      maxTokens: 32768,
      reasoning: false,
      parallelSlots: 4,
      sharedKv: null,
    };
    writeFileSync(
      join(dir, "pi-local-server-cache.json"),
      JSON.stringify({ version: CACHE_VERSION, savedAt: Date.now(), entries: [{ server, models: [model], seenAt: Date.now() }] }),
    );
    globalThis.fetch = (async () => {
      throw new TypeError("connection refused");
    }) as typeof fetch;
    let registered: { models: Array<{ contextWindow: number; maxTokens: number }> } | undefined;
    await extension({
      registerProvider: (_id: string, cfg: typeof registered) => {
        registered = cfg;
      },
      unregisterProvider: () => {},
      registerCommand: () => {},
      exec: async () => ({ stdout: "" }),
      on: () => () => {},
    } as never);
    return registered!.models[0]!;
  }

  it("uses the share of the shared pool one request may fill", async () => {
    const m = await registeredWindow();
    assert.equal(m.contextWindow, 393216);
    assert.ok(m.maxTokens <= m.contextWindow);
  });

  it("is the plain window when headroom is 0", async () => {
    const m = await registeredWindow("0");
    assert.equal(m.contextWindow, 524288);
    assert.equal(m.maxTokens, 32768);
  });
});
