# Airflow VS Code Extension — Review

- **Date:** 2026-12-09
- **Branch / version:** `workbench` @ `ccf819e`, package version 1.11.0
- **Scope:** code review, features review, and a comparison of API usage against the current Airflow REST API
- **Reference spec:** Airflow **3.4.0** ("stable" docs). The spec is `airflow-core/src/airflow/api_fastapi/core_api/openapi/v2-rest-api-generated.yaml` at tag `3.4.0`, API version `2`, with 134 public operations under `/api/v2`.
- **Build health:** `tsc --noEmit` passes, and `eslint src` reports 0 errors and 13 warnings (all `curly`, all auto-fixable).

---

## 1. Executive summary

The extension covers a lot of ground: DAG tree, workbench, DAG view, reports, an admin area, a chat participant, more than 20 LM tools, and an MCP bridge. The code is consistent and easy to follow. The main problems are where the code meets the API. Several requests and responses don't match the current v2 schema. This causes a broken Connections CRUD, collections silently cut off at 50 rows, a trigger that fails when called by the AI, and JWT tokens that expire with no refresh. There are also some security gaps: credentials are stored in plain text, webviews have no CSP and some values are rendered unescaped, and the MCP bridge has no authentication or confirmation step.

### Top 10 issues

| # | Severity | Issue | Where |
|---|----------|-------|-------|
| 1 | 🔴 Critical | Connections CRUD uses `conn_id`, but the API uses `connection_id`. The list shows blank IDs, and create, edit and delete all fail. | `src/admin/ConnectionsView.ts:69,282,343`, `src/common/Api.ts:510-535` |
| 2 | 🔴 High | Passwords are stored in plain text in `globalState`, both the current server and the whole `serverList`. | `src/common/Session.ts:24-28` |
| 3 | 🔴 High | The JWT is cached forever and never refreshed. After the token expires (24h by default), every call fails until VS Code restarts. | `src/common/Api.ts:23-45` |
| 4 | 🔴 High | Collections are not paginated (default `limit=50`). Variables, connections, import errors, task instances and DAG run history are silently cut off. | `src/common/Api.ts:174,266,425,506,610` |
| 5 | 🟠 High | The `trigger_dag_run` LM tool asks for an ISO datetime, but `Api.triggerDag` appends `T00:00:00Z`, which produces an invalid date such as `2023-12-01T10:00:00ZT00:00:00Z`. | `src/common/Api.ts:115-119`, `package.json` tool schema |
| 6 | 🟠 High | The v2 trigger always sends a fixed `logical_date`. A second trigger on the same date gets a 409 conflict. Airflow 3 allows `logical_date: null`. | `src/common/Api.ts:117-119` |
| 7 | 🟠 High | Webviews set `enableScripts: true` but have no Content-Security-Policy, and `DagView` interpolates API data such as run `conf` without escaping. | `src/dag/DagView.ts:94,607` and others |
| 8 | 🟠 Medium | The MCP bridge is an unauthenticated TCP server on localhost. It calls `invoke()` directly, which skips `prepareInvocation` confirmations for trigger, pause and cancel. It is disabled by default. | `src/mcp/McpBridgeServer.ts:26`, `src/mcp/McpDispatcher.ts:157` |
| 9 | 🟠 Medium | Version detection uses `apiUrl.includes('v1')`, so a host such as `airflow-v1.corp/api/v2` is treated as v1 and uses Basic auth. | `src/common/Api.ts:17-21` |
| 10 | 🟠 Medium | Task logs are shown as raw `JSON.stringify` of the structured log response. `continuation_token` and `map_index` are ignored, so mapped tasks and long logs break. | `src/common/Api.ts:286-353` |

---

## 2. Code review

### 2.1 API layer (`src/common/Api.ts`)

**Correctness**

1. **Connection field name (critical).** Both API v1 and v2 use `connection_id` in requests and responses. The code uses `conn_id` everywhere.
   - `ConnectionsView` reads `conn.conn_id`, so the ID column is empty. The `data-connid` attribute is then `""`, and Edit and Delete call `PATCH/DELETE /connections/` with no ID.
   - `createConnection` and `updateConnection` send `conn_id`, which returns 422 (`connection_id` is required in `ConnectionBody`).
   - `Types.ts` `AirflowConnection` already declares `connection_id`, so the type is right and the code just doesn't use it.
