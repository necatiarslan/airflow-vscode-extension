# Airflow VS Code Extension — Review

- **Date:** 2026-12-09 (review of `ccf819e`), updated after fix commit `f1fcff7`
- **Branch / version:** `workbench`, package version 1.11.0
- **Scope:** code review, features review, and a comparison of API usage against the current Airflow REST API
- **Reference spec:** Airflow **3.4.0** ("stable" docs). The spec is `airflow-core/src/airflow/api_fastapi/core_api/openapi/v2-rest-api-generated.yaml` at tag `3.4.0`, API version `2`, with 134 public operations under `/api/v2`.
- **Build health:** `tsc --noEmit` passes, and `eslint src` reports 0 errors and 13 warnings (all `curly`, all auto-fixable). These were the same before and after `f1fcff7`.
- **Related:** [api_gap_analysis.md](api_gap_analysis.md) covers endpoint coverage and which features to build next.

**Status markers used below:** ✅ fixed in `f1fcff7` · 🟡 partly fixed · ⬜ open · ➖ won't fix (reason given)

---

## 1. Executive summary

The extension covers a lot of ground: DAG tree, workbench, DAG view, reports, an admin area, a chat participant, more than 20 LM tools, and an MCP bridge. The code is consistent and easy to follow.

The review found that the main problems were where the code meets the API. Several requests and responses didn't match the current v2 schema. This caused a broken Connections CRUD, collections silently cut off at 50 rows, a trigger that failed when called by the AI, and JWT tokens that expired with no refresh. **Commit `f1fcff7` fixes all of these API mismatches** (see section 6).

What is still open is mostly security and maintenance:
- credentials are stored in plain text
- webviews have no CSP, and `DagView` renders some values unescaped
- the MCP bridge has no authentication or confirmation step
- there are no real tests

### Top 10 issues

| # | Severity | Issue | Status | Where |
|---|----------|-------|--------|-------|
| 1 | 🔴 Critical | Connections CRUD used `conn_id`, but the API uses `connection_id`. The list showed blank IDs, and create, edit and delete all failed. | ✅ | `src/admin/ConnectionsView.ts`, `src/common/Api.ts` |
| 2 | 🔴 High | Passwords are stored in plain text in `globalState`, both the current server and the whole `serverList`. | ⬜ | `src/common/Session.ts:24-28` |
| 3 | 🔴 High | The JWT was cached forever and never refreshed. After it expired (24h by default), every call failed until VS Code restarted. | ✅ | `src/common/Api.ts` (`send`) |
| 4 | 🔴 High | Collections weren't paginated (default `limit=50`), so variables, connections, import errors, task instances and run history were cut off. | ✅ | `src/common/Api.ts` (`getAllPages`) |
| 5 | 🟠 High | The `trigger_dag_run` LM tool sent an ISO datetime and `Api.triggerDag` appended `T00:00:00Z`, which produced an invalid date. | ✅ | `src/common/Api.ts` (`normalizeLogicalDate`), `package.json` |
| 6 | 🟠 High | The v2 trigger always sends a `logical_date`, so two triggers for the same explicit date conflict (409). | ➖ | `src/common/Api.ts` (`triggerDag`) |
| 7 | 🟠 High | Webviews set `enableScripts: true` but have no Content-Security-Policy, and `DagView` interpolates API data such as run `conf` without escaping. | ⬜ | `src/dag/DagView.ts:94,607` and others |
| 8 | 🟠 Medium | The MCP bridge is an unauthenticated TCP server on localhost. It calls `invoke()` directly, which skips `prepareInvocation` confirmations for trigger, pause and cancel. It is disabled by default. | ⬜ | `src/mcp/McpBridgeServer.ts:26`, `src/mcp/McpDispatcher.ts:157` |
| 9 | 🟠 Medium | Version detection used `apiUrl.includes('v1')`, so a host such as `airflow-v1.corp/api/v2` was treated as v1. | ✅ | `src/common/Api.ts` (`version`) |
| 10 | 🟠 Medium | Task logs were shown as raw JSON. `map_index` was ignored, so mapped-task logs failed. | ✅ | `src/common/Api.ts`, `src/report/DagLogView.ts` |

