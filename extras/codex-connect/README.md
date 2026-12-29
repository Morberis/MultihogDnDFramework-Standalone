# Codex connection for MultiHog

This optional Windows server plugin manages a local Responses listener and connects it to MultiHog through the existing **Custom** provider. The optional browser shortcut opens the account, profile and role settings. Installing the source alone does not change any profiles or start the listener.

**Required for sign-in and generation** — a separately supplied, authorized `chatgpt-subscription-adapter` 0.2.0 package matching the [verified inventory](connector/integration/multihog-subscription/provider-install.mjs). It is a private dependency. This repository includes neither that package nor a client registration. Having a ChatGPT subscription alone is insufficient. Without the package you can build, test and inspect the management page and setup guidance. No sign-in or generation is available in that configuration.

## Build and test

Use Windows, Node 24, Git and a clean checkout. Run from this directory with a fresh output directory.

```sh
npm ci --ignore-scripts
npm test
npm run build
node release/install.mjs check "<host-root>" -
```

The last command checks an existing MultiHog installation without installing anything. The build includes the source adapter, installer, server management plugin, optional browser shortcut and dependency notices. It excludes the private provider and all account data.

The source suite reports skipped tests when host or provider prerequisites are absent. For native profile and dispatcher checks, set `STCS_MULTIHOG_STOCK_ROOT` to the absolute path of a separate clean MultiHog checkout with its locked dependencies installed. To run the full offline suite with a separately supplied provider, choose a new output path outside the game and run

```sh
node release/adapter/assemble.mjs "<provider-root>" "<host-root>" "<unused-runtime-directory>"
```

Assembly validates the provider and WebSocket library, runs the offline tests and requires zero skips. The assembled runtime is for local use only. Never commit or redistribute it.

See the [operator guide](connector/README.md) for installation, rollback, account handling and per-profile transport choices. The [protocol notes](connector/PROTOCOL.md) describe continuation, cancellation, tool calls and error handling. Sign-in, model discovery and generation require access to the relevant external services. Sending a test message can use subscription allowance.

The original integration is [MIT licensed](LICENSE). The provider, MultiHog and third-party dependencies retain their respective terms.
