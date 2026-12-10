import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type DiscoveredModel, type DiscoveredServer } from "../core/config.js";
import { discoverModels } from "../core/detectors.js";
import type { LiveOrigin } from "../core/discovery.js";
import { sameModels, type FoundServer } from "../core/scan.js";
import {
  answerText,
  checkVideoFiles,
  pickVideoTarget,
  runVideoTool,
  SessionModels,
  VIDEO_TOOL_NAME,
  videoRequestBody,
  videoTargets,
} from "../core/video.js";
import { v1VideoTool, v2VideoTool } from "../opencode/src/index.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const config = loadConfig({});
const basaltProps = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "basalt-props.json"), "utf8"));

function serverAt(host: string, type: DiscoveredServer["type"] = "llamacpp"): DiscoveredServer {
  return {
    type,
    label: "llama.cpp",
    host,
    port: 8080,
    origin: `http://${host}:8080`,
    baseUrl: `http://${host}:8080/v1`,
    latencyMs: 1,
    source: "lan",
  };
}

function model(id: string, extra: Partial<DiscoveredModel> = {}): DiscoveredModel {
  return { id, contextWindow: 32768, contextSource: "server", maxTokens: 8192, reasoning: true, ...extra };
}

function found(host: string, models: DiscoveredModel[]): FoundServer {
  return { providerId: `local-llamacpp-${host.replace(/\./g, "-")}-8080`, server: serverAt(host), models };
}

const live = (extra: Partial<LiveOrigin>): LiveOrigin => ({
  origin: "http://192.0.2.7:8080",
  host: "192.0.2.7",
  port: 8080,
  latencyMs: 1,
  ...extra,
});

describe("video input from /props", () => {
  it("a server whose /props says modalities.video (Basalt with FFmpeg) has a video model", async () => {
    const [m] = await discoverModels(
      live({ llamaProps: basaltProps, v1Models: { data: [{ id: "basalt-model" }] } }),
      "llamacpp",
      "192.0.2.7:8080",
      config,
    );
    assert.equal(m!.video, true);
    assert.equal(m!.vision, true);
  });

  it("images alone (llama.cpp, or Basalt without FFmpeg) are not video", async () => {
    const props = { ...basaltProps, modalities: { vision: true, video: false } };
    const [m] = await discoverModels(live({ llamaProps: props, v1Models: { data: [{ id: "m" }] } }), "llamacpp", "192.0.2.7:8080", config);
    assert.equal(m!.vision, true);
    assert.equal(m!.video, undefined);
  });

  it("a change in video support is a change worth reloading the providers for", () => {
    assert.equal(sameModels([model("a", { video: true })], [model("a")]), false);
    assert.equal(sameModels([model("a", { video: true })], [model("a", { video: true })]), true);
  });
});

describe("which model watches the video", () => {
  const remote = found("100.64.0.9", [model("tailnet-video", { video: true })]);
  const local = found("127.0.0.1", [model("plain"), model("local-video", { video: true })]);
  const none = found("192.0.2.3", [model("text-only")]);

  it("only models that take video, this machine first", () => {
    assert.deepEqual(videoTargets([remote, none, local]).map((t) => t.model.id), ["local-video", "tailnet-video"]);
  });

  it("the session's own model when it takes video, otherwise the nearest one", () => {
    const own = pickVideoTarget([remote, local], { providerID: remote.providerId, modelID: "tailnet-video" });
    assert.equal(own!.model.id, "tailnet-video");
    const textSession = pickVideoTarget([remote, local], { providerID: none.providerId, modelID: "text-only" });
    assert.equal(textSession!.model.id, "local-video");
    assert.equal(pickVideoTarget([none]), undefined);
  });

  it("remembers each session's latest model, and only so many sessions", () => {
    const s = new SessionModels(2);
    s.set("a", "p1", "m1");
    s.set("b", "p2", "m2");
    s.set("a", "p1", "m3");
    s.set("c", "p3", "m4");
    assert.deepEqual(s.get("a"), { providerID: "p1", modelID: "m3" });
    assert.equal(s.get("b"), undefined);
    s.set(undefined, "p", "m");
    assert.equal(s.get("c")!.modelID, "m4");
  });
});

describe("video files", () => {
  const dir = mkdtempSync(join(tmpdir(), "video-tool-"));
  writeFileSync(join(dir, "clip.mp4"), Buffer.from("not really a video"));
  writeFileSync(join(dir, "notes.txt"), "text");

  it("takes video extensions only, relative to the project directory", async () => {
    const [f] = await checkVideoFiles(["clip.mp4"], dir);
    assert.equal(f!.path, join(dir, "clip.mp4"));
    assert.equal(f!.mime, "video/mp4");
    await assert.rejects(checkVideoFiles([join(dir, "notes.txt")]), /not a video file/);
  });

  it("refuses missing files, too many files and too many bytes before reading any", async () => {
    await assert.rejects(checkVideoFiles([join(dir, "missing.mov")]), /not found/);
    await assert.rejects(checkVideoFiles(Array(5).fill(join(dir, "clip.mp4"))), /at most 4/);
    await assert.rejects(checkVideoFiles([join(dir, "clip.mp4")], undefined, 4), /more than the 4 B/);
    await assert.rejects(checkVideoFiles([]), /no video file/);
  });
});

