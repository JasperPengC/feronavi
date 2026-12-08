<a id="top"></a>

<div align="center">
  <img src="public/brand/feronavi-icon.svg" alt="Feronavi" width="64" height="64" />
  <h1>Feronavi</h1>
  <h3>Give agents the goal. Keep your team in control.</h3>
  <p><strong>An open-source project workspace powered by Code Mode.</strong><br />Let agents connect project queries, data analysis and change plans through code.<br />Bring collaboration, confirmation and delivery into one shared workspace.</p>
  <p>
    <a href="#code-mode"><img src="https://img.shields.io/badge/Code_Mode-v1-4f6bed?style=flat" alt="Code Mode v1" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-526178?style=flat" alt="License: AGPL-3.0-only" /></a>
    <a href="#mcp"><img src="https://img.shields.io/badge/MCP-Server-4f6bed?style=flat" alt="Complete MCP server" /></a>
    <a href="#rag"><img src="https://img.shields.io/badge/RAG-Built--in-247a73?style=flat" alt="Built-in RAG assistant" /></a>
    <a href="#collaboration"><img src="https://img.shields.io/badge/CRDT-Collaboration-7861a8?style=flat" alt="CRDT document collaboration" /></a>
    <a href="#get-started"><img src="https://img.shields.io/badge/deploy-Self--hosted-526178?style=flat" alt="Self-hosted deployment" /></a>
  </p>
  <p>
    <strong><a href="#code-mode">See Code Mode in action</a></strong> ·
    <strong><a href="#get-started">Deploy Feronavi</a></strong> ·
    <a href="#mcp">Connect an agent</a> ·
    <a href="https://feronavi.com/en/">Website</a> ·
    <a href="https://feronavi.com/en/docs/overview/">Documentation</a> ·
    <a href="CHANGELOG.md">Changelog (Chinese)</a> ·
    <a href="#feedback">Feedback</a>
  </p>
  <p><a href="README.md">简体中文</a> / <strong>English</strong></p>
  <p><strong>Hundreds of business capabilities</strong> · <strong>3 Code Mode tools</strong> · <strong>Full plans before changes</strong></p>
</div>

<a id="overview"></a>

## From a task to a result you can verify

Review progress, find risks, propose a plan and update work items as one connected workflow. Feronavi brings requirements, work items, iterations, documents and releases together, giving agents the project context to act and teams the control to decide what changes and ships.

| Core capability | What it makes possible |
| --- | --- |
| **Code Mode** | Discover capabilities as needed, organize queries and data processing through code, and prepare change plans for confirmation |
| **Built-in RAG assistant** | Search across projects, answer with current business context and follow citations to the source |
| **Live collaboration** | Edit together, merge changes automatically and sync after a brief disconnection |
| **Dedicated AI usage tracking** | Review platform model calls by model, source and time, with historical usage and configuration snapshots |
| **Your deployment** | Keep data in your environment and choose your models and identity systems |

<a id="first-work"></a>

## 0.5.0: complete your first real task

Start with your own project and first task, or add team members and assignments. First-use guidance on the workbench and project list can be skipped and reopened. Progress comes from readable business data; unavailable data remains unknown.

Two small read-only examples provide a starting point while custom templates remain available. A template can finish partially: inspect the created project and its successful and failed items. Read back an uncertain result before creating another project. Projects, tasks, documents, and test records work without a model.

Bring existing data through CSV/XLSX files. Select a source, explicitly apply suggestions, and edit field, member, enum, default-type, and external-ID mappings. Members come from the target project; dry runs report invalid values by row. Changes that affect the result require another dry run. Review the stated losses before importing. Rollback retains subsequently changed items and items without a safe baseline, reporting each result separately. This is file import, with no promise of direct third-party API access or lossless migration.

The assistant offers drafts for personal progress, team handoff, and knowledge-backed work. Choosing one only fills the editable input and preserves the selected project and mode. Send it, read the evidence, review the proposal or full plan, confirm writes, and open the objects to verify. Continue through the interface, MCP, or CLI for the operations each supports.

CSV and PDF reports carry selected data out. Complete instance recovery needs the database, data volume, keys, and attachments. Encrypted migration packages also require their migration passphrase. See [exports, backups, and upgrades](UPGRADING.md).

<a id="code-mode"></a>

## Code Mode: hundreds of capabilities, three tools

**Write queries and data processing as code, run them on the server, and return the results the model needs.** Agents discover business capabilities available to their identity, then organize reads, filtering and aggregation in a sandbox. Changes begin with a complete plan for review.