2. **No JWT refresh.** `jwtToken` is set once, and a 401 never clears it. Fix: on 401, drop the token and retry once. Better: decode `exp` and refresh before it passes.
3. **Token URL derivation.** `apiUrl.replace("/api/v2", "")` breaks when there is a trailing slash, a prefixed path or a reverse-proxy rewrite. Parse with `new URL()` and strip the last `/api/vN` segment.
4. **Version sniffing.** `includes('v1')` is checked before `v2`, so `https://airflow-v1.example.com/api/v2` is treated as v1. If neither matches, `unknown` sends **no auth at all** and gives no warning. Use a regex on the path (`/\/api\/(v1|v2)\/?$/`), or detect by probing `GET /api/v2/version`.
5. **Path segments are not URL-encoded.** `dagId`, `dagRunId` and `taskId` go into URLs unencoded. Manual run IDs contain `+` and `:` (for example `manual__2026-01-01T00:00:00+00:00`), and custom run IDs can contain any character. Wrap every path parameter in `encodeURIComponent`, as is already done for connections and variables.
6. **Trigger body (v2).**
   - The date is always forced to `date + "T00:00:00Z"`, or to `now()`. Airflow 3 accepts `logical_date: null` (the field is required but nullable), which avoids `(dag_id, logical_date)` unique conflicts. To schedule for later, use `run_after`.
   - The LM tool passes full ISO strings, which then get `T00:00:00Z` appended (see the top 10).
   - `JSON.parse(config)` errors surface as a generic "Trigger Error" with no hint that the config is invalid.
   - The API now also supports `dag_run_id`, `note`, `run_after`, `partition_key` and `bundle_version`. None are exposed.
7. **Pagination.** Only `getDagList` paginates. Every other list uses the server default of 50 (the max is `maximum_page_limit`, default 100):
   - `getVariables` and `getConnections` list only the first 50 in the admin UIs, so the rest can't be seen or edited.
   - `getTaskInstances` lists only the first 50 tasks, which affects run logs, run detail, AI analysis and the "latest try" lookup.
   - `getDagRunHistory` and `getImportErrors` return only the first 50.
   - Add a generic `getAll(endpoint, key)` that pages with `offset`, or that follows `next_cursor` for dagRuns and taskInstances, which support cursors in 3.4.
8. **Ordering.** `order_by=-start_date` sorts queued runs (`start_date = null`) unpredictably, so "last run" can miss a run that was just queued. Use `-run_after`, which is always set in Airflow 3, or `-logical_date` on v1.
9. **Logs.**
   - `getTaskInstanceLog` ignores the HTTP status, so a 404 or 403 error body is shown as if it were the log.
   - The v2 response is `{content: StructuredLogMessage[] | string[], continuation_token}`. The extension pretty-prints the whole JSON instead of joining `content[].event` with timestamp and level.
   - `continuation_token` is never followed, so long logs are truncated.
   - `map_index` is never passed, so logs of mapped tasks fail. All mapped TIs share a `task_id`, and the default `map_index=-1` doesn't match them.
   - Tasks with `try_number = 0` (skipped, upstream_failed, never ran) still trigger a log call.
   - `getDagRunLogText` fetches logs one after another. A bounded `Promise.all` would speed it up.
10. **Health on v1.** `/monitor/health` exists only in v2. On v1 it is `/health`, so the Server Health view fails on Airflow 2.
11. **Error handling.** `response.json()` is called before the status is checked. A proxy 502 or 504 HTML page, or an empty 204, throws, and the user sees "Cannot connect to Airflow" instead of the real status. Check `content-type` and status first.
12. **Lots of duplicated code.** Around 20 methods repeat the same try / fetch / json / status / showError block. A single `request<T>(method, path, {body, query, okStatuses, errorTitle})` would cut about 500 lines down to about 150, and fixes for items 2, 5 and 11 would then go in one place.
13. **`node-fetch` is imported dynamically on every call.** Node ≥ 18 (the VS Code 1.104 runtime) has global `fetch`, so the dependency, the ESM workaround and `base-64` (use `Buffer.from(...).toString('base64')`) can all go.
14. **No timeouts or cancellation.** A hung server blocks tree refreshes forever. Add an `AbortSignal.timeout(...)`.

