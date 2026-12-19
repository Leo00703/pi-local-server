import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SERVER_DEFS, loadConfig } from "../core/config.js";
import { fingerprint } from "../core/detectors.js";
import { probeHostPort, uniquePorts, type LiveOrigin } from "../core/discovery.js";
import { COMMON_FALLBACK_PORTS, scanAll } from "../core/scan.js";

// llama.cpp moved llama-server's default port from 8080 to 9931 (ggml-org/llama.cpp#30159);
// router mode and `llama serve` listen there too.
const NEW_DEFAULT = 9931;

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as Record<string, unknown>;
const tailscaleStatus = readFileSync(new URL("./fixtures/tailscale-status.json", import.meta.url), "utf8");

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const llamaProps = { default_generation_settings: { n_ctx: 65536 }, total_slots: 1, build_info: "b13511-0123abc" };

/** Hosts that answer as `routes` on `port`; every other origin refuses. */
function stubHosts(hosts: string[], port: number, routes: Record<string, unknown>): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (!hosts.includes(url.hostname) || url.port !== String(port)) throw new TypeError("connection refused");
    return url.pathname in routes
      ? new Response(JSON.stringify(routes[url.pathname]), { status: 200 })
      : new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  }) as typeof fetch;
}

const live = (extra: Partial<LiveOrigin>): LiveOrigin => ({
  origin: `http://100.64.0.2:${NEW_DEFAULT}`,
  host: "100.64.0.2",
  port: NEW_DEFAULT,
  latencyMs: 1,
  ...extra,
});

describe("llama.cpp default port 9931", () => {
  it("is probed for llama.cpp, next to 8080-8089", () => {
    const llama = SERVER_DEFS.find((d) => d.type === "llamacpp")!;
    for (const p of [NEW_DEFAULT, 8080, 8081, 8089]) assert.ok(llama.ports.includes(p), `port ${p}`);
    assert.ok(uniquePorts(SERVER_DEFS.map((d) => d.ports)).includes(NEW_DEFAULT), "survives the port cap");
  });

  it("is part of the /24 sweep, as is 8080", () => {
    assert.ok(COMMON_FALLBACK_PORTS.includes(NEW_DEFAULT));
    assert.ok(COMMON_FALLBACK_PORTS.includes(8080));
  });

  it("identifies a llama-server there from /props", async () => {
    stubHosts(["100.64.0.2"], NEW_DEFAULT, { "/v1/models": { data: [{ id: "m" }] }, "/props": llamaProps });
    const found = await probeHostPort({ host: "100.64.0.2", port: NEW_DEFAULT }, 500, undefined, "local");
    assert.ok(found?.llamaProps);
    assert.deepEqual(fingerprint(found), { type: "llamacpp", label: "llama.cpp" });
  });

  it("falls back to llama.cpp by port when only /v1/models answers", () => {
    assert.equal(fingerprint(live({ v1Models: { data: [{ id: "m", owned_by: "llamacpp" }] } })).type, "llamacpp");
  });

  it("still lets the answers win over the port", () => {
    assert.equal(fingerprint(live({ llamaProps: fixture("strata-props.json") })).type, "strata");
    assert.equal(fingerprint(live({ ollamaTags: { models: [] } })).type, "ollama");
    assert.equal(fingerprint(live({ lmStudioModels: { data: [] } })).type, "lmstudio");
    assert.equal(fingerprint(live({ v1Models: { data: [{ id: "m", owned_by: "sglang" }] } })).type, "sglang");
    assert.equal(fingerprint(live({ v1Models: { data: [{ id: "m", max_model_len: 4096 }] } })).type, "vllm");
  });

  it("finds a Tailscale peer that only listens on 9931, with its context", async () => {
    stubHosts(["100.64.0.2"], NEW_DEFAULT, { "/v1/models": { data: [{ id: "glimmer" }] }, "/props": llamaProps });
    const exec = async (cmd: string, args: string[]) => {
      if (cmd === "arp") return { stdout: "" };
      if (args[0] === "status") return { stdout: tailscaleStatus };
      throw new Error("unexpected command");
    };
    const { found } = await scanAll({ config: { ...loadConfig({}), extraHosts: [] }, exec, hostNames: new Map() });
    const servers = [...found.values()];
    assert.deepEqual(servers.map((s) => s.providerId), ["local-llamacpp-100-64-0-2-9931"]);
    const [s] = servers;
    assert.equal(s!.server.type, "llamacpp");
    assert.equal(s!.server.baseUrl, "http://100.64.0.2:9931/v1");
    assert.equal(s!.server.source, "tailscale");
    assert.deepEqual(s!.models.map((m) => [m.id, m.contextWindow]), [["glimmer", 65536]]);
  });
});
