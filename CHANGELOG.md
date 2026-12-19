# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and both packages use [Semantic Versioning](https://semver.org/).

Two packages are released from this repository: **`pi-local-server`** (tags `v*`) and **`opencode-local-server`** (tags `opencode-v*`).

## [Unreleased]

#### Added
- **pi-local-server:** llama.cpp's new default port `9931` (llama.cpp [#30159](https://github.com/ggml-org/llama.cpp/pull/30159); `llama-server`, router mode and `llama serve`). It is probed on this machine, on LAN and Tailscale hosts and in the `/24` sweep, and a server there is recognised as llama.cpp. Ports `8080`–`8089` are still probed. Shipped in `opencode-local-server` 0.1.5. `scripts/windows-check.ps1` lists `9931` and `8081`–`8089` too.
- **pi-local-server:** models report `video` when their server's `/props` says `modalities.video: true` (not used by Pi yet; shipped in `opencode-local-server` 0.1.4).

## pi-local-server

### [0.2.3] - 2026-12-07

#### Fixed
- A llama.cpp server whose parallel slots share one KV cache (`-np 4 --kv-unified`) is no longer treated as if every request could use the whole window. The compaction summary running next to the main request could overflow the pool, both requests failed and the agent retried the same pair. Models with several slots (unless the launch args show separate slots) now plan with `parallelHeadroom` (default 25 %) less: OpenCode 2.x gets `limit.input`, OpenCode 1.x a lower `limit.context`, Pi a lower `contextWindow`. `PI_LOCAL_SERVER_PARALLEL_HEADROOM=0` restores the old behaviour.

#### Added
- Choose the thinking level of a local model, from what its server accepts right now. For llama.cpp-based servers the levels come from `/props` `chat_template_caps` (`reasoning_effort_levels` minus `reasoning_effort_rejected`, and whether thinking can be switched off); they are re-read with the model, so a server restarted with another model offers that model's levels. OpenCode: variants `none`, then each level (2.x as request body fields, 1.x as the AI SDK `reasoningEffort` option). Pi: `/thinking` offers the same-named levels (`off` sends `reasoning_effort: "none"`), hides the rest, and Pi's own clamping picks the nearest accepted level; a server that can only switch thinking on and off gets `off` and one "on" level through `chat_template_kwargs.enable_thinking`.
- Models report `parallelSlots` and `sharedKv` (from `/props` `total_slots`, and from launch args in router mode). They take part in what triggers a provider reload, and the cache format was bumped (old caches are rebuilt on the next scan).
- OpenCode 1.x: `compaction.background` is set to `false` when a server with a shared KV pool is found and you did not set it (`PI_LOCAL_SERVER_COMPACTION=off` to disable).

### [0.2.2] - 2026-12-03

#### Fixed
- Several `llama-server` instances on one machine are all found: ports `8081`–`8089` are probed as well as `8080`.
- Tailscale peers are named by their Tailscale machine name (as in `tailscale status`) instead of the OS hostname.

#### Added
- Community files (contributing guide, security policy, code of conduct, issue forms, PR template, Dependabot) and `docs/` pages for configuration, engines and security; README reorganised around a quick start.

### [0.2.1] - 2026-11-14

#### Changed
- The cache forgets servers that were not seen for 7 days, and keeps a single entry per machine (a server remembered at both its LAN and its Tailscale address is listed once).

### [0.2.0] - 2026-11-13

#### Added
- **Exact, always-current context windows**: the window is re-read from the server right before the agent uses a local model and when you select it, and Pi's active model is updated (with a notice) if the server was restarted with another context size.
- llama.cpp **router mode** support (per-model `--ctx-size` / preset args, loaded-model `/props`), **Strata** detection and **LM Studio** native API (`loaded_context_length`).
- Every model records where its context came from (`server`, `native-api`, `launch-args`, `model-max`, `estimated`); `/local-server status` flags the ones that are not verified.
- LAN and Tailscale machines are merged into one provider per machine; Tailscale peers are discovered from `tailscale status --json`, including the direct LAN address.
- `npm run live-check` and a Windows self-check script; CI on Linux, macOS and Windows.
- Releases are published to npm by GitHub Actions with provenance.

