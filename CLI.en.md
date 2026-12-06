# Feronavi CLI

[简体中文](CLI.md) · [Project guide](README.en.md) · [Code Mode](CODE_MODE.md)

Version 0.4.1 includes `feronavi-cli@0.1.0`, with the executable name `feronavi`. Its protocol is compatible with the platform 0.4.0 Code Mode v1 endpoint. Developers, scripts, and agents share the same server permissions, token scopes, version checks, plans, and receipts.

Platform 0.4.0 has an identity revalidation defect for tokens with a project whitelist, affecting login, identity queries, and `--assignee me`. These tokens require platform 0.4.1 or an instance containing the fix. Upgrade the instance while retaining the original token scope.

## Install

Node.js 20 or newer is required. Install the pinned version:

```bash
npm install -g feronavi-cli@0.1.0
feronavi --version
feronavi --help
```

From a source checkout, substitute `node packages/feronavi-cli/bin/feronavi.mjs` for `feronavi`. Alternatively, download `feronavi-cli-0.1.0.tgz` from the 0.4.1 release, verify its SHA256, and run `npm install -g /absolute/path/feronavi-cli-0.1.0.tgz`. Docker installation targets platform 0.5.0; confirm its artifacts are officially released before downloading. The platform and CLI package use independent version numbers.

## Connect and authenticate

Create a suitably scoped API token in the platform. Ordinary project and task commands do not require a chat model. Knowledge search uses the server's existing vector or keyword mode.

```bash
export FERONAVI_URL=https://feronavi.example.com
export FERONAVI_TOKEN=fero_example
feronavi auth status --json
feronavi auth login --project <project-uuid>
```

`auth login` verifies the identity before saving configuration. `--token-stdin` reads a token from standard input. Environment variables also work without saving configuration. Prefer them or standard input over `--token`, which can appear in shell history and process listings.

Configuration is stored at `${XDG_CONFIG_HOME:-~/.config}/feronavi/config.json`, or the path in `FERONAVI_CONFIG`. Directories use mode 0700 and files use 0600. The stored plaintext token is a local credential and is never included in CLI output. `auth logout` removes the saved token; revoke it in the platform to remove server access.

Precedence is command arguments, environment variables, then saved configuration. Choose `--url` for the instance root or `--endpoint` for the full Code MCP endpoint. Proxy prefixes are preserved. An incompatible Code Mode v1 handshake fails explicitly.

## Commands

Set project scope with `--project <uuid>` or the default saved at login. `--assignee me` resolves the real member ID through the server.

| Command                                                          | Purpose                                                   |
| ---------------------------------------------------------------- | --------------------------------------------------------- |
| `auth login/status/logout`                                       | Save credentials, inspect identity, clear the local token |
| `project list/get/members`                                       | Query projects and members                                |
| `work-item list --assignee me`                                   | Query tasks with status, type, plan, and text filters     |
| `work-item get <id>`                                             | Read current fields, version, and allowed transitions     |
| `work-item create --title "Task"`                                | Prepare a creation plan; default type is TASK             |
| `work-item update <id> --expected-version <n> --title "Updated"` | Prepare a versioned field update                          |
| `docs list/get/search`                                           | Read documents and search project knowledge               |
| `iteration list/report`                                          | List iterations and aggregate their work items            |
| `release list/check`                                             | List releases and inspect actual release checks           |
| `code search "task query" --names workitem.get`                  | Discover permitted capabilities and precise contracts     |
| `code execute --file script.js --input-file input.json`          | Execute reads, aggregation, or plan preparation           |
| `code request <id>` / `code cancel <id>`                         | Inspect execution or cancel unstarted steps               |
| `plan show <id>`                                                 | Read the complete plan and persisted receipts             |
| `plan commit <id> --hash <hash> --version <n>`                   | Review and confirm a fixed plan in a terminal             |

Use `--help` on each command for options. `--json` writes one JSON value to stdout; errors and confirmation prompts go to stderr. Ordinary queries return `{data, execution, facts, plan}`. Code execution and state commands expose the actual server structure. Commit returns `{receipt, state}`.

## Workflow 1: manage tasks in your terminal

