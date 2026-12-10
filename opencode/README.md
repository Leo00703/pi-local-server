# opencode-local-server

[![npm](https://img.shields.io/npm/v/opencode-local-server?color=cb3837)](https://www.npmjs.com/package/opencode-local-server)
[![CI](https://github.com/Leo00703/pi-local-server/actions/workflows/ci.yml/badge.svg)](https://github.com/Leo00703/pi-local-server/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/Leo00703/pi-local-server)](https://github.com/Leo00703/pi-local-server/blob/main/LICENSE)

OpenCode plugin that finds the local LLM servers you already run — on this machine, on your LAN and on your Tailscale network — and adds them to OpenCode as providers, with the **real context window** of every model. No `opencode.json` editing per machine.

Supported: llama.cpp (including router mode / the Llama-macOS app), LM Studio, Strata, Ollama, vLLM, SGLang, Jan, llama-swap and other OpenAI-compatible servers. Shares its discovery code with [`pi-local-server`](https://github.com/Leo00703/pi-local-server#readme), the same extension for Pi.

## Which OpenCode versions

Works with both plugin generations: OpenCode **1.x** (config hook, read when OpenCode loads its config) and **2.x** (the current Desktop builds; `setup` + `provider.transform`). On 2.x the providers are also refreshed every minute while OpenCode runs, so a context window follows a server that was restarted with another size, and servers started after OpenCode show up within a few minutes. Tested with 1.19.5 and 2.2.6, on macOS and Windows 11.

## Install

Add the plugin once per device, in `~/.config/opencode/opencode.jsonc` (Windows: `%USERPROFILE%\.config\opencode\opencode.jsonc`):

```jsonc
{
  "plugin": ["opencode-local-server"]
}
```

Nothing else. Every time OpenCode loads its config the plugin looks for servers and registers one provider per server, named like `Strata (DESKTOP 100.64.0.2:8080)`; pick the model from the model list.

Alternatively (and this is the simplest, it needs no config edit), copy the built `dist/index.js` to `~/.config/opencode/plugins/local-server.js` (Windows: `%USERPROFILE%\.config\opencode\plugins\local-server.js`); OpenCode loads `.js` files from that folder by itself. Restart OpenCode afterwards. On 2.x the config key is `plugins` instead of `plugin` (per the OpenCode docs; not verified here), the folder approach works on both.

## What it does

- **Context is read from the server, every time.** llama.cpp: `--ctx-size` / `/props` (router mode and single model), Strata: `/props`, LM Studio: the context the model is loaded with. Never the model's training maximum unless nothing else exists. The model's `limit.context` and `limit.output` come from it, so compaction and output limits match the server.
- **Servers that are off are not shown for ever.** The plugin remembers the servers it found; one that has not answered for 7 days is forgotten, and a machine remembered at two addresses is listed once.
- **Fast start.** After the first run, only this machine, Tailscale peers and the servers seen before are checked before OpenCode starts (about 1-2 s); the LAN sweep runs in the background and updates the cache.
- **One provider per machine.** A machine reachable over both LAN and Tailscale is registered once, by its tailnet address.
- **Safe by default.** Only private addresses are probed, redirects are never followed, and a real API key is only sent to a `host:port` you gave it for.
- **If the server is restarted with a smaller context while OpenCode is running**: on 2.x the limits are refreshed within a minute; on 1.x requests are limited to what fits and a warning is logged, restart OpenCode to refresh the limits.
- **Thinking level per model.** For llama.cpp-based servers the model list offers the thinking levels the server itself publishes (`/props` `chat_template_caps`): `none` to switch thinking off, then each `reasoning_effort` level the model's template supports, for example `none, low, high, xhigh`. Pick one in the model selector, or with `--model provider/model#high`. Levels the template rejects are never offered; nothing is hardcoded, so a different model or server version gives a different list. Models whose server does not publish this get no variants.
- **Parallel slots on one KV cache are respected.** A llama.cpp server started with `-np 4 --kv-unified` shares a single pool between its slots, so a compaction summary running next to the main request can overflow it (both fail and OpenCode retries). For such models `limit.input` is 75 % of the window on 2.x (the whole window stays available to one request); 1.x, which has no `limit.input`, gets the lower value as `limit.context`. Change the share with `parallelHeadroom` (`0` = off). On 1.x the plugin also sets `compaction.background: false` unless you set it; on 2.x add `"compaction": { "background": false }` to your config yourself. Details: [docs/configuration.md](https://github.com/Leo00703/pi-local-server/blob/main/docs/configuration.md#parallel-slots-that-share-one-kv-cache).
- **Videos are watched, not guessed from frames.** OpenCode can only give a model text and images, so a video you attach reaches it as a file path, and the agent ends up installing ffmpeg or OpenCV to pull out a few frames. When one of your servers takes whole videos (its `/props` says `modalities.video: true`, as Basalt does when it finds FFmpeg), the plugin adds a `watch_video` tool. The agent calls it with the file paths and a question; the plugin reads the files on your device, sends them to the session's own model if it takes video, otherwise to the nearest server that does, and hands back that model's answer, naming which model watched. Up to 4 videos and 256 MiB per call (mp4, mov, m4v, webm, mkv, avi, mpeg, 3gp); the agent may also pass `fps` and `max_frames`. The tool is only offered while a known server takes video; on 2.x it is a direct tool, so the agent sees it without searching the code-mode catalog. A video only goes to your own discovered servers, with the same key rules as every other request.
- It never replaces a provider you defined yourself, or one listed in `disabled_providers`.

## Options

```jsonc
{
  "plugin": [
    ["opencode-local-server", {
      "hosts": ["my-pc"],                       // always probed (names or IPs)
      "apiKeys": { "100.64.0.2:8080": "sk-..." }, // key for one host:port (only needed if the server enforces one)
      "contextOverrides": { "my-model": 32768 },  // force a context for a model id
      "disable": ["ollama"],                     // skip engine types
      "lan": true,                               // LAN (ARP) scan
      "tailscale": true,                         // Tailscale peers
      "parallelHeadroom": 0.25,                  // share of a shared KV pool kept free for parallel requests (0 = off)
      "compaction": "auto"                       // 1.x: "off" = never touch compaction.background
    }]
  ]
}
```

The `PI_LOCAL_SERVER_*` environment variables described in the main README work here too. Set `OPENCODE_LOCAL_SERVER_DEBUG=1` to print scan diagnostics to stderr.

## Servers on another machine

Servers listen on `127.0.0.1` by default and must be reachable from the other device: start llama.cpp with `--host 0.0.0.0`, enable "serve on local network" in LM Studio, start Strata with `--host 0.0.0.0` (see the main README), and allow the port in the firewall for Tailscale (`100.64.0.0/10`).

## Build

```bash
npm run build:opencode   # bundles opencode/src + ../core into opencode/dist/index.js
```