#### Fixed
- Windows `arp -a` output containing the machine's own addresses no longer produces duplicate providers.
- Discovery commands (`arp`, `tailscale`) have timeouts, and the LAN and tailnet sweeps run concurrently.
- LM Studio answering `200 {"error": …}` for unknown paths is no longer mistaken for Ollama.

### [0.1.1] - 2026-09-22

#### Fixed
- Installation instructions in the README.

### [0.1.0] - 2026-09-22

#### Added
- First release: Pi extension that discovers local LLM servers on localhost, LAN and Tailscale and registers them as providers.

## opencode-local-server

### [opencode 0.1.5] - 2026-12-19

#### Added
- llama.cpp's new default port `9931` (llama.cpp [#30159](https://github.com/ggml-org/llama.cpp/pull/30159); `llama-server`, router mode and `llama serve`). It is probed on this machine, on LAN and Tailscale hosts and in the `/24` sweep, and a server there is recognised as llama.cpp. Ports `8080`–`8089` are still probed.

### [opencode 0.1.4] - 2026-12-10

#### Added
- A `watch_video` tool, so a video you attach or mention in OpenCode is watched as a whole video by a local model that takes video input (motion, order of events, timing), instead of the agent installing ffmpeg or OpenCV to pull out a few frames. The tool reads the file on your device and sends it as `video_url` parts to the session's own model when it takes video, otherwise to the nearest server that does (this machine, then Tailscale, then the LAN), and returns that model's answer and which model gave it. At most 4 files and 256 MiB per call; optional `fps` and `max_frames`. It is offered only while a known server takes video. OpenCode 2.x registers it with `ctx.tool.transform` as a direct tool (not only inside code mode); 1.x through the `tool` hook, with zod from the host's own `@opencode-ai/plugin` (without that package the plugin works as before, without the tool).
- Models report `video` when their server's `/props` says `modalities.video: true` (Basalt does when it found FFmpeg). It takes part in what triggers a provider reload.

### [opencode 0.1.3] - 2026-12-07

#### Fixed
- Same shared-KV handling as `pi-local-server` 0.2.3: `limit.input` (2.x) or a lower `limit.context` (1.x) where parallel slots share one KV cache, and `compaction.background: false` on 1.x unless you set it.

#### Added
- Thinking-level variants per model (`none`, then each level the server's chat template accepts), read from the server and refreshed with the model.

### [opencode 0.1.2] - 2026-12-03

#### Fixed
- Same discovery fixes as `pi-local-server` 0.2.2 (llama.cpp ports `8081`–`8089`, Tailscale machine names).

### [opencode 0.1.1] - 2026-11-14

#### Changed
- Same cache behaviour as `pi-local-server` 0.2.1 (7-day expiry, one entry per machine).

### [opencode 0.1.0] - 2026-11-13

#### Added
- First release: OpenCode plugin using the same discovery core. Works with OpenCode 1.x and 2.x (2.x refreshes every minute).

[Unreleased]: https://github.com/Leo00703/pi-local-server/compare/v0.2.3...HEAD
[0.2.3]: https://github.com/Leo00703/pi-local-server/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/Leo00703/pi-local-server/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/Leo00703/pi-local-server/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Leo00703/pi-local-server/releases/tag/v0.2.0

[opencode 0.1.5]: https://github.com/Leo00703/pi-local-server/releases/tag/opencode-v0.1.5
[opencode 0.1.4]: https://github.com/Leo00703/pi-local-server/releases/tag/opencode-v0.1.4
[opencode 0.1.3]: https://github.com/Leo00703/pi-local-server/releases/tag/opencode-v0.1.3
[opencode 0.1.2]: https://github.com/Leo00703/pi-local-server/releases/tag/opencode-v0.1.2
[opencode 0.1.1]: https://github.com/Leo00703/pi-local-server/releases/tag/opencode-v0.1.1
[opencode 0.1.0]: https://github.com/Leo00703/pi-local-server/releases/tag/opencode-v0.1.0