**Why #6 is won't fix:** when no date is given, the trigger still sends "now". Sending `logical_date: null` would break `{{ ds }}`-style templates in users' DAGs. A 409 now only happens when the user deliberately triggers the same explicit date twice.

---

## 2. Code review

### 2.1 API layer (`src/common/Api.ts`)

| # | Finding | Status |
|---|---------|--------|
| 1 | **Connection field name.** API v1 and v2 both use `connection_id`; the code used `conn_id`, so IDs were blank and create, edit and delete failed. | ✅ `connection_id` everywhere; blank IDs are rejected before the call |
| 2 | **No JWT refresh.** A 401 never cleared the cached token. | ✅ On a v2 401, `send()` drops the token and retries once. Refreshing ahead of time by decoding `exp` is still possible but not needed |
| 3 | **Token URL derivation.** `replace("/api/v2", "")` broke with trailing slashes or path prefixes. | ✅ Built with `new URL()`, keeping any prefix (e.g. `/airflow/auth/token`) |
| 4 | **Version sniffing.** `includes('v1')` matched hostnames. An unknown version sent no auth and gave no warning. | ✅ Reads the URL path only. An unknown version is now logged to the Output channel (still sends no credentials) |
| 5 | **Path segments not URL-encoded.** Run IDs such as `manual__2026-01-01T00:00:00+00:00` contain `+` and `:`. | ✅ Every path segment goes through `encodeURIComponent` |
| 6 | **Trigger body.** Dates were concatenated, and invalid config JSON gave a generic error. `dag_run_id`, `note`, `run_after`, `partition_key` and `bundle_version` aren't exposed. | 🟡 Date and JSON errors fixed. The extra trigger fields are still not exposed |
| 7 | **Pagination.** Only `getDagList` paginated. | ✅ `getAllPages()` follows `total_entries` and works even when the server caps the page size. Cursor-based paging (`next_cursor`, new in 3.4) isn't used |
| 8 | **Ordering.** `-start_date` could miss queued runs. | ✅ `-run_after` on v2, `-execution_date` on v1. `getLastDagRun` uses `limit=1` |
| 9 | **Logs.** The HTTP status was ignored; logs were raw JSON; `map_index` wasn't passed; tasks that never ran still triggered a log call; logs were fetched one at a time. | ✅ Status checked, readable text, `map_index` passed, `full_content=true` instead of a `continuation_token` loop, try-0 tasks noted, five fetches at a time |
| 10 | **Health on v1.** Used `/monitor/health`, which exists only in v2. | ✅ `/health` on v1 |
| 11 | **Error handling.** `response.json()` threw on HTML or empty bodies. | ✅ `readBody()` tolerates both |
| 12 | **Duplicated code.** About 20 methods repeat the same try / fetch / status / showError block. | 🟡 Shared `send()`, `readBody()` and `getAllPages()` now exist, but most mutating methods still repeat the try/status block |
| 13 | **`node-fetch` imported dynamically on every call.** Node ≥ 18 has global `fetch`, and `base-64` can be replaced by `Buffer`. | ⬜ |
| 14 | **No timeouts or cancellation.** A hung server blocks tree refreshes. | ⬜ Add `AbortSignal.timeout(...)` in `send()` |
| 15 | **Heavier history loads (new).** `getDagRunHistory` now returns up to 1000 runs instead of 50. `DagRunView` and `DailyDagRunView` show more data but make more calls. The failed-runs tool asks for only 100. | ⬜ Consider a lower cap or a "load more" button in the UI |

### 2.2 Session and credentials (`src/common/Session.ts`) ⬜

- `apiPassword` is written to `globalState`, which is plain JSON in VS Code's state DB, and `serverList` holds every server's password too. Move passwords to `context.secrets` (SecretStorage), keyed by `apiUrl|user`, and migrate existing values on first load.
- Only username/password is supported. Airflow 3 deployments often sit behind SSO (Astro, MWAA, Cloud Composer) and need a pre-issued bearer token or API key. Add an "auth type" option: Basic, JWT via `/auth/token`, or static bearer token.
- `TestServer` returns a bare `boolean` and drops the status and message, so the user can't tell a 401 from a DNS failure.

### 2.3 DAG tree / DAG view

