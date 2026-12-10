import { readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { hostRank } from "./cache.js";
import { apiKeyFor, providerNameFor, type DiscoveredModel, type DiscoveredServer, type LocalServerConfig } from "./config.js";

/**
 * The `watch_video` tool: an agent whose client cannot send a video to a model (OpenCode and Pi only pass
 * text and images) hands a local video file to a server that decodes whole videos itself (`/props`
 * `modalities.video`, e.g. Basalt with FFmpeg) and gets that model's answer back as text. Both adapters
 * register it with the texts below and run [runVideoTool].
 */

export const VIDEO_TOOL_NAME = "watch_video";

export const VIDEO_TOOL_DESCRIPTION =
  "Watch one or more local video files with a local model that understands video and get its answer to a question about them. " +
  "The local server decodes the whole video (motion, the order of events, timing), so this sees far more than a few extracted frames. " +
  "Use it whenever the user attaches or mentions a video file (mp4, mov, m4v, webm, mkv, avi, mpeg, 3gp) instead of extracting frames " +
  "with ffmpeg, OpenCV or similar tools. The video model does not see this conversation: put everything it needs in `question` " +
  "(what to look for, the user's own question, the language to answer in). Pass several files in one call to compare them.";

export const VIDEO_ARG_DESCRIPTIONS = {
  paths: "The video files: absolute paths, or paths relative to the project directory. At most 4.",
  question: "What to find out from the videos, complete on its own: the video model sees only the videos and this text.",
  fps: "Optional: how many frames per second the server samples (it picks a sensible rate itself when omitted).",
  max_frames: "Optional: the most frames the server takes from each video.",
} as const;

/** Extensions the tool sends, and the MIME type it declares for each. */
export const VIDEO_TYPES: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpeg",
  ".3gp": "video/3gpp",
};

/**
 * The most bytes sent in one call, all videos together. The request carries them base64-encoded in one JSON
 * string, and a JavaScript string tops out around 512 M characters, so this stays well below that.
 */
export const MAX_VIDEO_BYTES = 256 * 1024 * 1024;
export const MAX_VIDEOS = 4;

export interface VideoTarget {
  providerId: string;
  server: DiscoveredServer;
  model: DiscoveredModel;
}

/** Every model that takes whole videos, this machine first, then Tailscale, then the rest. */
export function videoTargets(
  servers: Iterable<{ providerId: string; server: DiscoveredServer; models: DiscoveredModel[] }>,
): VideoTarget[] {
  const out: VideoTarget[] = [];
  for (const s of servers) {
    for (const model of s.models) if (model.video) out.push({ providerId: s.providerId, server: s.server, model });
  }
  return out.sort((a, b) => hostRank(a.server.host) - hostRank(b.server.host));
}

/** The session's own model when it takes video, otherwise the nearest model that does. */
export function pickVideoTarget(
  servers: Iterable<{ providerId: string; server: DiscoveredServer; models: DiscoveredModel[] }>,
  current?: { providerID: string; modelID: string },
): VideoTarget | undefined {
  const targets = videoTargets(servers);
  const own = current && targets.find((t) => t.providerId === current.providerID && t.model.id === current.modelID);
  return own ?? targets[0];
}

export interface VideoFile {
  path: string;
  name: string;
  mime: string;
  bytes: number;
}

/** Checks the files before anything is read: video extensions only, real files, within the size limit. */
export async function checkVideoFiles(paths: string[], baseDir?: string, maxBytes = MAX_VIDEO_BYTES): Promise<VideoFile[]> {
  const list = paths.map((p) => p.trim()).filter(Boolean);
  if (list.length === 0) throw new Error("no video file given");
  if (list.length > MAX_VIDEOS) throw new Error(`at most ${MAX_VIDEOS} videos per call, got ${list.length}`);
  const out: VideoFile[] = [];
  for (const given of list) {
    const path = isAbsolute(given) || !baseDir ? resolve(given) : resolve(baseDir, given);
    const mime = VIDEO_TYPES[extname(path).toLowerCase()];
    if (!mime) {
      throw new Error(`${basename(path)} is not a video file this tool sends (${Object.keys(VIDEO_TYPES).join(", ")})`);
    }
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) throw new Error(`video file not found: ${path}`);
    out.push({ path, name: basename(path), mime, bytes: info.size });
  }
  const total = out.reduce((n, f) => n + f.bytes, 0);
  if (total > maxBytes) {
    throw new Error(`${formatBytes(total)} of video is more than the ${formatBytes(maxBytes)} one call can send: send fewer or shorter videos`);
  }
  return out;
}

export interface VideoOptions {
  fps?: number;
  maxFrames?: number;
}

/** The chat request: each video as a `video_url` data URL part (with its sampling, as vLLM and Basalt take it), then the question. */
export function videoRequestBody(
  model: DiscoveredModel,
  videos: Array<{ mime: string; data: Buffer }>,
  question: string,
  options: VideoOptions = {},
): Record<string, unknown> {
  const sampling: Record<string, number> = {};
  if (typeof options.fps === "number" && options.fps > 0) sampling.fps = options.fps;
  if (typeof options.maxFrames === "number" && options.maxFrames >= 1) sampling.max_frames = Math.floor(options.maxFrames);
  return {
    model: model.id,
    stream: false,
    max_tokens: model.maxTokens,
    messages: [
      {
        role: "user",
        content: [
          ...videos.map((v) => ({
            type: "video_url",
            video_url: { url: `data:${v.mime};base64,${v.data.toString("base64")}`, ...sampling },
          })),
          { type: "text", text: question },
        ],
      },
    ],
  };
}

