# MultiHog subscription connector

The STCS MIT notice ships beside the launcher and covers the original STCS integration. The separately supplied provider and its dependencies retain their own terms. Keep them separate when assembling or considering distribution.

This optional Windows server plugin manages a local subscription listener. It uses the existing MultiHog Custom provider with Responses format. Its local settings, authorization and request conversion are separate from the game.

## Management access

Use authenticated MultiHog accounts for remote access and for any server behind a reverse proxy. With accounts disabled, management is intended only for the server owner connecting directly through localhost or a loopback IP. Do not expose an accountless server through a proxy that can conceal the client address. The plugin cannot distinguish such a proxy from a local browser.

## Install the independent release

Use Windows, Git, Node 24 and a clean MultiHog Git checkout with its locked dependencies. Use the complete built release or extract it to a fresh directory outside the server’s plugin loader. Sign-in requires a separately supplied, authorized chatgpt-subscription-adapter 0.2.0 package. This repository does not distribute that private prerequisite or supply a download link. The installer verifies the exact file inventory. A subscription alone cannot replace those files. The archive contains no provider, account files, access tokens, game data or client registration. Without the provider, installation gives setup guidance only. Do not install a provider from an unverified source.

1. From the extracted folder, check the package and installation targets. Use physical paths. The last directory is the existing user folder with an extensions subdirectory. Use `-` instead to omit the optional menu shortcut.

       node install.mjs check "<host>" "<user-folder>"

2. Back up the user directory and stop the server. Run the installer with the approved provider folder. The installer qualifies the host and runtime locally before changing the installed plugin. A first-time installation cannot take over a manually managed directory. Preserve that directory separately before switching.

       node install.mjs install "<host>" "<user-folder>" "<approved-provider-folder>"

3. Enable `enableServerPlugins: true` in the host configuration and restart MultiHog. Open **Codex settings** in Extensions or go directly to `/api/plugins/codex-connect/manage` on that server. Use the signed-in MultiHog session. Without user accounts, use the server's local browser as the default administrator. Keep remote sessions on a protected connection.
4. To update, extract the next package separately and repeat the checks and installation. Keep the same host, Windows account and user directory. The installer refuses locally changed managed files and preserves the previous version under `.connector-versions` outside the plugin and shortcut loaders. To restore that version, stop the server, run the following command with the same targets and restart it. This restores software only.

       node install.mjs rollback "<host>" "<user-folder>"

The shortcut is optional. Removing it leaves the direct management URL and the server connector working. A host update requires checking the runtime again. Unrecognized host revisions must pass profile save, reopen, dispatch and protocol checks. No MultiHog source patch is needed.

## Configure the account and roles

1. Select **Add account**, **Continue with ChatGPT**, then **Open OpenAI sign-in**. Complete sign-in on the official page and use **Check sign-in**. Cancellation, denial and expiry leave the account disconnected.
2. Choose **Start connector**. This retrieves the account's model list. Automatic startup is off unless selected. **Stop connector** turns automatic startup off. Only one account is active per user at a time. Switching accounts stops that user's preceding listener. Sign-out reports the local result separately from remote revocation. Keep the same data root and account identity when switching from a launcher and stop that launcher first.
3. Pick a model, a supported reasoning effort and an optional transport override. Save a named profile. Assign it to the desired agent roles and confirm the displayed list. These are global role choices across games. Other roles and sampler settings stay intact. The narrator's current connection is managed in MultiHog. Reopen Connections & Models after editing. If another client edited a profile, refresh and review changes before restoring or recreating it. Restoring writes the connector's settings over that profile.
4. Separate profiles on the same account allow different reasoning levels, models and transports. Reusing one profile shares those settings. The context number, if reported, comes from the model. It does not reserve or resize a role's history. Each request carries its own input. The listener allows four concurrent operations per account by default. A fifth can receive HTTP 429. The upstream service can impose additional limits.
5. **Send test message** is voluntary. It sends a short fixed prompt on the selected model using defaults and may consume allowance. Real gameplay sends the role's supplied context. The usage view records measured token totals and the last request's transport, time and reported limits. Missing fields remain unavailable. It cannot tell you your subscription balance. Exports omit account and credential data. **Import settings** validates a local JSON export, shows a preview and applies it to a new draft only. Save the draft explicitly. The original server default is informational and is never imported automatically.

The profile creation record is saved before its native profile. If interrupted, refresh the page, select the named profile and review whether it needs to be recreated. After a failed switch check which account remains active. The previous automatic startup selection persists until a successful change.

