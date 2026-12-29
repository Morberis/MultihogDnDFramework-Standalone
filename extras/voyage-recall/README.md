# Voyage AI recall for MultiHog

Use the existing narrator recall callback to find relevant earlier turns within a save. The optional management page also supports text references, selected lore and index migration. MultiHog continues to own saves and prompt assembly.

**Data and costs.** Installing the source does nothing on its own. Once the server selects this plugin and a user saves a Voyage key, recall defaults on for that user’s eligible existing and future saves. Exclude any private saves **before** saving the key. Queries, relevant prior text and enabled reference material may be sent to Voyage AI and incur charges. With the shortcut installed, opening a save can start indexing. The [operator guide](voyage-connector/README.md) covers opt-outs, storage, what leaves the server and rollback.

## Build and test

Use Node 24 in a clean Git checkout. Run from this directory. The package has its own dependency lock and requires no changes to the game’s package files.

```sh
npm ci --ignore-scripts
npm test
npm run build
node voyage-connector/verify-install.mjs release
```

Use a fresh output directory for each build. The resulting `release/` contains an installer, the server plugin, an optional browser shortcut, documentation and notices. Follow the [installation instructions](voyage-connector/README.md#install-or-update-the-independent-package) before enabling the plugin.

For a stock host check, install MultiHog’s locked dependencies in an isolated checkout. Substitute its absolute path below. The check loads the built plugin, uses synthetic provider responses and makes no billable requests.

```sh
node voyage-connector/verify.mjs "<host-root>" release/plugins/voyage-recall
```

The [verification guide](voyage-connector/README.md#verify-offline) covers history preparation and the optional browser check. The [client reference](voyage-connector/API.md) describes explicit API calls. File and batch operations are separate from automatic recall.

The original module is [MIT licensed](LICENSE). The build includes third-party notices. MultiHog retains its own license.