- ✅ `DagTreeItem.IsActive` now uses `isDagActive()`, which reads `is_active` on v1 and `!is_stale` on v2.
- 🟡 `Types.ts`: `is_active` and `execution_date` are now optional, and `is_stale` and `run_after` were added. `schedule_interval` is still modeled, and most code still uses `any`.
- ⬜ `refreshRunningDagState` calls `treeDataProvider.refresh()` inside the loop, once per DAG, every 10s. Move it after the loop. A single `GET /dags?last_dag_run_state=running` call could replace one request per running DAG.
- ⬜ `DagView` renders `this.dagRunJson.conf` (line 607) and other API strings into HTML without escaping. With scripts enabled and no CSP, a crafted `conf` or `note` could run script that sends trigger, pause or cancel commands back to the extension.
- ⬜ Tree labels use `dag_id`. Airflow 3's `dag_display_name` should be the label, with `dag_id` in the tooltip.

### 2.4 Webviews (all `*View.ts`)

- ⬜ None of the 11 webviews set a `Content-Security-Policy` meta tag. Add `default-src 'none'; script-src ${webview.cspSource} 'nonce-…'; style-src ${webview.cspSource} 'unsafe-inline';` and give inline `<script>` blocks a nonce.
- ⬜ Webviews don't restrict `localResourceRoots`.
- 🟡 `DagLogView` now escapes every log field, including `error_detail`. Escaping is still copied into each view as `_escapeHtml`. Move it to `ui.escapeHtml` and use it in `DagView`, `DagRunView` and the workbench views.

### 2.5 AI / LM tools (`src/language_tools`)

- ✅ The `trigger_dag_run` description now names `dagId`, `configJson` and `date`, which match the schema.
- ✅ `GetDagRunDetailTool`, `GetDagRunsTool`, `GetDagHistoryTool` and the adapter's run mappings use `runDateOf()` (`logical_date ?? execution_date ?? run_after`). This replaces the fallback that silently showed the current time for runs with no date.
- ⬜ `get_failed_runs` still loops over the **first 20 DAGs only** (`AirflowClientAdapter.ts`), so failures in DAG 21 and up are missed. Its description also lists `upstream_failed` and `skipped`, which are task states, not DAG run states. Replace the loop with one cross-DAG call: `GET /dags/~/dagRuns?state=failed&run_after_gte=…`.
- ⬜ The tool output still uses an "Execution Date" label, which is the Airflow 2 name.
- ⬜ `TriggerDagRunTool` treats `configJson` as a file path when it doesn't start with `{`. The confirmation message should show the resolved path and content.

### 2.6 MCP bridge (`src/mcp`) ⬜

- It's a raw `net` server bound to `127.0.0.1` with **no auth token**, so any local process, or another user on a shared host, can call `trigger_dag_run`, `pause_dag` and `cancel_dag_run`.
- `McpDispatcher` calls `tool.instance.invoke()` directly, which skips the `prepareInvocation` confirmation, so mutating commands run with no user prompt.
- Mitigation: the bridge is disabled by default (`enabled: false`).
- Recommendations:
  - Generate a per-session secret and pass it to the stdio server through env.
  - Require the secret on every request.
  - Add a confirmation step, or a read-only mode, for mutating tools.
- `error.data: error?.stack` leaks stack traces to MCP clients.

### 2.7 Reports ⬜

- `DailyDagRunView` loops over **every DAG one after another**, so 500 DAGs mean 500 or more requests. Use one `GET /dags/~/dagRuns?start_date_gte=…&start_date_lte=…` call.
- "Runs on date" filters by `start_date`. In Airflow 3, `run_after` or `logical_date` is the more meaningful date. Consider offering both.

### 2.8 Workbench (new on this branch) ⬜

- `WorkbenchTreeView.triggerDag` skips the paused and already-running checks that `DagTreeView.triggerDag` does, and doesn't start status polling.
- Workbench nodes aren't scoped to a server. After switching servers, DAG nodes can point to DAG IDs that don't exist there. Store `apiUrl` on DAG nodes.
- The state key is `Workbench.TreeState.v1` with `version: 1`, which is good. Add a migration path before changing the schema.

### 2.9 Build, packaging and tests