Listener keys are protected with Windows user-scoped encryption and the local bearer is referenced by the native profile through MultiHog's secret manager. The connector appends an inactive named credential using the host's atomic storage functions to avoid switching any default connection. Keep this key assigned only to the local profile. Keep the adjacent empty Custom fallback. MultiHog selects the first remaining entry when you remove an active key. The empty fallback prevents automatic selection of a connector key. Check the active Custom key after manually rotating or deleting other native secrets. Protect the host user directory. Keep the loopback endpoint private. Never copy another server's account store or share a bearer. If the account is unavailable or a port is occupied, check the listener and sign-in before trying again. Do not replay an uncertain generation.

## Build and qualify from source

Run npm ci --ignore-scripts, npm test and npm run build in extras/codex-connect in a clean Git checkout. The resulting release/ directory is the independent package. The source tests report any skipped host or provider cases. Assembly reruns the complete integration suite with the supplied dependencies and rejects skips. For command-line setup use the source connector directory or the packaged adapter folder.

Run on Windows with Node 24. Supply the approved external provider 0.2.0 directory and a clean MultiHog checkout with its locked dependencies. From the connector directory, run

    node assemble.mjs <provider-root> <host-root> <unused-output-directory>

The assembler checks the exact inventory and hashes of all 104 provider files before copying any, checks the assembled copy, imports the installed entry point, and runs the full offline connector suite. It writes a receipt only on success with zero skipped tests. A matching external provider is a prerequisite for this package. The source branch contains neither that provider nor an OAuth client registration. The tests use an isolated loopback server, synthetic account data and provider events, and real MultiHog dispatch code. Assembly does not start a persistent service.

The assembler records the host commit and tree, tested compatibility, provider and peer fingerprints, passing checks and assembled file digests. It uses the host’s locked WebSocket library.

## Command-line alternative

Run the launcher from the assembled directory. Keep credentials in the service environment and the native protected secret store. Use separate user roots and secrets for independent servers. Only one process should own a given account store.

1. Set `STCS_MULTIHOG_DATA_ROOT` to an existing private data root and `STCS_MULTIHOG_USER` to the local user identity. Run `node multihog-subscription/launch.mjs setup`. Select an existing account or create one and complete the official sign-in. No raw access token needs to be pasted into the game.
2. Set `STCS_MULTIHOG_ACCOUNT` to that local account ID, `STCS_MULTIHOG_PORT` to an unused loopback port and `STCS_MULTIHOG_KEY` and `STCS_MULTIHOG_REPLAY_KEY` to independent random secrets. Each is 32–256 characters using letters, digits, hyphens, periods, underscores or tildes. The replay secret stays in the connector process. Keep it stable if you intend to resume signed tool history.
3. Run `node multihog-subscription/launch.mjs serve`. Choose the Custom provider and Responses format in MultiHog, use `http://127.0.0.1:<port>/v1/responses` and store the local bearer key as the profile's API key. Use a model ID from authenticated `GET /v1/models` and a reasoning level supported by that model. The external subscription token is never the profile key.
4. To disconnect, stop the owning launcher, keep the same user root, user and account selection, and run `node multihog-subscription/launch.mjs sign-out`. The command requires the exact confirmation `SIGN OUT`. Check the reported remote revocation separately from local disconnection.

The protocol guide (PROTOCOL.md in source, adapter/PROTOCOL.md in the archive) covers native request conversion, strict and advanced options, tool replay and provider limitations. The connector does not execute tools. The host decides which returned calls it will run. An HTTP response is successful only after the upstream terminal event. Any earlier streamed text is provisional. The ChatGPT subscription protocol requires explicit history and disables server storage. Unsupported token caps and sampling controls cannot be enforced by this connection.

## Choose the connection to OpenAI

The connector uses **Prefer WebSocket** by default. Set `STCS_MULTIHOG_TRANSPORT` for the launcher and restart it to change the default. In a MultiHog Custom profile, set the request header `X-STCS-Transport` to override it for that profile. Remove the header to inherit the default. The local connector consumes this header. It never sends it to OpenAI.

| Setting | Value | Behavior |
| --- | --- | --- |
| Prefer WebSocket | `prefer-websocket` | Send the complete input over a fresh socket for an ordinary request. Continue on a verified session when supplied. |
| WebSocket for verified conversations | `verified-only` | Use HTTP with complete input for ordinary requests. A trusted caller with a verified conversation can use a persistent socket. |
| HTTP | `http` | Use HTTP with the complete input. A profile can opt in by overriding this value. |

