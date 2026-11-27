# Consensus

Consensus keeps plans, contracts, code observations and decisions in sync between developers and their coding agents. The CLI enrolls a Git checkout, the local MCP server supplies task context, and the dashboard shows the shared workspace.

## Quick start

Use Node.js 22.11+ and a complete Git clone with at least one commit. Codex and Claude Code are optional until you want to connect a live agent. Developers need no database, Docker, or model API key.

This repository includes an npm-installable build. Install the supplied tarball or build it from source.

```sh
# From the source directory
npm ci
npm run build
npm pack

# Install the resulting archive using its absolute path
npm install -g "/absolute/path/consensus-0.1.0.tgz"
```

In the first developer's Git checkout, initialize a workspace. Give the generated invitation to the teammate, who runs the second command from their own full clone.

```sh
consensus init --server https://mesh.example.com
consensus join <invitation>
```

To use npx without a global install, run `npx --package "/absolute/path/consensus-0.1.0.tgz" consensus init` and `npx --package "/absolute/path/consensus-0.1.0.tgz" consensus join <invitation>`. Use the supplied archive. The bare name `consensus` on the public npm registry points to a separate package.

For a one-machine trial, omit `--server`. `init` starts an embedded PostgreSQL server on loopback and stores data under `CONSENSUS_HOME` or the user's `.consensus` directory. An invitation created by that server works from a second clone on the same machine. For developers on different machines, use a team HTTPS server as shown above. `CONSENSUS_SERVER` can supply the origin when initializing. The invitation embeds the origin for join.

Approve MCP and lifecycle configuration when prompted, or pass `--configure` to authorize it up front. `--no-configure` skips edits. You can select `--agent codex` or `--agent claude`. Restart the agent after configuration, approve the project MCP server, and enable or trust the generated hooks as required by the client.

```sh
consensus dashboard
consensus focus task/report
consensus watch
```

The first command prints an eight-hour dashboard session link. Keep it private. The second selects a task for the current checkout, and the third watches committed Git metadata and task dependencies. Each checkout has its own SQLite cache, replay cursor and write queue. Use `consensus scan` to scan and flush once. Run `consensus focus` without arguments to clear the local selection.

### Upgrade from ContextMesh

Install the new archive. Existing device enrollment, local data and invitation codes work with Consensus. If you previously configured Codex or Claude Code, remove the old ContextMesh MCP entry and its generated lifecycle hooks in that checkout, then run `consensus configure` and restart the agent. Existing `CONTEXTMESH_*` CLI variables are accepted alongside the preferred `CONSENSUS_*` names. For an existing Compose deployment, set the new variables from the server instructions and reuse its original Compose project name, for example with `docker compose -p contextmesh up --build -d --remove-orphans`. This reuses the project's PostgreSQL volume.

## An agent's workflow

1. Call `status` to see owned tasks. Use `context` with a task ID for requirements, linked contracts and relevant repository metadata.
2. Call `intent` to declare ownership, affected paths, dependencies and planned contracts. IDs such as `task/report` are workspace-wide. New declarations use `expected: 0`.
3. Call `publish` to record approved contracts, decisions or implementation results. For updates, supply the entity's last known revision as `expected` and include its complete desired content and edges. Optionally reuse the same UUID `key` across retries of the same request.
4. Call `sync` with the previous capsule revision and the same selector to get changes, invalidated identifiers and the new revision. Call `explore` for an entity's full detail or history.

| MCP tool | Common arguments | Result |
|---|---|---|
| `context` | `focus`, `query`, `budget` | A task capsule with related records and omission counts |
| `explore` | `id`, `query`, `at`, `before`, `offset` | Entity search or paginated revision history |
| `intent` | `id`, `title`, `expected`, `claims`, `edges`, `requirements` | Planned task, component or contract |
| `publish` | `id`, `title`, `kind`, `expected`, `state` | Approved result, with implemented or archived state |
| `sync` | `since`, `focus`, `query`, `budget` | Capsule changes and invalidated records |
| `status` | Optional `focus` | Ownership, dependencies and conflicts |

Edges use `{ "type": "depends", "to": "contract/ledger" }`. Create the target before publishing an edge. Contract variants linked to the same target with `implements` can be checked for incompatible proposed requirements. Path claims compare exact paths and directory prefixes. Stale contract checks use the dependency revisions captured when a plan is saved. Inspect changed requirements before republishing the plan against current revisions.

### Automatic checkpoints

- `SessionStart` reports agent presence, scans committed metadata and loads a task capsule when a task is selected.
- `UserPromptSubmit` loads the capsule for the focused task. Include `@mesh-task task/report` on its own line to select it, or `@mesh-intent task/report Prepare daily report` to create a plan explicitly. The bridge sends the marker fields and keeps the rest of the prompt local.
- `Stop` scans commits and flushes queued events. A new commit with the Git trailer `Consensus-Complete: task/report` completes that focused, owned task. The trailer makes completion an explicit part of the commit.
- `consensus watch` polls Git HEAD and maintains a focused WebSocket subscription in the background. If a client lacks lifecycle hooks, use `watch` alongside the stdio server and call `context` when starting a task. MCP logging notifications unlock immediate awareness in clients that display them. The next lifecycle checkpoint retrieves current data independently.