- ⬜ `package.json` `main` is `./out/extension.js` (built by `tsc`), but a webpack config also emits to `dist/`. Pick one. Bundling into `dist/` and excluding `node_modules` would shrink the VSIX a lot.
- ⬜ `vsix/` holds **29 VSIX files (138 MB) committed to git**. Move them to GitHub Releases and add `vsix/` to `.gitignore`.
- ⬜ Tests are only the scaffold sample. `f1fcff7` was checked with a throwaway mock-server script that isn't in the repo. Turning it into a real `Api` test suite with a mocked `fetch` is the cheapest way to keep these fixes from regressing.
- ⬜ Fix the 13 `curly` lint warnings with `eslint --fix`.
- ✅ `api_gap_analysis.md` has been rewritten for Airflow 3.4.0 and the current code.
- ⬜ `docs/airflow-ret-api/` has a typo ("ret") and holds an **older** v2 spec (110 operations vs 134 in 3.4.0). Replace it with the 3.4.0 spec.

---

## 3. Features review

### 3.1 Inventory

| Area | Features | Notes |
|------|----------|-------|
| **Servers** | Add, remove, switch and clear servers; test connection | Username/password only, stored in plain text |
| **DAG tree** | List, filter (name, owner, tags), active-only, favorites, trigger, trigger with config, pause/unpause, cancel, clear, last-run log, source, info, run-state polling | "Active" really means "unpaused" |
| **Workbench** *(new)* | Folders, notes, colors, tooltips, hide, favorites, workspace-scoped nodes, quick actions | Not scoped to a server |
| **DAG view** | Info, run detail, tasks, task instances, XComs, history by date, trigger with config and date, run notes, source, AI | No grid/graph view, no task-level actions |
| **Reports** | DAG run history, daily DAG runs, log view | Daily view makes one call per DAG. Log view now handles mapped tasks |
| **Admin** | Connections (CRUD + test), Variables (CRUD), Providers, Configs, Plugins, Server Health | ✅ Connections work and lists are complete since `f1fcff7` |
| **AI** | `@airflow` chat participant, 23 LM tools plus a generic `AirflowTool`, "Ask AI" on a DAG, installable Airflow skills | Run dates fixed. The failed-runs tool still checks only 20 DAGs |
| **MCP** | Bridge server, stdio server, session manager UI, per-tool disable | No auth or confirmation |

### 3.2 Strengths

- One extension covers operations, admin and AI, so users rarely need to switch to the browser.
- Airflow 2 and 3 are both supported through a single code path, and the v1/v2 field differences now go through `AirflowCompat.ts`.
- The LM tools are well structured (`BaseTool`, `ToolRegistry`), and mutating tools ask for confirmation in chat.
- The workbench is a useful way to organize DAGs across a large deployment.

### 3.3 Feature gaps