### 2.2 Session and credentials (`src/common/Session.ts`)

- `apiPassword` is written to `globalState`, which is plain JSON in VS Code's state DB, and `serverList` holds every server's password too. Move passwords to `context.secrets` (SecretStorage), keyed by `apiUrl|user`, and migrate existing values on first load.
- Only username/password is supported. Airflow 3 deployments often sit behind SSO (Astro, MWAA, Cloud Composer) and need a pre-issued bearer token or API key. Add an "auth type" option: Basic, JWT via `/auth/token`, or static bearer token.
- `TestServer` returns a bare `boolean` and drops the status and message, so the user can't tell a 401 from DNS failure.

### 2.3 DAG tree / DAG view

- `DagTreeItem.IsActive = apiResponse.is_active`. `is_active` is gone in v2 (it is now `is_stale`), so every DAG gets `!IsActive#` in its contextValue. Map `IsActive = !is_stale` for v2.
- `Types.ts` `AirflowDag` / `AirflowDagRun` / `AirflowTaskInstance` still model v1 (`schedule_interval`, `execution_date`). Update them to v2 (`timetable_summary`, `logical_date`, `run_after`, `dag_display_name`, `bundle_name`, …) and use them instead of `any`.
- `refreshRunningDagState` calls `treeDataProvider.refresh()` **inside** the loop, once per DAG, every 10s. Move it after the loop. The polling also runs one request per running DAG. A single `GET /dags?last_dag_run_state=running` or `POST /dags/~/dagRuns/list` call would cover all of them.
- `DagView` renders `this.dagRunJson.conf` (line 607) and other API strings into HTML without escaping. Admin and report views have `_escapeHtml`, but `DagView` doesn't use it. Since scripts are enabled and there's no CSP, a crafted `conf` or `note` could run script in the webview, and that script can `postMessage` trigger, pause or cancel commands.
- Tree item labels use `dag_id`. Airflow 3 has `dag_display_name`, which should be the label, with `dag_id` in the tooltip or description.

### 2.4 Webviews (all `*View.ts`)

- None of the 11 webviews set a `Content-Security-Policy` meta tag. Add `default-src 'none'; script-src ${webview.cspSource} 'nonce-…'; style-src ${webview.cspSource} 'unsafe-inline';` and give the inline `<script>` blocks a nonce.
- Webviews also don't restrict `localResourceRoots`.
- Escaping is copied into each admin view (`_escapeHtml`). Move it to `ui.escapeHtml` and use it in `DagView`, `DagRunView`, `DagLogView` and the workbench views.

### 2.5 AI / LM tools (`src/language_tools`)

- The `trigger_dag_run` `modelDescription` says the inputs are `dag_id`/`config_json`, but the schema uses `dagId`/`configJson`. This confuses the model.
- The `get_failed_runs` description says it finds runs with state `upstream_failed` or `skipped`, but those are task states, not DAG run states. It also says it uses "the Airflow batch API", but it actually loops over the **first 20 DAGs only** (`AirflowClientAdapter.ts:128`). Failures in DAG 21 and up are silently missed. Use a single cross-DAG call: `GET /dags/~/dagRuns?state=failed&run_after_gte=…` (v2) or `POST /dags/~/dagRuns/list` (v1).
- `GetDagRunDetailTool.ts:121-122` fills `execution_date`/`logical_date` from `taskInstances[0].execution_date`, which is `undefined` on v2. Use the DAG run's `logical_date`.
- Several tools print `run.execution_date` (`GetFailedRunsTool.ts:101`, `AnalyseDagLatestRunTool.ts:164`, `GetDagRunDetailTool.ts:212`), which shows `undefined` on Airflow 3.
- `TriggerDagRunTool` treats `configJson` as a file path if it doesn't start with `{` and reads it with `fs.readFileSync`. That's fine because the tool is confirmed, but the confirmation message should show the resolved file path and content.