Discover and compose supported capabilities across tasks, iterations, documents, testing and releases through three entry points, connecting multiple steps into one workflow.

For example, hand an iteration review to your agent:

> Review unfinished work in the current iteration, group it by assignee, and identify overdue items. Propose a plan first. After my confirmation, update assignments and states, then verify the results.

| Tool | What the agent does | What you get |
| --- | --- | --- |
| **`code.search`** | Find capabilities for the task, with precise input and output schemas | The tools needed for the job, filtered by current access |
| **`code.execute`** | Run JavaScript in a sandbox to read and aggregate data and prepare changes | Task results, execution evidence and a complete change plan for confirmation |
| **`code.commit`** | Submit fixed steps after user confirmation, with fresh permission checks | An execution receipt, followed by business reads to verify the outcome |

- **Process intermediate data where it runs.** Paginate, filter, group and deduplicate within a script, keeping returned content focused on the task.
- **Review the full plan before changes.** See the steps and fields for task creation, assignment changes and status updates before the confirmed plan executes.
- **Check what actually happened.** Server-recorded execution facts preserve partial completion, failures and unknown outcomes for verification and recovery.

[**Connect an agent and try Code Mode →**](#mcp) · [**Explore execution, examples and limits →**](CODE_MODE.md)

<details>
<summary>When should I use Code Mode or Tools?</summary>

| Entry point | Default | How to choose |
| --- | --- | --- |
| External MCP / npm stdio bridge | **Code Mode** | Discover capabilities and organize multi-step work through code; select Tools explicitly for the traditional interface |
| Built-in knowledge assistant / RAG | **Tools** | Retrieve knowledge and ask everyday questions directly; choose Code Mode manually for multi-step work in a new conversation |

Code Mode moves data processing to the execution environment. Actual token usage and latency depend on the model, task and data volume. Mode selection is explicit and does not change automatically based on the question. External clients must display the complete plan and obtain user confirmation before submitting it. Both modes enforce the same business permissions.

</details>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/01-workbench-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/10-workbench-light.png" />
  <img src="docs/screenshots/10-workbench-light.png" alt="Feronavi workbench showing projects, work items and team progress" width="100%" />
</picture>

<p align="center"><sub>A shared project workspace for teams and agents · Product preview · Demo data · <a href="#more-views">More views&nbsp;→</a></sub></p>

<a id="mcp"></a>

## Connect your agent. Put project context to work.

Connect Codex, Claude Desktop, Cursor, VS Code and other MCP-compatible clients through **Streamable HTTP or stdio**. Code Mode uses `/api/v1/mcp/code`, and the companion `feronavi-mcp@0.2.0` bridge defaults to Code Mode. The traditional Tools endpoint `/api/v1/mcp` remains available.

Agents can create work items, change assignments and states, maintain documents, manage iterations and releases, and read the data back to verify the outcome. The platform UI, built-in assistant and MCP share business services, permissions and audit rules. Account permissions and token scopes govern each operation.

[**MCP setup guide →**](https://feronavi.com/en/docs/mcp/) · [**Client configuration examples →**](packages/feronavi-mcp/README.md)

## CLI: use project capabilities from your terminal and scripts

**Version 0.4.1 adds the independent `feronavi-cli@0.1.0` package.** Use `feronavi` to query projects and tasks, search documents, export iteration summaries, and inspect release checks. Its protocol is compatible with platform 0.4.0 Code Mode v1; project-scoped tokens require the identity revalidation fix in 0.4.1. See the [compatibility notes](CLI.en.md). Task creation and updates prepare a plan; a terminal user reviews the complete plan before committing it.

`--json` provides structured output, while exit codes distinguish input, authentication, network, and incomplete results. Install it with `npm install -g feronavi-cli@0.1.0` (Node.js 20 or newer).

[**Installation, commands, and three workflows →**](CLI.en.md) · [**Package guide →**](packages/feronavi-cli/README.md)

<a id="rag"></a>

## Built-in RAG. Put your project knowledge to work.

**Turn the documents you've built up into answers you can use now.** The dedicated assistant works across projects or focuses on a selected project, combining document retrieval with current business information in one conversation.

> Why was this requirement designed this way? Use the design documents and current iteration to review the risks for this release, and include your sources.

- **Answers with sources.** Follow references to the original material, within project and document access rules.
- **Conversations that flow.** Streamed responses, Markdown, Mermaid diagrams and multiple conversations saved to your account on the server.
- **Analysis that leads to action.** Queries run directly; business changes are presented for your confirmation, then executed and verified.

Configure compatible chat and embedding models to use the assistant. Retrieval and Q&A are also available to external applications through MCP and public APIs.

<a id="rag-integration"></a>

<details>
<summary>Connect RAG: models, MCP and APIs</summary>

1. **Use it in the platform.** Follow the [knowledge assistant guide](https://feronavi.com/en/docs/assistant/) to configure chat and embedding models, publish the project documents you want to search, and confirm indexing is complete. Then select a project scope in the assistant and ask a question.
2. **Use it through an agent.** Follow the [MCP setup guide](https://feronavi.com/en/docs/mcp/), then use `rag.projects` to list accessible projects, `rag.search` to retrieve material and `rag.chat` for answers with citations.
3. **Connect your application.** Get the OpenAPI 3.1 description from your instance at `GET /api/v1/openapi.json`. Authenticate with a platform API token using Bearer authentication. Use `POST /api/v1/rag/search` for retrieval and `POST /api/v1/rag/chat` for Q&A; the description includes request and response schemas, conversations and streaming endpoints.

The OpenAPI description covers the public RAG API. Retrieval and citations respect the current identity, the token's project scope and document permissions.

</details>

<a id="ai-usage"></a>

## Track AI usage, even as your models change

**Dedicated call records and analytics make model usage visible.** Model requests made by the platform retain the model and configuration version used at the time, so their history remains traceable after a model change.

- **See trends and individual calls.** Filter by time, model, source and status to review token usage and latency.
- **Reconcile usage after failures.** Durable recovery records usage after persistence failures; usage missing from the provider is marked as unknown.
- **Switch knowledge indexes with confidence.** Embedding model changes require an impact preview and a second confirmation. The new configuration takes effect after a successful rebuild; failures retain the previous configuration and index.

Model requests made independently by external MCP clients are tracked by those clients.

<a id="collaboration"></a>

## Write together. Move the project forward together.

Refine a proposal, capture a discussion or prepare a delivery handbook together, while an agent organizes work items and moves the iteration forward.

- **Edit together.** Write in the same project document, merge changes automatically, and review or restore earlier revisions.
- **Keep writing through a disconnection.** Continue editing a document that has already loaded. Changes are saved in the current browser, then synced and merged when the connection returns.
- **Coordinate with agents.** Business changes follow shared permission and version rules. Conflicts are reported explicitly, so the person or agent making the change can check the latest state before retrying.
- **Stay up to date.** Business changes and in-app notifications update automatically across browser tabs and service instances.

<details>
<summary>How collaboration and offline recovery work</summary>

Document content uses Yjs CRDT to merge concurrent edits. Structured operations such as work items, scheduling and approvals use version checks, idempotent execution, transactions and events emitted after commit. Synchronization and notifications respect access permissions.

Opening a document for the first time requires a connection. Offline edits are saved in the current browser; recovery after closing the page requires local storage to be available. These records cannot be retained if the browser disables both IndexedDB and localStorage.

</details>

## Built for the full delivery cycle

From today's tasks to the next release, each step has a view that fits the work.

| Part of the work | Platform capabilities |
| --- | --- |
| **Capture and break down** | Product attribution, requirement revisions and change impact; tasks and subtasks with discussions and attachments |
| **Plan and deliver** | Milestones, iterations and releases; boards, tables, calendars and timelines |
| **Test and release** | Versioned test cases, test plans, failed runs linked to defects and retests; PR/CI/build evidence, release gates and feedback |
| **Document and hand over** | Collaborative document editing, offline recovery, navigation, revision history, permissions and rollback |
| **Coordinate and automate** | Custom workflows, approvals, automation, SLAs and in-app notifications |
| **Review and oversee** | Personal workbench, burndown, cumulative flow, portfolios and audit records |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/04-wiki-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/11-wiki-light.png" />
  <img src="docs/screenshots/11-wiki-light.png" alt="Feronavi project handbook with navigation, content and a table" width="100%" />
</picture>

## Capabilities backed by real execution

Concurrent editing and offline recovery, business operations through a real Codex client, and Docker deployment with backup and restore have all been exercised. The automation scripts ship with the source so you can repeat the checks in your environment.

<details>
<summary>See the validation scope</summary>

- **Collaboration checks:** Concurrent editing, offline recovery, synchronization across tabs and service instances, and permission isolation.
- **Agent checks:** MCP business workflows, action confirmation, idempotent execution and reading back persisted results, also exercised through a real Codex client.
- **Deployment checks:** Fresh Docker installations, service restarts, backup and restore, and matching build artifacts between source and container images.

These checks validate business behavior and data consistency. Task planning and interaction in each client depend on its MCP support and the model it uses.

</details>

## Open source. Your deployment.

Run it in your own environment, with your own model providers and identity systems. Roles and data scopes govern access; OIDC, LDAP / AD, 2FA and SCIM 2.0 connect to the way your team manages accounts.

Chinese and English interfaces, light and dark themes, and email, IM, webhooks and third-party integrations you can configure as needed.

<a id="get-started"></a>

## Get started

The Docker installation below targets **0.5.0**. Confirm its artifacts have been published before installing. See the [CLI guide](CLI.en.md) for the independent command line client. Obtain the official images, source archive, CLI package, and companion MCP bridge package from the [release page](https://github.com/JasperPengC/feronavi/releases/tag/v0.5.0).

With Docker Compose installed, download the Compose file and start a new instance. No Node.js installation or source compilation is required:

```bash
mkdir feronavi && cd feronavi
curl -fL https://raw.githubusercontent.com/JasperPengC/feronavi/v0.5.0/compose.yaml -o compose.yaml

# First installation: create a local database password
(umask 077; test -e .env || echo "DB_PASSWORD=$(openssl rand -hex 24)" > .env)

docker compose pull
docker compose up -d --wait
docker compose ps
```

Once the services are ready, open [http://127.0.0.1:3000/setup](http://127.0.0.1:3000/setup) to create your organization and administrator.

The current source also provides a fixed-version guided installer. It requires Bash, Docker Engine and Compose; installation users do not need Node.js. From the source root, check first, then confirm installation into a new empty directory:

```bash
bash scripts/install.sh check --directory "$PWD/feronavi-install" --version 0.5.0 --compose-file compose.yaml
bash scripts/install.sh install --directory "$PWD/feronavi-install" --version 0.5.0 --compose-file compose.yaml
# Keep the configuration after failure and read this installation's limited diagnostics
bash scripts/install.sh diagnose --directory "$PWD/feronavi-install"
```

The guided entry point accepts Linux amd64 and ARM64 (aarch64), binds to `127.0.0.1:3000` by default and accepts `--port` to change the port. It reports success only when app, worker, db and cache are all healthy. It does not install Docker, overwrite nonempty directories, upgrade existing instances or remove data volumes. A fixed-version installer archive contains the script, Compose, `manifest.json` and `SHA256SUMS`; verify the checksums before use and check the official release listing for availability. For an existing manual Compose installation, run `docker compose ps` with its original project name. See [UPGRADING.md](UPGRADING.md) for upgrades and recovery.

The guided install has been exercised in a Linux amd64 container connected to Docker Engine. A fresh native Linux host has not completed separate acceptance. After extracting an installer archive, run `sha256sum -c SHA256SUMS`, then run `bash install.sh check` and `bash install.sh install` from that archive directory.

In 0.4.1, email password recovery requires mail configuration and an administrator-saved public MCP URL (`mcp.publicUrl`). Save the full reverse-proxy URL in MCP settings. Recovery links use its origin, not request Host or forwarding headers; without a valid public URL, email recovery is unavailable. Changing an AI provider URL also requires supplying the corresponding API key again.

These commands pull `ghcr.io/feronavi/feronavi-app:0.5.0` and `ghcr.io/feronavi/feronavi-db:16-0.2.2`. The cache image is `ghcr.io/feronavi/feronavi-cache:8-0.1.1`, based on official Valkey 8 with OS security updates. The companion MCP bridge is `feronavi-mcp@0.2.0`. The 0.5.0 image targets are **Linux amd64 / arm64**, excluding 32-bit ARM. Refer to the official release notes for the completed acceptance scope. See the [0.5.0 upgrade and recovery notes](UPGRADING.md), and confirm the target artifacts have been officially released before upgrading.

Before opening access to your team, follow the [production deployment guide](https://feronavi.com/en/docs/deployment/) to configure an HTTPS reverse proxy. Before upgrading an existing instance, follow the [backup and upgrade guide](https://feronavi.com/en/docs/operations/) to back up the database and data volume and review the database image's migration requirements. See [quick start](https://feronavi.com/en/docs/quick-start/) for first access to a remote server and startup troubleshooting.

<details>
<summary>Build from source</summary>

To try or modify the current source, clone the main branch into a separate directory and build it:

```bash
git clone --branch main --depth 1 https://github.com/JasperPengC/feronavi.git feronavi-source
cd feronavi-source
(umask 077; test -e .env || echo "DB_PASSWORD=$(openssl rand -hex 24)" > .env)
docker compose -f compose.yaml -f compose.source.yaml up -d --build --wait
```

The first build compiles database extensions and can take some time. For an existing instance, keep its directory, project name and data volumes. Set `FERONAVI_VERSION` and `FERONAVI_DB_VERSION` explicitly in `.env` when upgrading.

</details>

For your first project, start here:

1. Create a project, invite teammates and break your first requirement into work items.
2. Publish a project document, follow the [knowledge assistant guide](https://feronavi.com/en/docs/assistant/) to configure models and complete indexing, and ask the assistant a question that needs a cited source.
3. Create an API token, follow the [MCP setup guide](https://feronavi.com/en/docs/mcp/) to connect an agent, and ask it to review progress and suggest the next step.

<a id="documentation"></a>

## Integration and help

The [documentation](https://feronavi.com/en/docs/overview/) covers installation, everyday collaboration, agent access and operations. Start with the guide for your current task:

| I want to… | Start here |
| --- | --- |
| **Install a new instance** | [Quick start and first-run setup](https://feronavi.com/en/docs/quick-start/) |
| **Open access to my team** | [Production deployment and reverse proxies](https://feronavi.com/en/docs/deployment/) |
| **Manage projects and tasks** | [Projects and plans](https://feronavi.com/en/docs/projects/) · [Work items and views](https://feronavi.com/en/docs/work-items/) |
| **Write and collaborate on documents** | [Project documents](https://feronavi.com/en/docs/documents/) |
| **Connect an agent** | [MCP client configuration and access](https://feronavi.com/en/docs/mcp/) |
| **Understand Code Mode** | [The three-tool workflow](#code-mode) · [Execution and compatibility](CODE_MODE.md) |
| **Use the knowledge assistant** | [Model setup, retrieval and conversations](https://feronavi.com/en/docs/assistant/) |
| **Manage members and permissions** | [Permissions and identity](https://feronavi.com/en/docs/permissions/) |
| **Back up or upgrade an instance** | [Backups, migration and upgrades](https://feronavi.com/en/docs/operations/) |
| **Troubleshoot a problem** | [Frequently asked questions](https://feronavi.com/en/docs/faq/) |
| **Report a security issue** | [Security reporting instructions](SECURITY.md) |

For application integrations, see [RAG tools and public APIs](#rag-integration) and the [MCP stdio bridge package reference](packages/feronavi-mcp/README.md).

<a id="more-views"></a>

## More views

<details>
<summary>Explore project overviews, delivery insights, timelines and themes</summary>

| Projects and delivery | Workspace and appearance |
| --- | --- |
| [Project board](docs/screenshots/03-board.png) | [Knowledge assistant](docs/screenshots/12-assistant.png) |
| [Project overview](docs/screenshots/02-project-overview.png) | [All projects](docs/screenshots/09-projects.png) |
| [Iteration insights](docs/screenshots/05-insights.png) | [Personal preferences](docs/screenshots/07-settings.png) |
| [Delivery timeline](docs/screenshots/08-timeline.png) | [Sign-in page](docs/screenshots/06-login.png) |
| [Dark workbench](docs/screenshots/01-workbench-dark.png) | [Dark document reader](docs/screenshots/04-wiki-dark.png) |

Screenshots use fictional teams and business data in a dedicated demo environment. Transparent backgrounds and custom, unbranded frames accompany the main screenshots, which follow your light or dark reading theme.

</details>

<a id="acknowledgments"></a>

## Acknowledgments

Thanks to the following supporters for providing model API access and usage credits during Feronavi's development.

### Sponsorship

- [Xlinks](https://api.xlinks.site/)

### LINUX DO community support

- [Agent Router](https://agentrouter.org/)
- [Any Router](https://anyrouter.top/)
- [千刀佬](https://linux.do/u/andrew-hh)

*Listed in no particular order.*

## Community

This project is shared in the [LINUX DO](https://linux.do) community.

<a id="feedback"></a>

## Feedback and license

Issues are welcome for bug reports and suggestions. The project is developed and maintained by its owner and does not currently accept Pull Requests. Please follow the [security reporting instructions](SECURITY.md) for vulnerabilities instead of disclosing details in a public issue.

Feronavi is licensed under [AGPL-3.0-only](LICENSE).

[Back to top ↑](#top)
