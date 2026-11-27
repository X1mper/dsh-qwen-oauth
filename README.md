# dsh-qwen-oauth

Qwen subscription (Plus/Pro) integration for [DeepSeek Harness](https://github.com/deepseek-ai): OAuth device sign-in, model catalog, streaming chat with **Harness-owned tools**, web search, vision, and a composer context indicator.

> **Disclaimer — read first.** This is an independent, unofficial plugin. It is **not affiliated with or endorsed by Alibaba / Qwen**. It signs in with your Qwen account via the official OAuth device flow and then calls the Qwen subscription API directly with that token, outside the official Qwen Code client. That is a **gray area of the Qwen Terms of Service**; your account could be rate-limited or restricted. **Use at your own risk.** An active **Qwen Plus/Pro subscription** is required (the legacy free OAuth allowance was discontinued on 2026-04-15).

## Features

- **Device-code sign-in** to your Qwen account; tokens stored per account in the plugin's own home (`~/.deepseek-harness/qwen/`), never touching the CLI's `~/.qwen`. Named accounts with route aliases.
- **Native LLM adapter** (`dsh-llm`): the Qwen subscription backend is an OpenAI-compatible API, so the adapter is stateless and Harness keeps ownership of dialog, history, tools, permissions and compaction. Streaming with reasoning (`enable_thinking` / `thinking_budget`), tool calls, usage with cache-read accounting.
- **Web search** through Qwen's MCP Streamable-HTTP backend (`ctx.web` search provider `qwen-oauth`).
- **Vision**: user images sent as data-URL parts (provider requires image sides > 10 px).
- **Context indicator** in the composer dock (CodexLimits-style pill + popover): occupied context, plan, and weekly-credit reset countdown.
- Owner-gated HTTP bridge (`/api/qwen-oauth`) behind the Harness Connection fence; credentials never reach the browser.

## Requirements

- DeepSeek Harness **0.2.2-rc.5**
- Node **>= 24.9**
- An active **Qwen Plus/Pro** subscription

## Install

Download the release `.tgz` and add it to your Harness profile, then list the bundle:

```jsonc
// profile package.json
"dependencies": { "dsh-qwen-oauth": "file:/path/to/dsh-qwen-oauth-0.1.0.tgz" },
"dsh": { "profile": { "bundles": [ /* ... */ "dsh-qwen-oauth" ] } }
```

Restart Harness, open **Settings → Qwen · OAuth**, sign in with the device code, then pick the **Qwen** provider in the model picker. To route web search through Qwen, set the `web` plugin's `searchProvider` to `qwen-oauth`.

## Architecture note

Unlike a binary bridge, this plugin talks to the model API directly through the native `LlmAdapter` seam — Harness owns the agent loop and tool execution. The OAuth/inference protocol constants were taken from the open-source Qwen Code CLI (0.28.6) and are a **version-pinned compromise**; re-verify them when the CLI changes. See `cordis.patch.yml` for the loader entries (runtime, adapter, account bridge, search provider, context projection).

## Checks

```sh
npm install          # installs Harness peers for the test suite
npm test             # 81 offline contract/unit tests (no network, no paid calls)
```

Tests resolve Harness packages from the repo's `node_modules`; override with `DSH_PACKAGES=/path/to/node_modules` (the node_modules **root**, not the scoped `@deepseek-ai` dir).

## Limitations

- No image generation (the Qwen subscription exposes no such endpoint); video input not implemented; images inside tool results are textual placeholders.
- Weekly-credit **percentages** are not exposed to the OAuth token (only plan + reset after a 402); the dock shows what the API honestly reports.
- The context indicator is an estimate, not billing.

## License

MIT © 2026 X1mper