### 2.6 MCP bridge (`src/mcp`)

- It's a raw `net` server bound to `127.0.0.1` with **no auth token**, so any local process, or another user on a shared host, can call `trigger_dag_run`, `pause_dag` and `cancel_dag_run`.
- `McpDispatcher` calls `tool.instance.invoke()` directly, which skips the `prepareInvocation` confirmation. Mutating commands therefore run with no user prompt.
- Mitigation: the bridge is disabled by default (`enabled: false`).
- Recommendations:
  - Generate a per-session secret and pass it to the stdio server through env (the extension already sets `AIRFLOW_MCP_PORT/HOST`).
  - Require the secret on every request.
  - Show a confirmation, or a "read-only" mode toggle, for mutating tools.
- `error.data: error?.stack` leaks stack traces to MCP clients.

### 2.7 Reports

- `DailyDagRunView` loops over **every DAG one after another** (`DailyDagRunView.ts:48`), so 500 DAGs mean 500 requests. Use one `GET /dags/~/dagRuns?start_date_gte=…&start_date_lte=…` call with pagination.
- "Runs on date" filters by `start_date`. In Airflow 3, `run_after` or `logical_date` is the more meaningful "for date". Consider offering both.

### 2.8 Workbench (new on this branch)

- `WorkbenchTreeView.triggerDag` skips the paused and already-running checks that `DagTreeView.triggerDag` does, and it doesn't start status polling.
- Workbench nodes aren't scoped to a server. After switching servers, DAG nodes can point to DAG IDs that don't exist on the new server. Store `apiUrl` on `AirflowDag` nodes, or tag nodes by server.
- The state key is `Workbench.TreeState.v1` with `version: 1`, which is good. Add a migration path before changing the schema.

### 2.9 Build, packaging and tests

- `package.json` `main` is `./out/extension.js` (built by `tsc`), but there is also a webpack config that emits to `dist/`, and `vscode:prepublish` runs `npm run package`. Pick one. Bundling with webpack/esbuild into `dist/` and excluding `node_modules` would shrink the VSIX a lot.
- `vsix/` holds **29 VSIX files (138 MB) committed to git**. Move them to GitHub Releases and add `vsix/` to `.gitignore`. They are already in `.vscodeignore`.
- Tests are only the scaffold sample (`indexOf` asserts). There are none for `Api`. A small suite with a mocked `fetch` against the OpenAPI examples would have caught issues #1, #5 and #9.
- Fix the 13 `curly` lint warnings with `eslint --fix`.
- Root-level docs: `api_gap_analysis.md`, `SYSTEM_DIAGRAM.md`, `README_*.md`. `api_gap_analysis.md` is stale. For example, it says only connection list is implemented, but CRUD exists now. Consider moving these under `docs/`.
- `docs/airflow-ret-api/` has a typo ("ret") and holds an **older** v2 spec (110 operations vs 134 in 3.4.0). Replace it with the 3.4.0 spec.

---

## 3. Features review

### 3.1 Inventory

