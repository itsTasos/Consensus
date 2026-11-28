# Consensus

**Keep coding agents in sync with shared project context.**

Consensus gives developers and their agents a shared view of planned work, code contracts, dependencies, and decisions. An agent can declare which files it plans to touch, retrieve the requirements relevant to its task, and see when another developer's changes affect that plan. The dashboard shows who is doing what and where work overlaps.

[Try it locally](#try-it-locally) · [Connect your agents](#connect-your-agents) · [Deploy for a team](#deploy-for-a-team) · [Run the tests](#development)

![Consensus workspace overview showing the knowledge graph, live sync activity, and an overlapping-work conflict](docs/dashboard.png)

## What it does

| When | Consensus |
| --- | --- |
| Two agents plan changes to the same files | Shows an **Overlapping work** conflict and the two task owners. |
| A contract changes while another task depends on it | Flags the downstream plan as **stale** and makes the revised requirements available. |
| An agent starts a task | Builds a focused context capsule with relevant decisions, requirements, and links to detail. |
| A laptop goes offline | Queues writes locally and replays them after reconnecting. Cached reads carry a freshness warning. |

## Try it locally

You need **Node.js 22.11+** and **Git**. From this repository:

```sh
npm ci
npm run build
npm run demo -- --dashboard
```

Open the dashboard link printed in the terminal. The demo creates two temporary Git clones, changes a shared contract, and replays a write made while the server was offline. Press **Enter** to stop and clean up the demo. On Windows, use `npm.cmd` if PowerShell blocks the npm script shim. The demo uses embedded PostgreSQL and simulated MCP clients, so you can try it without Docker or a model account.

## Connect your agents

Install the `.tgz` from the [GitHub releases](https://github.com/itsTasos/Consensus/releases), or run `npm pack` here to build one from source. Install by archive path so npm uses this project’s package.

```sh
npm install -g /path/to/consensus-0.2.0.tgz
consensus --version
```

Open two **full Git clones of the same repository** with at least one commit. In the first clone:

```sh
consensus init --workspace "Team workspace" --agent codex --configure
consensus doctor
consensus dashboard
```

In the second clone, paste the `cm1.` invitation printed by `init`:

```sh
consensus join "<invite>" --agent antigravity --configure
consensus doctor
```

Open each clone in its respective agent and start a new session. Approve the project MCP server and any lifecycle hooks your client prompts you to trust. For Claude Code, use `--agent claude`. Antigravity uses a project-local MCP entry. Run `consensus watch` in its clone if you also want continuous Git metadata scans. Other stdio MCP clients can point to the installed CLI with `mcp --repo /path/to/clone --agent generic`.

In the first agent, call `consensus` tool `intent` with `id: "task/setup-a"`, `title: "Update setup"`, and `claims: ["README.md"]`. In the second, declare `task/setup-b` with the title `Review setup` and the same path claim. **Overview → Open conflicts** should show both plans. The same workflow works across computers when the owner initializes against the team’s HTTPS server.

### MCP tools

| Tool | What to use it for |
| --- | --- |
| `status` | Check task ownership, dependencies, and conflicts. |
| `context` | Fetch a budgeted capsule for a task or query. |
| `intent` | Declare a planned task, component, or contract with paths and dependencies. |
| `publish` | Share an approved result, contract, or decision. |
| `sync` | Fetch changes and invalidations since a capsule revision. |
| `explore` | Search entities or read an entity’s revision history. |

For a new declaration, use `expected: 0`. For an update, pass the last revision you read and the full desired entity. Create a dependency before referencing it with `{ "type": "depends", "to": "contract/ledger" }`. For clients with Consensus lifecycle hooks, use `@mesh-task task/report` to select a task in a prompt. An owned task can be completed with a Git commit trailer such as `Consensus-Complete: task/report`.

## Deploy for a team

The self-hosted team deployment runs a Node.js container behind Caddy with an external PostgreSQL database. The [operations guide](docs/operations.md) covers setup, staging checks, monitoring, owner recovery, backups, and rollbacks. Set `CONSENSUS_PROVISION_KEY` or `CONSENSUS_PROVISION_KEY_FILE` in the owner’s terminal, then create a workspace at the team’s HTTPS origin.

```sh
consensus init --server https://consensus.example.com --agent codex --configure
consensus recovery-code
```

Store the recovery code in your team’s password manager. Use `consensus invite` for each additional member. Dashboard session links grant access for up to eight hours. Share invitations with teammates and open dashboard links in your own browser.

### What leaves the machine

The Git bridge shares metadata about supported committed files, such as paths, symbols, import relationships, and Git fingerprints. Automatic sync keeps source file contents, uncommitted edits, and prompt bodies on the device. Agents can also send the task plans, summaries, and contracts you ask them to publish. Shared text is project data. Review it before using it as input to an agent or sharing it outside your workspace.

The server scopes credentials to a workspace and separates device, agent, and dashboard access. The CLI uses the OS credential store when available. Set `CONSENSUS_CREDENTIAL_STORE=keychain` on team clients to require it. See the [operations guide](docs/operations.md#client-credentials-and-owner-recovery) for headless environments and upgrade details.

## Development

```sh
npm ci
npm run check
npm test
npx playwright install chromium
npm run test:browser
```

The integration suite exercises Git, MCP, permissions, revisions, offline replay, migrations, and owner recovery. Set `CONSENSUS_TEST_DATABASE` to a disposable PostgreSQL database to use the same backend as the team deployment. The restore drill also needs `CONSENSUS_TEST_RESTORE=1`, PostgreSQL client tools, and permission to create disposable databases. Set `CONSENSUS_CHROMIUM` to use an installed Chromium-compatible browser. The [benchmark](BENCHMARK.md) records a local comparison with shared Markdown.

| Directory | Responsibility |
| --- | --- |
| `packages/bridge` | CLI, MCP, agent configuration, Git scanning, and offline state |
| `packages/core` | Context ranking, temporal graph, and conflict rules |
| `packages/server` | API, WebSocket replay, workspace access, and PostgreSQL |
| `packages/dashboard` | React workspace overview, knowledge graph, and task history |

Existing ContextMesh enrollments, invitations, and data remain compatible. Upgrade the server before the clients and follow the [upgrade steps](docs/operations.md#upgrades-and-rollback).