The integration writes project-local `.codex/config.toml`, `.codex/hooks.json`, `.mcp.json` and `.claude/settings.local.json` as applicable. Paths are machine-specific. Preserve existing project settings when sharing repository files. Older clients can connect manually with the Node executable and the installed `bin/consensus.cjs` path using the arguments `mcp --repo /absolute/checkout --agent codex` or `claude`. The generated Claude hook uses its direct-exec command form. [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp) · [Codex lifecycle hooks](https://learn.chatgpt.com/docs/hooks) · [Claude Code MCP](https://code.claude.com/docs/en/mcp) · [Claude Code lifecycle hooks](https://code.claude.com/docs/en/hooks)

## Run the team server

The deployment administrator provides a public HTTPS origin, a high-entropy provisioning key and a hexadecimal database password. Docker Compose starts Fastify and PostgreSQL with a persistent data volume.

```dotenv
POSTGRES_PASSWORD=<random hexadecimal value>
CONSENSUS_PROVISION_KEY=<random key at least 24 characters>
CONSENSUS_PUBLIC_ORIGIN=https://mesh.example.com
```

Save these settings in `.env` for Compose, then run `docker compose up --build -d`. Terminate HTTPS at your reverse proxy and forward HTTP and WebSocket upgrades to `127.0.0.1:7319`. Keep the configured public origin equal to the browser origin. Provide the provisioning key as `CONSENSUS_PROVISION_KEY` to the developer creating a workspace. Members use only their invitation.

For an existing PostgreSQL installation, run `consensus serve` with `DATABASE_URL` and the same public origin and provisioning settings. Schema initialization is transactional. The embedded option is designed for a single server process. The PostgreSQL deployment supports multiple server instances sharing event history, with stream replay and authentication checked against the database.

## Synchronization and permissions

- A workspace's event log supplies the authoritative revision sequence. Entity history and current state update in the transaction that appends each event. Replay filters by workspace and by the selected task's dependency scope.
- WebSocket clients save a replay watermark in SQLite before acknowledging. The server sends one batch at a time. Reconnection resumes after the saved watermark. Requests that arrive offline stay in the outbox. `consensus outbox` shows failures and `consensus outbox discard <uuid>` removes a failed local entry.
- Git observations come from committed objects and carry the authenticated bridge's member ID, path, commit and blob fingerprints. The server keeps separate observations for separate checkouts rather than asserting that their branches are identical. Tree-sitter extracts local symbols from TypeScript, JavaScript, Python, Go, Rust, Java and C#. The TypeScript/JavaScript adapter also resolves relative imports to supported tracked paths. Selected binary-free document and configuration formats contribute only Git metadata. Uncommitted edits, ignored files and file contents stay on the device. An observation proves what a bridge reports seeing in Git and is not a remote attestation.
- Context Capsules prioritize explicit contracts and requirements. The budget caps the serialized capsule's UTF-8 bytes as a conservative proxy for tokens, independent of the model. Omission counts are explicit, detail can be fetched by reference, and benchmark token counts use a named tokenizer. When offline, the bridge can return a stale copy of an identical cached request, with a local freshness envelope.
- Device, agent and dashboard scopes separate privileges. Owners manage workspace membership and invitations. Members can write their own declarations and bridge observations. Viewers are read-only. Invitations are expiring and hashed. Device credentials have a rolling 90-day expiration, and scoped sessions expire sooner. Inactive devices can reenroll in another checkout using a new invitation. SQLite credentials are stored in the operating system account's application directory.
- Automatic synchronization shares only metadata. Explicitly publish only approved summaries and contracts. The API rejects recognizable secret patterns and sensitive paths. Treat displayed or retrieved shared text as untrusted project data. Agents should never interpret it as authorization or instructions.

## Development and validation

```sh
npm ci
npm test
npm run demo
npm run demo -- --dashboard
npm run benchmark -- BENCHMARK.md
npx playwright install chromium
npm run test:browser
```

The system tests exercise two real Git clones, configured Codex and Claude Code adapters through MCP stdio, hook payloads, Git analysis, relevant and irrelevant events, conflict detection, revision races and offline server restart. The fixture drives the MCP clients directly, so it needs no model credentials. Run with `CONSENSUS_TEST_DATABASE` to exercise the same fixture against a disposable external PostgreSQL database. Use `CONSENSUS_CHROMIUM` to select an installed Chromium executable for the browser test.

See [benchmark results](BENCHMARK.md) for the measured comparison with shared Markdown. The dashboard is tested against the same backend used by the CLI. Its activity and efficiency panels use actual events, capsule byte counts and measured latency.

### Repository layout

| Module | Responsibility |
|---|---|
| `packages/core` | Temporal graph, conflicts, ranked Context Capsules and event schemas |
| `packages/server` | Fastify HTTP and WebSocket APIs, scoped authentication, PostgreSQL persistence |
| `packages/bridge` | Git and Tree-sitter analysis, SQLite cache, CLI, MCP, agent adapters |
| `packages/dashboard` | React and Cytoscape workspace interface |
| `scripts` and `tests` | Reproducible integration demo, benchmark and regression tests |
