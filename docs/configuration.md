# Configuration

Nothing here is required: discovery works without any setting. Use these only to add hosts discovery cannot find, to give a key to a server that enforces one, or to override a number.

## Environment variables (Pi extension)

| Variable | Default | Meaning |
|---|---|---|
| `PI_LOCAL_SERVER_HOSTS` | none | Comma list of extra hosts that are always probed, e.g. `main-pc,main-pc.tailnet.ts.net,192.168.1.10`. Use it for Tailscale names or machines the sweep cannot see. |
| `PI_LOCAL_SERVER_API_KEY` | `local` | Global key. Only sent to loopback and to hosts listed in `PI_LOCAL_SERVER_HOSTS`; every other discovered host gets the dummy `local`. |
| `PI_LOCAL_SERVER_API_KEYS` | none | Per-server keys `host:port=key,...`, e.g. `100.64.0.2:8080=sk-...`. The host must be written as discovery finds it (the Tailscale IP, or the name you put in `PI_LOCAL_SERVER_HOSTS`). Only needed if the server enforces a key. |
| `PI_LOCAL_SERVER_CTX_OVERRIDES` | none | Per-model context `model=ctx` or `host:port/model=ctx`, e.g. `llama-3.1-8b=131072,192.168.1.10:8080/model=32768`. |
| `PI_LOCAL_SERVER_DEFAULT_CTX` | `32768` | Fallback when a server does not advertise a context (the model is marked *estimated*). |
| `PI_LOCAL_SERVER_DEFAULT_MAX_TOKENS` | `32768` | Upper cap for `maxTokens`; the effective value is `min(cap, ctx / 2)`. |
| `PI_LOCAL_SERVER_TIMEOUT_MS` | `700` | Per-probe timeout during sweeps. |
| `PI_LOCAL_SERVER_DETAIL_TIMEOUT_MS` | `4000` | Timeout for detail calls (`/api/show`, `/props`, native APIs). |
| `PI_LOCAL_SERVER_DISABLE` | none | Comma list of engine types to skip, e.g. `ollama,jan`. |
| `PI_LOCAL_SERVER_NO_LAN` | none | Set to `1` to skip LAN / ARP / subnet sweep. |
| `PI_LOCAL_SERVER_NO_TAILSCALE` | none | Set to `1` to skip Tailscale. |
| `PI_LOCAL_SERVER_PARALLEL_HEADROOM` | `0.25` | Share of the context window kept free for requests running in parallel when several slots may share one KV pool (see below). `0` turns it off; the maximum is `0.9`. |
| `PI_LOCAL_SERVER_COMPACTION` | `auto` | OpenCode 1.x only: `auto` lets the plugin turn off background compaction when parallel slots share a KV pool and you did not set it; `off` never touches it. |

## OpenCode plugin options

The OpenCode plugin takes the same settings as plugin options (`hosts`, `apiKeys`, `contextOverrides`, `disable`, `lan`, `tailscale`, `parallelHeadroom`, `compaction`). See [opencode/README.md](../opencode/README.md).

## How a context window is chosen

`maxTokens` is `min(PI_LOCAL_SERVER_DEFAULT_MAX_TOKENS, ctx / 2)`, so it is always below the window.

Each model records where its context came from:

| Source | Exact? | Meaning |
|---|---|---|
| `server` | yes | The server reported the context it is running with |
| `native-api` | yes | The engine's own API reported it (e.g. LM Studio's loaded context length) |
| `launch-args` | yes | Read from the model's launch arguments (llama.cpp router mode) |
| `model-max` | no | The model's training maximum; the server may run with less |
| `estimated` | no | Nothing advertised; the default or your override is used |

`/local-server status` shows how many models in each provider are not verified.

## Parallel slots that share one KV cache

A llama.cpp server started with several slots and `--kv-unified` (for example `-c 524288 -np 4 --kv-unified`) does not give every slot 524,288 tokens: the slots share **one pool** of 524,288. `/props` reports `n_ctx = 524288` and `total_slots = 4` either way, so the window the server advertises is the size of the pool, not what one request can count on when others run at the same time. That happens easily: an agent's compaction summary runs in parallel with the main request, and sub-agents and title generation add more. When the pool is full, llama.cpp fails both requests (`failed to find free space in the KV cache`) and the agent retries the same pair.

So for a model that reports more than one slot, unless the launch arguments show the slots are separate, the tools plan with only part of the window:

- the model's `contextWindow` stays what the server reports, and is what a single request may still use;
- the part one request is *planned* to fill is `contextWindow × (1 − PI_LOCAL_SERVER_PARALLEL_HEADROOM)`, 75 % by default (524,288 → 393,216), which is where compaction starts;
- OpenCode 2.x gets it as `limit.input`, OpenCode 1.x (which has no such field) as a lower `limit.context`, Pi as the model's `contextWindow`. `maxTokens` / `limit.output` never exceed it.

How it is decided, from what the server says (nothing is hardcoded):

| Server | Slots | Shared pool |
|---|---|---|
| llama.cpp / Strata, single model | `/props` `total_slots` | not reported by `/props`: treated as *possibly shared* when there is more than one slot |
| llama.cpp router mode | launch args / preset (`-np`), or the loaded model's own `/props` | known: `--kv-unified` is shared; `-np N` without it is separate (the window is already `ctx / N`, as before) |
| other engines | not reported | no change |

A single slot, or slots known to be separate, are never affected. If your server really has separate slots but does not say so, set `PI_LOCAL_SERVER_PARALLEL_HEADROOM=0` to use the whole window.

### Background compaction (OpenCode)

OpenCode summarises in the background by default, which means the summary request runs next to the main request. On a shared pool that is the situation that overflows it. On OpenCode **1.x** the plugin therefore sets `compaction.background` to `false` when it finds such a server, unless you already set it (it never changes your value; `PI_LOCAL_SERVER_COMPACTION=off` disables this). On OpenCode **2.x** a plugin cannot change the global config: add it yourself if your server shares a pool:

```jsonc
{ "compaction": { "background": false } }
```

## Cache

The Pi extension keeps `~/.pi/agent/pi-local-server-cache.json` (the folder can be changed with `PI_CODING_AGENT_DIR`) so a new session is usable before the network sweep ends.

- It is versioned: a cache written by an older release is ignored.
- Each entry remembers when the server was last really seen. One that was not seen for 7 days is forgotten.
- A machine remembered at two addresses (LAN and Tailscale) is kept once.
- It stores addresses and model metadata, never API keys.

Delete the file for a clean slate.

## Limits

- Origins are always `http://`. Local LAN and Tailscale servers speak plain HTTP; HTTPS remotes are not supported.
- The `/24` blind sweep only runs when the ARP table and the configured hosts found nothing, and only on common ports (`8080, 9931, 1234, 11434, 8000, 1337, 30000, 4000, 5000, 2242`), to keep a rescan around 15 to 30 seconds. Hosts found through ARP are probed on all known ports.
- The reasoning flag is heuristic (`r1-distill`, `deepseek-r1`, `reasoning`, `thinking`, `qwq`, `gpt-oss`, `magistral`). `supportsReasoningEffort` stays off because no local server implements OpenAI's `reasoning_effort`, and `supportsDeveloperRole` stays off (it is mapped safely to system / user).