| Area | Features | Notes |
|------|----------|-------|
| **Servers** | Add, remove, switch and clear servers; test connection | Username/password only, stored in plain text |
| **DAG tree** | List, filter (name, owner, tags), active-only, favorites, trigger, trigger with config, pause/unpause, cancel, clear, last-run log, source, info, run-state polling | "Active" really means "unpaused" |
| **Workbench** *(new)* | Folders, notes, colors, tooltips, hide, favorites, workspace-scoped nodes, quick actions | Not scoped to a server |
| **DAG view** | Info, run detail, tasks, task instances, XComs, history by date, trigger with config and date, run notes, source, AI | No grid/graph view, no task-level actions |
| **Reports** | DAG run history, daily DAG runs, log view | Daily view does N+1 calls |
| **Admin** | Connections (CRUD + test), Variables (CRUD), Providers, Configs, Plugins, Server Health | Connections broken (#1). List views capped at 50 |
| **AI** | `@airflow` chat participant, 23 LM tools plus a generic `AirflowTool`, "Ask AI" on a DAG, installable Airflow skills | Good coverage. A few tools still read v1 field names |
| **MCP** | Bridge server, stdio server, session manager UI, per-tool disable | No auth or confirmation |

### 3.2 Strengths

- One extension covers operations, admin and AI, so users rarely need to switch to the browser.
- Airflow 2 and 3 are both supported through a single code path.
- The LM tools are well structured (`BaseTool`, `ToolRegistry`) and mutating tools ask for confirmation in chat.
- The workbench is a useful way to organize DAGs across a large deployment.

### 3.3 Feature gaps (ranked by user value, all supported by the 3.4.0 API)

1. **Task-level actions.** Clear or retry a single task, or failed tasks only, with downstream (`POST /dags/{dag_id}/clearTaskInstances`). Mark a task success or failed (`PATCH …/taskInstances/{task_id}`, plus `/dry_run`). This is the most common thing users do in the Airflow UI.
2. **Human-in-the-loop (HITL).** Airflow 3.1+ HITL operators wait in the `awaiting_input` state. List pending approvals (`GET …/hitlDetails`) and approve or respond from VS Code (`PATCH …/{map_index}/hitlDetails`). This fits an IDE and chat assistant well, and the repo already ships an `airflow-hitl` skill.
3. **Import errors and DAG warnings in the Problems panel.** `GET /importErrors` and `GET /dagWarnings` map to `vscode.languages.createDiagnosticCollection` on the local file (via `relative_fileloc` / `bundle_name`). `getImportErrors` already exists but isn't shown anywhere.
4. **Reparse a DAG file** after editing (`PUT /parseDagFile/{file_token}`). Combined with "open local file for DAG", this closes the edit-and-test loop.
5. **Mapped task support.** List mapped instances (`…/listMapped`), and fetch per-index logs and tries.
6. **Task tries history** (`…/tries`, `…/tries/{n}`). Show logs for any attempt, not just the latest.
7. **Backfills** (Airflow 3 first-class API): create, dry-run, pause, unpause and cancel; list a backfill's runs.
8. **Assets.** List assets and events, materialize an asset, and see which DAGs an asset triggers.
9. **Pools** (CRUD) and **DAG stats** (`/dagStats`) for a quick health overview.
10. **DAG versions** (`/dagVersions`, experimental `/diff`). Show which code version a run used, and diff it against the current version.
11. **External log URL** (`…/externalLogUrl/{try}`) for deployments that log to remote systems.
12. **Wait for run** (`…/wait`, experimental) instead of 10-second polling for "trigger and watch".
13. **Server-side favorites** (`POST /dags/{id}/favorite|unfavorite`, `is_favorite` filter) so favorites sync with the Airflow UI.
14. **Delete DAG** and **delete DAG run**, with confirmation.

---

## 4. API usage vs. Airflow 3.4.0 REST API

### 4.1 Endpoints the extension uses

| Extension method | Call | 3.4.0 status | Findings |
|------------------|------|--------------|----------|
| `getJwtToken` | `POST /auth/token` | ✅ OAuth2 password bearer (`tokenUrl: /auth/token`) | No refresh on expiry. URL derivation is fragile |
| `checkConnection` | `GET /dags?limit=1` | ✅ | Consider `GET /version` too, to show the server version |
| `getDagList` | `GET /dags?limit&offset` | ✅ | Paginated, OK. Could use server-side filters (`paused`, `tags`, `dag_id_pattern`, `is_favorite`, `last_dag_run_state`) |
| `getDagInfo` | `GET /dags/{id}` | ✅ | `GET /dags/{id}/details` has richer data (params, doc_md, start_date) |
| `pauseDag` | `PATCH /dags/{id}` `{is_paused}` | ✅ | Best practice is to add `?update_mask=is_paused` |
| `getDagTasks` | `GET /dags/{id}/tasks` | ✅ | — |
| `getSourceCode` | `GET /dagSources/{dag_id}` | ✅ | `version_number` isn't used. Could show the code for the run's version |
| `triggerDag` | `POST /dags/{id}/dagRuns` | ⚠️ | `logical_date` is required but nullable, so send `null`. Date concatenation bug. `run_after`, `dag_run_id` and `note` aren't exposed |
| `getDagRun` | `GET /dags/{id}/dagRuns/{run}` | ✅ | Path isn't encoded |
| `getDagRunHistory` | `GET /dags/{id}/dagRuns?order_by=-start_date&start_date_gte/lte` | ⚠️ | No pagination (50). Prefer `-run_after`. `~` for all DAGs isn't used |
| `cancelDagRun` | `PATCH …/dagRuns/{run}` `{state:"failed"}` | ✅ | Mutable states are `queued`, `success`, `failed`. Add `update_mask=state` |
| `updateDagRunNote` | `PATCH …/dagRuns/{run}` `{note}` | ✅ | Add `update_mask=note`. Without it, the server applies every field in the body |
| `clearDagRun` | `POST …/dagRuns/{run}/clear` | ✅ | Body also supports `only_failed`, `only_new`, `run_on_latest_version` and `note`, but only `dry_run` is sent. "Clear failed only" is a quick win |
| `getTaskInstances` | `GET …/taskInstances` | ⚠️ | No pagination (50). Mapped instances appear once per map index |
| `getTaskInstanceLog` | `GET …/taskInstances/{task}/logs/{try}` | ⚠️ | `map_index`, `token`/`continuation_token` and `full_content` aren't used. Response status isn't checked. Structured `content[]` isn't rendered |
| `getTaskXComs` | `GET …/xcomEntries` | ⚠️ | List entries carry no value. Values need `GET …/xcomEntries/{key}?deserialize=true&stringify=…`. `map_index` isn't passed |
| `getImportErrors` | `GET /importErrors` | ⚠️ | Implemented but not shown in the UI. No pagination |
| `getConnections` | `GET /connections` | ⚠️ | No pagination. Reads `conn_id` but should read `connection_id` |
| `createConnection` | `POST /connections` | ❌ | Sends `conn_id`, so the server returns 422 because `connection_id` is required |
| `updateConnection` | `PATCH /connections/{id}` | ❌ | Same field bug. The ID passed is empty (see 2.1) |
| `deleteConnection` | `DELETE /connections/{id}` | ❌ | The ID is empty because of the list bug |
| `testConnection` | `POST /connections/test` | ⚠️ | Disabled by default in Airflow 3 (`[core] test_connection = Disabled`, which returns 403). Show a clear message. 3.4 adds the async `POST/GET /connections/enqueue-test` |
| `getVariables` | `GET /variables` | ⚠️ | No pagination |
| `create/update/deleteVariable` | `POST`/`PATCH`/`DELETE /variables[/{key}]` | ✅ | `value` is `JsonValue`, so strings are fine. Add `update_mask` on PATCH |
| `getProviders` | `GET /providers` | ✅ | Paginated (50), currently truncated |
| `getConfig` | `GET /config` | ✅ | Returns 403 unless `[api] expose_config` is set. Explain that in the UI. `/config/section/{s}/option/{o}` exists for single values |
| `getPlugins` | `GET /plugins` | ✅ | `/plugins/importErrors` isn't used |
| `getHealth` | `GET /monitor/health` | ✅ on v2 / ❌ on v1 | v1 path is `/health` |

### 4.2 Response-field changes the code doesn't fully handle (v1 → v2)

| v1 field | v2 field | Code still reading the v1 field |
|----------|----------|---------------------------------|
| `execution_date` | `logical_date` (nullable), `run_after` | `GetFailedRunsTool`, `AnalyseDagLatestRunTool`, `GetDagRunDetailTool`, `Types.ts` |
| `is_active` | `is_stale` (inverted) | `DagTreeItem.ts:22`, `AirflowClientAdapter.ts:176,216` (falls back to `!is_paused`, which is a different meaning) |
| `schedule_interval` | `timetable_summary`, `timetable_description` | `Types.ts` (`DagView` already uses the v2 fields) |
| `conn_id` *(never existed)* | `connection_id` | `ConnectionsView`, `Api.ts` |
| — | `dag_display_name`, `task_display_name` | Not shown anywhere |
| — | `bundle_name`, `bundle_version`, `dag_versions`, `triggered_by`, `triggering_user_name` | Not shown, but useful in the run detail view |
| Health: `scheduler`, `metadatabase` | adds `triggerer`, `dag_processor` | ✅ handled |

### 4.3 Coverage

The 3.4.0 spec has 134 public operations. The extension uses about 27 distinct operations, roughly 20%.

| Tag | Ops in 3.4.0 | Used | Main gaps worth adding |
|-----|-------------:|-----:|------------------------|
| DAG | 10 | 3 | details, favorite/unfavorite, `dagTags`, delete |
| DagRun | 12 | 6 | `~` cross-DAG list, `list` batch, `wait`, delete, `clearDagRuns` (bulk), `upstreamAssetEvents` |
| Task Instance | 26 | 2 | `clearTaskInstances`, patch state (+dry_run), tries, listMapped, dependencies, externalLogUrl, HITL ×4 |
| XCom | 5 | 1 | get single entry (value) |
| Connection | 10 | 5 | `enqueue-test` (3.4), bulk |
| Variable | 6 | 4 | get single, bulk import/export |
| Pool | 6 | 0 | all |
| Backfill | 8 | 0 | all |
| Asset (+ state store) | 18 | 0 | list, events, materialize |
| Task State Store *(new in 3.4)* | 6 | 0 | read-only browse for debugging |
| Dag Bundle *(new in 3.4)* | 3 | 0 | list bundles and files; maps DAGs to local repo paths |
| DagVersion | 3 | 0 | versions, diff |
| DAG Parsing | 1 | 0 | reparse file |
| Import Error / DagWarning | 3 | 1 | surface in the Problems panel |
| DagStats / Job / Event Log | 4 | 0 | dag stats, event log (audit) |
| Config / Plugin / Provider / Monitor / Version | 7 | 4 | `/version` |
| Login | 2 | 0 | n/a |

### 4.4 New in 3.4.0 compared with the spec bundled in `docs/airflow-ret-api/`

The bundled spec is out of date. These 24 operations are in 3.4.0 but not in the local copy:

- **Asset State Store:** `GET/DELETE /assets/{id}/state-store`, `GET/PUT/DELETE …/state-store/{key}`
- **Task State Store:** `GET/DELETE …/taskInstances/{task_id}/state-store`, `GET/PUT/PATCH/DELETE …/state-store/{key}`
- **Dag Bundles:** `GET /dagBundles`, `GET /dagBundles/{name}`, `GET /dagBundles/{name}/files`
- **DagRun:** `PATCH /dags/{id}/dagRuns` (bulk), `POST /dags/{id}/clearDagRuns`, `POST /dags/{id}/clearPartitions`
- **DAG:** `PATCH /dags/bulk`
- **Task groups:** `PATCH …/taskGroupInstances/{group_id}` (+ `/dry_run`)
- **Backfill:** `GET /backfills/{id}/dag_runs`
- **Connection:** `POST/GET /connections/enqueue-test`
- **DagVersion:** `GET /dags/{id}/dagVersions/diff` (experimental)

### 4.5 API v1 / Airflow 2.x

The extension still supports `/api/v1` with Basic auth. Airflow 2.x is past end of life, and Airflow 3 removed `/api/v1` entirely. Two options:

- Keep v1 working, but freeze it. New features should target v2 only and be hidden on v1.
- Plan a major release that drops v1 and the branching in `getSourceCode`, `triggerDag` and `getHeaders`.

---

## 5. Recommended plan

**Patch release (bugs)**: ✅ fixed on `workbench` (uncommitted). See section 6.
1. Change `conn_id` to `connection_id` in ConnectionsView and Api.
2. Refresh the JWT on 401 and fix the token URL derivation.
3. Paginate every list endpoint with a shared helper.
4. Fix trigger date handling: accept a full ISO datetime or a date-only value, and send `logical_date: null` when no date is given.
5. Fix version detection and `encodeURIComponent` all path parameters.
6. Render structured logs as text, pass `map_index`, and follow `continuation_token`.
7. Map `is_stale` to `IsActive`, and switch LM tools from `execution_date` to `logical_date ?? run_after`.

**Minor release (security and maintenance)**
8. Move passwords to SecretStorage, with a migration.
9. Add a CSP and nonce to all webviews, and escape all values in `DagView`.
10. Add a token to the MCP bridge and confirmation for mutating tools.
11. Add a single `request()` helper, global `fetch`, timeouts, and `Api` unit tests with a mocked `fetch`.
12. Remove `vsix/` from git and pick one build pipeline.

**Feature release**
13. Task clear and mark state, plus "clear failed only".
14. Import errors and DAG warnings in the Problems panel, and reparse a DAG file.
15. HITL approvals in the tree and chat.
16. Cross-DAG run queries (`/dags/~/dagRuns`) for reports and the failed-runs tool.
17. Backfills, assets, pools, and DAG versions.

---

## 6. Fix status (patch release items 1–7)

| # | Fix | Files |
|---|-----|-------|
| 1 | Connections use `connection_id` for list, create, edit and test. A blank ID is rejected before the call is sent. | `src/admin/ConnectionsView.ts`, `src/common/Api.ts` |
| 2 | All requests go through `send()`. On a v2 401 it drops the cached JWT and retries once. The token URL is built with `new URL()` and keeps any base-path prefix (`/airflow/auth/token`). Trailing slashes in the API URL are tolerated. | `src/common/Api.ts` |
| 3 | `getAllPages()` pages with `limit`/`offset` and stops on `total_entries`, so it still works when the server caps the page size. It is used for variables, connections, import errors, task instances, plugins, providers (v2) and DAG run history (up to 1000 most recent runs, or every run on a selected date). `getLastDagRun` now asks for `limit=1`. | `src/common/Api.ts` |
| 4 | Trigger accepts `YYYY-MM-DD` or any ISO datetime, and gives a clear error for bad dates or bad config JSON. The LM tool description now matches its schema. | `src/common/Api.ts`, `package.json` |
| 5 | The version is read from the URL path only. All path segments go through `encodeURIComponent`. Runs are ordered by `-run_after` (v2) or `-execution_date` (v1). | `src/common/Api.ts` |
| 6 | Logs are requested with `full_content=true` and `map_index`, and v1 logs as `text/plain`. Both are normalized to `{content: LogMessage[], detail?}` and shown as readable text. Tasks with try 0 and failed log fetches get a note instead of aborting the whole run. `DagLogView` keys logs by task and map index, shows error details, and escapes log fields. | `src/common/Api.ts`, `src/report/DagLogView.ts` |
| 7 | New `AirflowCompat.ts` adds `isDagActive` (`is_active`, or `!is_stale` on v2) and `runDateOf` (`logical_date ?? execution_date ?? run_after`). These replace the fake `new Date()` fallbacks in the LM tools. | `src/common/AirflowCompat.ts`, `src/dag/DagTreeItem.ts`, `src/language_tools/*` |

Also fixed while in this code: the health check uses `/health` on v1, non-JSON error bodies (for example a proxy 502 page) no longer throw, and the old `JSON.stringify`-the-log output is gone.

**Where the fixes differ from the review:**
- **The default `logical_date` stays "now" rather than `null`.** A null logical date breaks `{{ ds }}`-style templates in users' DAGs. Two triggers only conflict when the user picks the same explicit date, and that is a deliberate request.
- **Logs use `full_content=true` instead of a `continuation_token` loop.** This returns the whole log in one call, without the risk of repeated chunks.

**Verification:**
- `tsc` is clean, and `eslint` still reports the same 13 `curly` warnings as before.
- A scripted mock Airflow server checked: v2 auth with token rotation, pagination past the server's 100-item cap, encoded run IDs, mapped-task logs, try-0 tasks, trigger date and config validation, `connection_id` on create, an HTML 502 body, and v1 health and plain-text logs.
- None of this was run against a real Airflow server or inside VS Code.