These are all supported by the 3.4.0 API. The ranked list, with endpoints, is in [api_gap_analysis.md](api_gap_analysis.md#3-top-features-to-build-next). In short:

1. Task-level actions: clear or mark individual tasks, and "clear failed only".
2. Human-in-the-loop (HITL) approvals.
3. Import errors and DAG warnings in the Problems panel.
4. Reparse a DAG file after editing.
5. Mapped tasks and task try history.
6. Cross-DAG run queries for reports and the failed-runs tool.
7. Backfills, assets, pools, DAG versions, event logs.

---

## 4. API usage vs. Airflow 3.4.0 REST API

### 4.1 Endpoints the extension uses

| Extension method | Call | Status after `f1fcff7` | Remaining notes |
|------------------|------|------------------------|-----------------|
| `getJwtToken` | `POST /auth/token` | ✅ Refreshes on 401, URL keeps the prefix | — |
| `checkConnection` | `GET /dags?limit=1` | ✅ | Could also call `GET /version` to show the server version |
| `getDagList` | `GET /dags?limit&offset` | ✅ | Could use server-side filters (`paused`, `tags`, `dag_id_pattern`, `is_favorite`, `last_dag_run_state`) |
| `getDagInfo` | `GET /dags/{id}` | ✅ Encoded | `GET /dags/{id}/details` has richer data |
| `pauseDag` | `PATCH /dags/{id}` `{is_paused}` | ✅ Encoded | Add `?update_mask=is_paused` |
| `getDagTasks` | `GET /dags/{id}/tasks` | ✅ Encoded | — |
| `getSourceCode` | `GET /dagSources/{dag_id}` | ✅ Encoded | `version_number` isn't used |
| `triggerDag` | `POST /dags/{id}/dagRuns` | ✅ Dates normalized, clear JSON errors | `run_after`, `dag_run_id`, `note` aren't exposed. `logical_date` stays "now" by design |
| `getDagRun` | `GET /dags/{id}/dagRuns/{run}` | ✅ Encoded | — |
| `getLastDagRun` | `GET /dags/{id}/dagRuns?limit=1&order_by=-run_after` | ✅ One call instead of two | — |
| `getDagRunHistory` | `GET /dags/{id}/dagRuns?order_by=-run_after[&start_date_gte/lte]` | ✅ Paginated (up to 1000 by default) | `~` for all DAGs isn't used yet |
| `cancelDagRun` | `PATCH …/dagRuns/{run}` `{state:"failed"}` | ✅ Encoded | Add `update_mask=state` |
| `updateDagRunNote` | `PATCH …/dagRuns/{run}` `{note}` | ✅ Encoded | Add `update_mask=note` |
| `clearDagRun` | `POST …/dagRuns/{run}/clear` | ✅ Encoded | Only `dry_run` is sent. `only_failed`, `only_new` and `run_on_latest_version` would be quick wins |
| `getTaskInstances` | `GET …/taskInstances` | ✅ Paginated | — |
| `getTaskInstanceLog` | `GET …/logs/{try}?full_content=true[&map_index]` | ✅ Status checked, normalized, v1 as `text/plain` | — |
| `getTaskXComs` | `GET …/xcomEntries` | 🟡 Encoded | List entries carry no value. Use `GET …/xcomEntries/{key}?deserialize=true`. `map_index` isn't passed |
| `getImportErrors` | `GET /importErrors` | ✅ Paginated | Not shown in the UI |
| `getConnections` | `GET /connections` | ✅ Paginated, reads `connection_id` | — |
| `createConnection` | `POST /connections` | ✅ Sends `connection_id` | — |
| `updateConnection` | `PATCH /connections/{id}` | ✅ Sends `connection_id`, ID encoded | Renaming a connection fails (the body ID must match the URL). Add `update_mask` so blank fields can be cleared |
| `deleteConnection` | `DELETE /connections/{id}` | ✅ | — |
| `testConnection` | `POST /connections/test` | 🟡 Sends `connection_id` | Disabled by default in Airflow 3 (`[core] test_connection`), which returns 403. Show a clear message. 3.4 adds the async `enqueue-test` |
| `getVariables` | `GET /variables` | ✅ Paginated | — |
| `create/update/deleteVariable` | `POST`/`PATCH`/`DELETE /variables[/{key}]` | ✅ | Add `update_mask` on PATCH |
| `getProviders` | `GET /providers` | ✅ Paginated on v2, single call on v1 | — |
| `getConfig` | `GET /config` | ✅ | Returns 403 unless `[api] expose_config` is set. Explain that in the UI |
| `getPlugins` | `GET /plugins` | ✅ Paginated | `/plugins/importErrors` isn't used |
| `getHealth` | `GET /monitor/health` (v2) / `GET /health` (v1) | ✅ | — |

### 4.2 Field changes between v1 and v2

| v1 field | v2 field | Status |
|----------|----------|--------|
| `execution_date` | `logical_date` (nullable), `run_after` | ✅ Read through `runDateOf()`. Tool output still says "Execution Date" |
| `is_active` | `is_stale` (inverted) | ✅ Read through `isDagActive()` |
| `schedule_interval` | `timetable_summary`, `timetable_description` | 🟡 `DagView` uses the v2 fields. `Types.ts` still models `schedule_interval` |
| `conn_id` *(never existed)* | `connection_id` | ✅ |
| — | `dag_display_name`, `task_display_name` | ⬜ Not shown anywhere |
| — | `bundle_name`, `bundle_version`, `dag_versions`, `triggered_by`, `triggering_user_name` | ⬜ Not shown, but useful in the run detail view |
| Health: `scheduler`, `metadatabase` | adds `triggerer`, `dag_processor` | ✅ |

### 4.3 Coverage

The extension uses 27 of the 134 operations in 3.4.0, about 20%. Coverage did not change in `f1fcff7`, which fixed existing calls rather than adding new ones. The per-tag breakdown and the list of operations new in 3.4.0 are in [api_gap_analysis.md](api_gap_analysis.md#2-coverage-by-tag).

### 4.4 API v1 / Airflow 2.x

The extension still supports `/api/v1` with Basic auth. Airflow 2.x is past end of life, and Airflow 3 removed `/api/v1`. Two options:

- Keep v1 working but freeze it. New features target v2 only and are hidden on v1.
- Plan a major release that drops v1 and the branching in `getSourceCode`, `triggerDag`, `getTaskInstanceLog`, `getHealth` and `getHeaders`.

---

## 5. Recommended plan

**Patch release (bugs).** ✅ Done in `f1fcff7`. See section 6.

**Minor release (security and maintenance)**
1. Move passwords to SecretStorage, with a migration.
2. Add a CSP and nonce to all webviews, and escape all values in `DagView`.
3. Add a token to the MCP bridge and a confirmation step for mutating tools.
4. Turn the mock-server checks into an `Api` unit test suite. Add request timeouts, global `fetch`, and the remaining shared error handling.
5. Remove `vsix/` from git and pick one build pipeline.
6. Fix the failed-runs tool to query all DAGs in one cross-DAG call.

**Feature release.** Follow the order in [api_gap_analysis.md](api_gap_analysis.md#3-top-features-to-build-next): task actions, HITL, Problems panel and reparse, then cross-DAG reports, backfills, assets, pools and DAG versions.

---

## 6. Fix status: commit `f1fcff7`

| # | Fix | Files |
|---|-----|-------|
| 1 | Connections use `connection_id` for list, create, edit and test. A blank ID is rejected before the call is sent. | `src/admin/ConnectionsView.ts`, `src/common/Api.ts` |
| 2 | All requests go through `send()`. On a v2 401 it drops the cached JWT and retries once. The token URL is built with `new URL()` and keeps any base-path prefix. Trailing slashes in the API URL are tolerated. | `src/common/Api.ts` |
| 3 | `getAllPages()` pages with `limit`/`offset` and stops on `total_entries`, so it still works when the server caps the page size. It's used for variables, connections, import errors, task instances, plugins, providers (v2) and run history (up to 1000 recent runs, or every run on a selected date). `getLastDagRun` asks for `limit=1`. | `src/common/Api.ts` |
| 4 | Trigger accepts `YYYY-MM-DD` or any ISO datetime, and gives a clear error for bad dates or config JSON. The LM tool description matches its schema. | `src/common/Api.ts`, `package.json` |
| 5 | The version is read from the URL path only. All path segments are encoded. Runs are ordered by `-run_after` (v2) or `-execution_date` (v1). | `src/common/Api.ts` |
| 6 | Logs are requested with `full_content=true` and `map_index`; v1 logs as `text/plain`. Both are normalized to `{content: LogMessage[], detail?}` and shown as readable text. Tasks that never ran, and failed log fetches, get a note instead of aborting the whole run. `DagLogView` keys logs by task and map index, shows error details, and escapes log fields. | `src/common/Api.ts`, `src/report/DagLogView.ts` |
| 7 | New `AirflowCompat.ts` adds `isDagActive` and `runDateOf`, used by the DAG tree and the LM tools. | `src/common/AirflowCompat.ts`, `src/dag/DagTreeItem.ts`, `src/language_tools/*` |

Also fixed in the same commit: the health check uses `/health` on v1, and non-JSON error bodies (such as a proxy 502 page) no longer throw.

**Where the fixes differ from the original recommendations:**
- **The default `logical_date` stays "now" rather than `null`.** A null logical date breaks `{{ ds }}`-style templates in users' DAGs.
- **Logs use `full_content=true` instead of a `continuation_token` loop.** This returns the whole log in one call, without the risk of repeated chunks.

**Verification:**
- `tsc` is clean, and `eslint` reports the same 13 `curly` warnings as before.
- A throwaway mock Airflow server (not committed) checked: v2 auth with token rotation, pagination past a 100-item server cap, encoded run IDs, mapped-task logs, tasks that never ran, trigger date and config validation, `connection_id` on create, an HTML 502 body, and v1 health and plain-text logs.
- None of this was run against a real Airflow server or inside VS Code.