describe("the video request", () => {
  it("each video as a video_url data part with its sampling, then the question", () => {
    const body = videoRequestBody(model("vid", { maxTokens: 4096 }), [{ mime: "video/mp4", data: Buffer.from("abc") }], "what car?", {
      fps: 2,
      maxFrames: 30.7,
    }) as { model: string; max_tokens: number; messages: Array<{ content: Array<Record<string, unknown>> }> };
    assert.equal(body.model, "vid");
    assert.equal(body.max_tokens, 4096);
    const [video, text] = body.messages[0]!.content;
    assert.deepEqual(video, { type: "video_url", video_url: { url: "data:video/mp4;base64,YWJj", fps: 2, max_frames: 30 } });
    assert.deepEqual(text, { type: "text", text: "what car?" });
  });

  it("reads the answer from string or part content", () => {
    assert.equal(answerText({ choices: [{ message: { content: " A red box. " } }] }), "A red box.");
    assert.equal(answerText({ choices: [{ message: { content: [{ type: "text", text: "A" }, { type: "text", text: "B" }] } }] }), "AB");
    assert.equal(answerText({}), "");
  });
});

describe("the watch_video tool call", () => {
  const dir = mkdtempSync(join(tmpdir(), "video-run-"));
  const clip = join(dir, "car.mov");
  writeFileSync(clip, Buffer.from("fake video bytes"));

  function capture(answer: unknown, status = 200) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify(answer), { status });
    }) as typeof fetch;
    return calls;
  }

  it("sends the video to the chosen server, without following redirects, and says who watched it", async () => {
    const calls = capture({ choices: [{ message: { content: "An Infiniti sedan." } }] });
    const out = await runVideoTool({
      servers: [found("127.0.0.1", [model("local-video", { video: true })])],
      args: { paths: [clip], question: "Which car is it?" },
      config: loadConfig({ PI_LOCAL_SERVER_API_KEY: "sk-local" }),
    });
    assert.match(out, /^Watched car\.mov \(16 B\) with local-video on llama\.cpp \(127\.0\.0\.1:8080\)\./);
    assert.match(out, /An Infiniti sedan\.$/);
    assert.equal(calls[0]!.url, "http://127.0.0.1:8080/v1/chat/completions");
    assert.equal(calls[0]!.init.redirect, "manual");
    assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer sk-local");
    const sent = JSON.parse(String(calls[0]!.init.body));
    assert.match(sent.messages[0].content[0].video_url.url, /^data:video\/quicktime;base64,/);
  });

  it("a key is never sent to a server it was not set for", async () => {
    const calls = capture({ choices: [{ message: { content: "ok" } }] });
    await runVideoTool({
      servers: [found("192.0.2.40", [model("lan-video", { video: true })])],
      args: { paths: [clip], question: "q" },
      config: loadConfig({ PI_LOCAL_SERVER_API_KEY: "sk-local" }),
    });
    assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer local");
  });

  it("the server's refusal reaches the agent", async () => {
    capture({ error: { message: "video off: no FFmpeg libraries found" } }, 400);
    await assert.rejects(
      runVideoTool({ servers: [found("127.0.0.1", [model("v", { video: true })])], args: { paths: [clip], question: "q" }, config }),
      /refused the video \(HTTP 400\): video off: no FFmpeg libraries found/,
    );
  });

  it("no server takes video: says so, and what to do instead", async () => {
    await assert.rejects(
      runVideoTool({ servers: [found("127.0.0.1", [model("text")])], args: { paths: [clip], question: "q" }, config }),
      /no local server here takes video input.*extract a few frames/s,
    );
  });
});

describe("OpenCode registration", () => {
  it("2.x: a JSON Schema tool offered directly (not only through code mode) that returns its content", async () => {
    const t = v2VideoTool(async (args, context) => `${args.paths.join(",")}|${args.question}|${context.sessionID}`);
    assert.equal(t.name, VIDEO_TOOL_NAME);
    assert.deepEqual(t.options, { codemode: false });
    assert.deepEqual((t.input as { required: string[] }).required, ["paths", "question"]);
    assert.deepEqual(await t.execute({ paths: ["a.mp4"], question: "q" }, { sessionID: "s1" }), { content: "a.mp4|q|s1" });
  });

  it("1.x: a zod tool from the host's own plugin package", async () => {
    const tools = await v1VideoTool(async (args, context) => `${args.question}@${context.directory}`);
    const t = tools![VIDEO_TOOL_NAME] as {
      args: Record<string, { safeParse(v: unknown): { success: boolean } }>;
      execute(args: unknown, context: unknown): Promise<string>;
    };
    assert.equal(t.args.paths!.safeParse([]).success, false);
    assert.equal(t.args.paths!.safeParse(["a.mp4"]).success, true);
    assert.equal(await t.execute({ paths: ["a.mp4"], question: "q" }, { sessionID: "s", directory: "/p", abort: new AbortController().signal }), "q@/p");
  });
});