An unrecognized value is an error. Set the override on an independently saved Custom profile using MultiHog's authenticated profile API. The native **Replace with current connection** action rebuilds a profile from the connection snapshot and can drop this header. The two reviewed hosts do not copy the legacy Custom endpoint header box into that snapshot. Use the connector settings page to restore a managed profile, or use the native API for a manually managed one.

1. Read `GET /api/multihog/profiles` with the normal authenticated session. Select the saved profile by ID. Check that it targets your local Responses listener.
2. Keep the profile's existing `id`, `name`, `provider`, `config` and `secretRefs`. Preserve any other headers. For example, set `config.headers["X-STCS-Transport"]` to `"http"` to keep this profile on HTTP. Remove that key to inherit the default. Avoid duplicate spellings of the same header.
3. Send those fields to `POST /api/multihog/profiles/save` with the normal CSRF header, the current revision as `expectedRevision` and a fresh UUID as `mutationId`. Read the profile back. If the revision changed, reread it before editing. Never put a credential in the headers object.
4. Select that saved profile for the intended agent. A change to a saved profile does not reconfigure the separate current-connection snapshot.

MultiHog still connects to the local listener over loopback HTTP in all three modes. The assembler packages the checked `ws` 8.23.2 peer and its MIT license from the locked host dependencies.

Stock MultiHog does not supply trustworthy save and branch identities on this route. It never reuses prior provider context based on a prompt match, account or profile. This means **verified-only** and **HTTP** have identical behavior on ordinary stock requests. Prefer WebSocket may fall back to HTTP if a socket cannot be established before submission. Authentication and rate-limit errors are reported. Once a send is attempted, a disconnect leaves the outcome unknown and the connector never retries the request automatically.

## Continue a verified conversation

Only a trusted caller in the account-owning Node process should open a session. Obtain the save and branch IDs from authoritative game state and pass the current binding on every operation. A session fixes the account, model and binding at open time. Close it on edits that change the previous context, a save switch or a branch change. Open a new session with full history. The binding stays local. An explicit `policy` uses the same values as the header and defaults to the launcher's setting. HTTP mode rejects explicit socket opens before reaching the provider.

```js
import { openResponsesSession } from './subscription-host/index.mjs';

const binding = { saveId, branchId };
const session = await openResponsesSession({ accounts: context.accounts, accountId, model, binding, signal });
try {
    const start = await session.warmup({
        binding, stream_id: 'main', input: [{role:'user', content:'Prepare a short outline.'}],
    });
    const answer = await session.create({
        binding, stream_id: 'main', previous_response_id: start.id,
        input: [{role:'user', content:'Use three sections.'}],
    });
    // Consume answer.output only after successful completion.
} finally {
    session.close();
}
```

Opening a session authenticates and checks the model. It never starts a generation. Warmup sends `generate: false` and a successful completion establishes a predecessor. Use a different `stream_id` to fork from the latest completed response on any lane of this same session. A second argument to `create` can receive provisional events synchronously. Wait for the fork's in-progress event before advancing the source lane. Local admission permits one request per lane and four concurrent requests per session to match the provider adapter's account concurrency setting. Reuse up to 32 named lanes plus the default lane. Use one managed session per account.

A failed same-lane continuation invalidates the referenced predecessor. A missing predecessor needs an explicit fresh request with full input. A timeout, cancellation, lost socket or uncorrelated event closes the session and rejects pending calls with an unknown outcome. The connector never automatically reconnects or repeats an ambiguous request. The hosted service can close a socket after 60 minutes. The provider may limit tools, models, service options and transport access. Offline tests establish client behavior and do not prove live entitlement.

## Provider references

See [subscription models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference), [preview restrictions](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations), [error recovery](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery) and [WebSocket mode](https://developers.openai.com/api/docs/guides/websocket-mode/). Subscription-specific restrictions take precedence over general API examples.

### MultiHog generation timeout

Stock MultiHog 2026.12.280 has no connector-specific timeout setting in config.yaml. To request a different local deadline, supply the header below in the Custom profile. A shorter host or upstream deadline can still end the request. After a timeout, check the saved result before retrying.

The local listener accepts `X-STCS-Timeout-Seconds` on authenticated generation requests and echoes the effective override as a response header. It consumes the header locally. Requests without that override retain the original 180-second provider contract. Model discovery, separate session clients, login and other providers retain their own limits.
