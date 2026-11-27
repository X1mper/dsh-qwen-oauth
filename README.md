![Qwen, meet Harness. One Qwen sign-in for models, search and vision.](assets/readme-hero.svg)

<div align="center">

# Qwen inside DeepSeek Harness

**Code, search, and see with your Qwen subscription.**<br>
Your conversations, tools, and permissions stay in Harness.

[![Release](https://img.shields.io/badge/release-v0.1.0-bba7ff?style=flat-square&labelColor=202736)](https://github.com/X1mper/dsh-qwen-oauth/releases/tag/v0.1.0) [![Harness](https://img.shields.io/badge/tested_with-Harness_0.2.2--rc.5-b6f38b?style=flat-square&labelColor=202736)](#compatibility) [![Node.js](https://img.shields.io/badge/node-%E2%89%A524.9-8bd5ca?style=flat-square&labelColor=202736)](#compatibility) [![Qwen](https://img.shields.io/badge/subscription-Plus%2FPro-f0a8c0?style=flat-square&labelColor=202736)](#disclaimer) [![License](https://img.shields.io/badge/license-MIT-e9c98b?style=flat-square&labelColor=202736)](LICENSE)

[Quick start](#start) · [Features](#features) · [Architecture](#architecture) · [Checks](#checks) · [Release notes](https://github.com/X1mper/dsh-qwen-oauth/releases/tag/v0.1.0)

</div>

> ## ⚠️ Disclaimer
> Independent, **unofficial** plugin — **not affiliated with or endorsed by Alibaba / Qwen**. It signs in with your Qwen account via the official OAuth device flow, then calls the Qwen subscription API directly with that token, outside the official Qwen Code client. That is a **gray area of the Qwen Terms of Service**; your account could be rate-limited or restricted. **Use at your own risk.** An active **Qwen Plus/Pro** subscription is required (the legacy free OAuth allowance was discontinued on 2026-04-15).

---

<a id="features"></a>

## A little more room to build

`dsh-qwen-oauth` connects Harness to your **Qwen Plus/Pro** subscription. Sign in with a device code, pick a model, and keep working in the Harness interface you already use. No API key required.

| | What you get |
| :-- | :-- |
| 🔑 **Qwen sign-in** | Device-code OAuth, per-account credentials in the plugin's own home, named accounts with route aliases and token refresh. |
| 🧠 **Qwen models** | A live model catalog and streaming chat with reasoning (`enable_thinking` / `thinking_budget`) and cache-aware usage. |
| 🔎 **The web, built in** | Web search through Qwen's MCP backend, with citable source links. |
| 🖼️ **Vision** | Read user images as data-URL parts (provider requires sides > 10 px). |
| 🧵 **Harness owns the loop** | Tools, history, permissions and compaction stay in Harness — the adapter is a native, stateless `dsh-llm` provider. |
| 📊 **Context dock** | A CodexLimits-style pill + popover: occupied context, plan, and weekly-credit reset countdown. |

<a id="start"></a>

## Quick start

1. Download the release [`.tgz`](https://github.com/X1mper/dsh-qwen-oauth/releases/tag/v0.1.0).
2. Add it to your Harness profile and list the bundle:

   ```jsonc
   // profile package.json
   "dependencies": { "dsh-qwen-oauth": "file:/path/to/dsh-qwen-oauth-0.1.0.tgz" },
   "dsh": { "profile": { "bundles": [ /* ... */ "dsh-qwen-oauth" ] } }
   ```

3. Restart Harness, open **Settings → Qwen · OAuth**, and sign in with the device code.
4. Pick the **Qwen** provider in the model picker. To route web search through Qwen, set the `web` plugin's `searchProvider` to `qwen-oauth`.

<a id="compatibility"></a>

## Compatibility

| Requirement | Version |
| :-- | :-- |
| DeepSeek Harness | **0.2.2-rc.5** |
| Node.js | **≥ 24.9** |
| Qwen subscription | **Plus / Pro** (active) |

<a id="architecture"></a>

## Architecture

Unlike a binary bridge, this plugin talks to the model API directly through the native `LlmAdapter` seam — the Qwen subscription backend is an OpenAI-compatible API, so the adapter is stateless and **Harness keeps ownership of the agent loop and tool execution**.

The OAuth/inference protocol constants were taken from the open-source Qwen Code CLI (0.28.6) and are a **version-pinned compromise**; re-verify them when the CLI changes. Loader entries live in `cordis.patch.yml` (runtime, adapter, account bridge, search provider, context projection). Credentials never reach the browser; the HTTP bridge (`/api/qwen-oauth`) sits behind the Harness Connection fence.

<a id="checks"></a>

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