/** The answer text of a chat completion (string content, or the text of its parts). */
export function answerText(body: unknown): string {
  const choices = isRecord(body) && Array.isArray(body.choices) ? body.choices : [];
  const message = isRecord(choices[0]) && isRecord(choices[0].message) ? choices[0].message : {};
  const content = message.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((p) => (isRecord(p) && typeof p.text === "string" ? p.text : ""))
      .join("")
      .trim();
  }
  return "";
}

function errorText(text: string): string {
  try {
    const body = JSON.parse(text) as unknown;
    if (isRecord(body)) {
      const err = body.error;
      if (isRecord(err) && typeof err.message === "string") return err.message;
      if (typeof err === "string") return err;
      if (typeof body.message === "string") return body.message;
    }
  } catch {
    // not JSON: the text itself
  }
  return text.trim().slice(0, 500) || "no details";
}

export interface WatchVideoInput {
  target: VideoTarget;
  files: VideoFile[];
  question: string;
  config: LocalServerConfig;
  options?: VideoOptions;
  signal?: AbortSignal;
}

/** Sends the videos and the question to the target model and returns its answer. */
export async function watchVideos(input: WatchVideoInput): Promise<string> {
  const { target, files, config } = input;
  const videos = await Promise.all(files.map(async (f) => ({ mime: f.mime, data: await readFile(f.path) })));
  const body = JSON.stringify(videoRequestBody(target.model, videos, input.question, input.options));
  const res = await fetch(`${target.server.baseUrl}/chat/completions`, {
    method: "POST",
    // A video and the key that goes with it are only ever sent to the server chosen here, never bounced elsewhere.
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${apiKeyFor(target.server.host, target.server.port, config)}`,
    },
    body,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${providerNameFor(target.server)} refused the video (HTTP ${res.status}): ${errorText(text)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${providerNameFor(target.server)} sent an answer that is not JSON`);
  }
  const answer = answerText(parsed);
  if (!answer) throw new Error(`${target.model.id} gave no answer about the video`);
  return answer;
}

export interface VideoToolArgs {
  paths: string[];
  question: string;
  fps?: number;
  max_frames?: number;
}

export interface RunVideoToolInput {
  servers: Iterable<{ providerId: string; server: DiscoveredServer; models: DiscoveredModel[] }>;
  /** The model the session runs on, when the adapter knows it: preferred when it takes video. */
  current?: { providerID: string; modelID: string };
  args: VideoToolArgs;
  /** Where relative paths start (the project directory). */
  baseDir?: string;
  config: LocalServerConfig;
  signal?: AbortSignal;
}

/** The whole tool call: pick the model, check the files, send them, and say who watched what. */
export async function runVideoTool(input: RunVideoToolInput): Promise<string> {
  const target = pickVideoTarget(input.servers, input.current);
  if (!target) {
    throw new Error(
      "no local server here takes video input: it needs one whose /props reports video (for example Basalt with FFmpeg). " +
        "Without it, extract a few frames and read them as images instead.",
    );
  }
  const question = (input.args.question ?? "").trim();
  if (!question) throw new Error("question is empty: say what to find out from the video");
  const paths = Array.isArray(input.args.paths) ? input.args.paths.filter((p): p is string => typeof p === "string") : [];
  const files = await checkVideoFiles(paths, input.baseDir);
  const options: VideoOptions = {};
  if (typeof input.args.fps === "number") options.fps = input.args.fps;
  if (typeof input.args.max_frames === "number") options.maxFrames = input.args.max_frames;
  const answer = await watchVideos({
    target,
    files,
    question,
    config: input.config,
    options,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const which = files.map((f) => `${f.name} (${formatBytes(f.bytes)})`).join(", ");
  return `Watched ${which} with ${target.model.id} on ${providerNameFor(target.server)}.\n\n${answer}`;
}

/** The JSON Schema of the tool's arguments (OpenCode 2.x and Pi take JSON Schema). */
export const VIDEO_TOOL_JSON_SCHEMA = {
  type: "object",
  properties: {
    paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_VIDEOS, description: VIDEO_ARG_DESCRIPTIONS.paths },
    question: { type: "string", description: VIDEO_ARG_DESCRIPTIONS.question },
    fps: { type: "number", exclusiveMinimum: 0, description: VIDEO_ARG_DESCRIPTIONS.fps },
    max_frames: { type: "integer", minimum: 1, description: VIDEO_ARG_DESCRIPTIONS.max_frames },
  },
  required: ["paths", "question"],
  additionalProperties: false,
} as const;

/** The model each session last sent a request to (adapters learn it from a request hook), newest 200 kept. */
export class SessionModels {
  private readonly bySession = new Map<string, { providerID: string; modelID: string }>();
  constructor(private readonly limit = 200) {}

  set(sessionID: string | undefined, providerID: string | undefined, modelID: string | undefined): void {
    if (!sessionID || !providerID || !modelID) return;
    this.bySession.delete(sessionID);
    this.bySession.set(sessionID, { providerID, modelID });
    if (this.bySession.size > this.limit) {
      const oldest = this.bySession.keys().next().value;
      if (oldest !== undefined) this.bySession.delete(oldest);
    }
  }

  get(sessionID: string | undefined): { providerID: string; modelID: string } | undefined {
    return sessionID ? this.bySession.get(sessionID) : undefined;
  }
}

export function formatBytes(n: number): string {
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 ** 3).toFixed(1)} GiB`;
  if (n >= 1024 * 1024) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KiB`;
  return `${n} B`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