```bash
feronavi work-item list --project <project-id> --assignee me --json
feronavi work-item create --project <project-id> --title "Document the endpoint" --assignee me --json > plan.json
feronavi plan show <plan-id> --json
feronavi plan commit <plan-id> --hash <plan-hash> --version 1 --json
feronavi work-item get <created-item-id> --json
feronavi work-item update <item-id> --expected-version <current-version> --description-file progress.md --json
```

Creation and updates prepare plans without changing business records. The returned plan includes its ID, hash, version, and expiry. Commit reloads the complete plan from the server and displays every step, parameter, and scope. Enter `yes` to submit it. Both stdin and stderr must be interactive terminals. Agents may prepare and display plans; the user confirms them. Plans expire after 15 minutes by default.

Read created IDs from verified `state.steps[].result`, then query the item to check its fields. Repeating a succeeded plan returns its existing receipt. Unknown, partial, or pending-approval outcomes do not count as complete success.

## Workflow 2: produce reports in scripts

```bash
feronavi iteration report <iteration-id> --project <project-id> --json > iteration-report.json
feronavi release check <release-id> --project <project-id> --json > release-check.json
```

Iteration reports contain `data.total/fetched/complete`, `byStatus`, and `byAssignee`. Reads use pages of 100 items, at most eight pages, divided into batches within server limits. Batch execution records and facts are retained. A capped report returns `complete:false` and exits 5. Check both the exit code and completeness. Multiple reads do not guarantee a single database snapshot.

A release check with `passed:false` retains the actual check details and exits 5. Read and export scripts can run unattended; committing a plan requires a terminal user's confirmation.

## Workflow 3: agent query and progress update

Discover the exact contracts first. Save this JavaScript function body as `progress.js`:

```javascript
const { workItem: item } = await api.call("workitem.get", {
  workItemId: input.id,
});
await api.propose("workitem.update", {
  workItemId: item.id,
  expectedVersion: item.version,
  description: input.description,
});
return { id: item.id, previousVersion: item.version };
```

```bash
feronavi code search "read and update tasks" --names workitem.get,workitem.update --json
feronavi code execute --file progress.js --input-file progress-input.json --request-id progress-001 --json
feronavi plan show <plan-id> --json
feronavi plan commit <plan-id> --hash <hash> --version <version> --json
feronavi work-item get <item-id> --json
```

Input JSON contains the real ID and progress text, for example `{"id":"<uuid>","description":"API checks complete; review the UI next"}`. Scripts explicitly return JSON and use `api.call` for reads and `api.propose` for preparation. TypeScript and module imports are unsupported. A model cannot confirm on behalf of the user.

## Exit codes and recovery

| Code | Meaning                                                                       |
| ---- | ----------------------------------------------------------------------------- |
| 0    | Successful read/preparation or verified commit                                |
| 1    | Business error, such as validation or a version conflict                      |
| 2    | Local argument or configuration error                                         |
| 3    | Authentication or authorization failure                                       |
| 4    | Network, timeout, protocol, or response-limit failure; outcome may be unknown |
| 5    | Incomplete report, blocked release, or commit not fully verified              |
| 130  | Interrupted                                                                   |

`--timeout` defaults to 120000 milliseconds and accepts 1..600000. Errors include a stable `error.code` and an available `requestId`. The CLI never automatically replays business requests. After timeout or disconnection, inspect `code request <request-id>` and `plan show <plan-id>`. Cancellation stops only unstarted steps and retains completed work. An early cancellation can prevent a later execution with the same ID; that execution returns its real `cancelled` state and exit code 5. An active interrupt or server `CANCELLED` error exits 130.

CLI is a terminal and scripting entry point; MCP Tools exposes direct tool calls, while MCP Code discovers and composes capabilities. The CLI uses Code Mode internally. Model planning, interpretation, and knowledge-model calls still contribute actual usage; no fixed token savings are promised.

## Continue your first task

After creating or importing tasks in the interface, use the CLI to read supported objects in the same project. Check identity and the default project with `feronavi auth status --json`, then query tasks. Review a full plan before confirming creation or updates, and read the receipt and object afterward. The CLI does not accept assistant drafts automatically or replace human confirmation. Platform 0.5.0 continues to use CLI 0.1.0; their versions are independent.
