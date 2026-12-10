# Airflow REST API — Gap Analysis & Feature Recommendations

- **Updated:** 2026-12-09, after commit `f1fcff7`
- **Reference:** Airflow **3.4.0** REST API v2 (the "stable" docs). The spec is `airflow-core/src/airflow/api_fastapi/core_api/openapi/v2-rest-api-generated.yaml` at tag `3.4.0`, with 134 public operations under `/api/v2`, plus `POST /auth/token`.
- **Related:** [EXTENSION_REVIEW.md](EXTENSION_REVIEW.md) covers code quality, security, and correctness of the calls the extension already makes.

---

## 1. Current implementation

[src/common/Api.ts](src/common/Api.ts) has 35 public methods. Together they call **27 distinct API operations**, about 20% of the 3.4.0 spec. All 27 exist unchanged in 3.4.0.

Since commit `f1fcff7`:
- every list call fetches all pages
- every path segment is URL-encoded
- the JWT is refreshed after a 401
- v1/v2 field differences are handled in [src/common/AirflowCompat.ts](src/common/AirflowCompat.ts)

| Area | Methods | Operations (v2 paths) |
|------|---------|-----------------------|
| Auth | `getJwtToken` (private) | `POST /auth/token` |
| DAG | `checkConnection`, `getDagList`, `getDagInfo`, `pauseDag` | `GET /dags`, `GET /dags/{dag_id}`, `PATCH /dags/{dag_id}` |
| Task | `getDagTasks` | `GET /dags/{dag_id}/tasks` |
| DAG source | `getSourceCode` | `GET /dagSources/{dag_id}` |
| DAG run | `triggerDag`, `getDagRun`, `getLastDagRun`, `getDagRunHistory`, `cancelDagRun`, `updateDagRunNote`, `clearDagRun` | `POST`/`GET /dags/{dag_id}/dagRuns`, `GET`/`PATCH …/dagRuns/{dag_run_id}`, `POST …/clear` |
| Task instance | `getTaskInstances`, `getTaskInstanceLog`, plus the text helpers `getTaskInstanceLogText`, `getDagRunLogText`, `getLastDagRunLogText` | `GET …/taskInstances`, `GET …/taskInstances/{task_id}/logs/{try_number}` |
| XCom | `getTaskXComs` | `GET …/xcomEntries` |
| Import error | `getImportErrors` | `GET /importErrors` |
| Connection | `getConnections`, `createConnection`, `updateConnection`, `deleteConnection`, `testConnection` | `GET`/`POST /connections`, `PATCH`/`DELETE /connections/{connection_id}`, `POST /connections/test` |
| Variable | `getVariables`, `createVariable`, `updateVariable`, `deleteVariable` | `GET`/`POST /variables`, `PATCH`/`DELETE /variables/{variable_key}` |
| Server info | `getProviders`, `getConfig`, `getPlugins`, `getHealth` | `GET /providers`, `GET /config`, `GET /plugins`, `GET /monitor/health` (v1: `/health`) |

Several gaps from the previous version of this document have since been implemented: Variables CRUD, Connections CRUD and test, and Clear DAG run.

---

## 2. Coverage by tag

Counts come from the 3.4.0 spec. "Used" counts operations the extension calls.

| Tag | Ops | Used | Missing operations worth adding |
|-----|----:|-----:|---------------------------------|
| **DAG** | 10 | 3 | `GET /dags/{id}/details`, `POST …/favorite` / `…/unfavorite`, `GET /dagTags`, `DELETE /dags/{id}` |
| **DagRun** | 12 | 5 | `~` cross-DAG list (`GET /dags/~/dagRuns`), `POST …/dagRuns/list`, `GET …/wait` (experimental), `DELETE …/dagRuns/{id}`, `POST /dags/{id}/clearDagRuns` |
| **Task Instance** | 26 | 2 | `POST /dags/{id}/clearTaskInstances`, `PATCH …/taskInstances/{task_id}` (+ `dry_run`), `…/tries`, `…/listMapped`, `…/dependencies`, `…/externalLogUrl/{try}`, HITL ×4 |
| **Task** | 2 | 1 | `GET /dags/{id}/tasks/{task_id}` |
| **XCom** | 5 | 1 | `GET …/xcomEntries/{key}` (the value itself) |
| **Connection** | 10 | 5 | `POST`/`GET /connections/enqueue-test` (new in 3.4), bulk `PATCH /connections`, `POST /connections/defaults` |
| **Variable** | 6 | 4 | `GET /variables/{key}`, bulk `PATCH /variables` (import/export) |
| **Pool** | 6 | 0 | all |
| **Backfill** | 8 | 0 | all |
| **Asset** | 13 | 0 | list assets and events, `POST …/materialize`, queued events |
| **Asset State Store** *(new in 3.4)* | 5 | 0 | read-only browsing |
| **Task State Store** *(new in 3.4)* | 6 | 0 | read-only browsing for debugging |
| **Dag Bundle** *(new in 3.4)* | 3 | 0 | `GET /dagBundles`, `…/{name}/files`: map DAGs to local repo paths |
| **DagVersion** | 3 | 0 | versions, `…/diff` (experimental) |
| **DAG Parsing** | 1 | 0 | `PUT /parseDagFile/{file_token}` |
| **Import Error** | 2 | 1 | `GET /importErrors/{id}`. Results are fetched but not shown in the UI |
| **DagWarning** | 1 | 0 | `GET /dagWarnings` |
| **DagStats** | 1 | 0 | `GET /dagStats` |
| **Event Log** | 2 | 0 | `GET /eventLogs` (audit trail) |
| **Extra Links** | 1 | 0 | `GET …/links` |
| **Job** | 1 | 0 | `GET /jobs` (scheduler and triggerer jobs) |
| **DagSource** | 1 | 1 | ✅ |
| **Config** | 2 | 1 | `GET /config/section/{s}/option/{o}` |
| **Plugin** | 2 | 1 | `GET /plugins/importErrors` |
| **Provider** | 1 | 1 | ✅ |
| **Monitor** | 1 | 1 | ✅ |
| **Version** | 1 | 0 | `GET /version` |
| **Login** | 2 | 0 | n/a (browser login flow) |
| **Total** | **134** | **27** | |

### New in 3.4.0

These 24 operations are in 3.4.0 but not in the older spec copy in `docs/airflow-ret-api/`, which should be replaced:

- **Asset State Store** (5) and **Task State Store** (6): key/value state attached to assets and task instances
- **Dag Bundles** (3): `GET /dagBundles`, `GET /dagBundles/{name}`, `GET /dagBundles/{name}/files`
- **DagRun:** bulk `PATCH /dags/{id}/dagRuns`, `POST /dags/{id}/clearDagRuns`, `POST /dags/{id}/clearPartitions`
- **DAG:** `PATCH /dags/bulk`
- **Task groups:** `PATCH …/taskGroupInstances/{group_id}` (+ `/dry_run`)
- **Backfill:** `GET /backfills/{id}/dag_runs`
- **Connection:** `POST`/`GET /connections/enqueue-test`
- **DagVersion:** `GET /dags/{id}/dagVersions/diff` (experimental)

---

## 3. Top features to build next

Ranked by **user value in an editor** against **implementation effort**. Each one uses only endpoints that exist in 3.4.0.

### 1. 🔄 Task-level clear and mark state (high value, medium effort)
**Endpoints:** `POST /dags/{id}/clearTaskInstances`, `PATCH …/taskInstances/{task_id}` and `PATCH …/taskInstances/{task_id}/dry_run`, and the `/{map_index}` variants for mapped tasks.

**Why:** Clearing a single failed task, or marking it success to unblock downstream tasks, is the most common action in the Airflow UI. The extension can only clear a whole run.

- Right-click a task instance and choose "Clear", "Clear with downstream", "Mark success" or "Mark failed".
- Preview the affected tasks with `dry_run` before applying.
- Quick win: "Clear failed only" on a run, via `only_failed: true` on the existing `POST …/clear`.

### 2. ✋ Human-in-the-loop approvals (high value, medium effort)
**Endpoints:** `GET …/dagRuns/{run}/hitlDetails`, `GET`/`PATCH …/taskInstances/{task_id}/{map_index}/hitlDetails`, `GET …/hitlDetails/tries/{try}`.

**Why:** Airflow 3.1+ HITL operators pause in the `awaiting_input` state until someone responds. Approving from VS Code or from `@airflow` chat suits an editor well, and the repo already ships an `airflow-hitl` skill.

- Badge DAGs that have pending approvals.
- Show the options and parameters, and submit a response.
- Add an LM tool so the chat can list and answer pending approvals, with confirmation.

### 3. 🩺 Import errors and DAG warnings in the Problems panel (high value, low effort)
**Endpoints:** `GET /importErrors` (already called and paginated), `GET /dagWarnings`, `GET /dagBundles/{name}/files`.

**Why:** Broken DAG files are the first thing a DAG author needs to see. `getImportErrors()` already returns the data, but nothing displays it.

- Map `filename` / `relative_fileloc` to workspace files and publish a `DiagnosticCollection`, so errors show inline in the editor.
- Use Dag Bundles to map bundle-relative paths to the local repo.

### 4. ♻️ Reparse a DAG file (high value, low effort)
**Endpoint:** `PUT /parseDagFile/{file_token}`.

**Why:** After editing a DAG, users wait for the DAG processor's next pass. "Reparse now" on the tree item or the open editor closes the edit-and-test loop. Pairs well with #3.

### 5. 🗺️ Mapped tasks and try history (medium value, low effort)
**Endpoints:** `GET …/taskInstances/{task_id}/listMapped`, `GET …/tries`, `GET …/tries/{n}`, and the `/{map_index}/…` variants.

**Why:** Mapped-task logs work since `f1fcff7`, but the DAG view still shows mapped instances as separate rows with no grouping, and only the latest try's log can be opened.

- Group mapped instances under their task.
- Pick any try number and open its log.

### 6. 🌐 Cross-DAG run queries (medium value, low effort)
**Endpoints:** `GET /dags/~/dagRuns` (the `~` wildcard means all DAGs), with `state`, `run_after_gte/lte`, `start_date_gte/lte`, `order_by`; or `POST /dags/~/dagRuns/list`.

**Why:** The Daily DAG Runs report currently makes one request per DAG, and the `get_failed_runs` tool checks only the first 20 DAGs. One paginated call fixes both and is far faster on large deployments.

### 7. ⏪ Backfills (medium value, medium effort)
**Endpoints:** `POST /backfills`, `POST /backfills/dry_run`, `GET /backfills`, `GET /backfills/{id}`, `GET /backfills/{id}/dag_runs`, `PUT …/pause`, `…/unpause`, `…/cancel`.

**Why:** Backfills are a first-class API resource in Airflow 3 and are no longer CLI-only.

- "Backfill…" on a DAG: pick a date range, preview with `dry_run`, then start.
- List active backfills and pause, resume or cancel them.

### 8. 🏊 Pools and DAG stats (medium value, low effort)
**Endpoints:** `GET`/`POST`/`PATCH`/`DELETE /pools[/{name}]`, bulk `PATCH /pools`, `GET /dagStats`.

**Why:** Pools explain why tasks sit queued. DAG stats give run-state counts per DAG in one call, which is useful for tree badges and a health overview.

- Admin view for pools showing slot usage (open, running, queued, deferred), with editing.
- Success and failure counts next to each DAG in the tree.

### 9. 🧬 DAG versions (medium value, low effort)
**Endpoints:** `GET /dags/{id}/dagVersions`, `GET …/dagVersions/{n}`, `GET …/dagVersions/diff` (experimental), and `GET /dagSources/{id}?version_number=`.

**Why:** In Airflow 3, each run records the DAG version it ran with. Showing "this run used version N" with a diff against the current code helps answer "what changed?".

### 10. 🧾 Event log (medium value, low effort)
**Endpoints:** `GET /eventLogs` (filter by `dag_id`, `event`, `owner`, time), `GET /eventLogs/{id}`.

**Why:** An audit trail answers questions such as "who paused this DAG?" or "when was this variable changed?". It fits a read-only panel in the DAG view.

### Honorable mentions

| Feature | Endpoint | Notes |
|---------|----------|-------|
| **Server version** | `GET /version` | Show in the server tooltip or status bar. Could also replace URL-based v1/v2 detection |
| **XCom values** | `GET …/xcomEntries/{key}?deserialize=true` | The list endpoint returns no values, so the XCom tab can't show them today |
| **Async connection test** | `POST`/`GET /connections/enqueue-test` | New in 3.4. Runs the test on a worker. `POST /connections/test` is disabled by default in Airflow 3 |
| **Server-side favorites** | `POST /dags/{id}/favorite` / `unfavorite`, `is_favorite` filter | Sync favorites with the Airflow UI instead of storing them locally |
| **DAG details** | `GET /dags/{id}/details` | Params, `doc_md`, start date and more in the DAG info view |
| **DAG tags** | `GET /dagTags` | Offer tag choices in the tree filter |
| **Variables import/export** | bulk `PATCH /variables` | Load or save variables as a JSON file |
| **Assets** | `GET /assets`, `/assets/events`, `POST …/materialize` | Data-aware scheduling. Grows in value with asset adoption |
| **Extra links** | `GET …/links` | Open operator links (e.g. the cloud console for a job) |
| **Delete DAG / DAG run** | `DELETE /dags/{id}`, `DELETE …/dagRuns/{id}` | With a confirmation dialog |
| **External log URL** | `GET …/externalLogUrl/{try}` | For deployments that keep logs in an external system |
| **Wait for run** | `GET …/dagRuns/{id}/wait` (experimental) | Could replace 10-second polling after a trigger |
| **Plugin import errors** | `GET /plugins/importErrors` | Show in the Plugins view |

---

## 4. Priority matrix

```
                        HIGH VALUE
                            │
     ┌──────────────────────┼──────────────────────┐
     │ 1. Task clear/mark   │ 3. Problems panel    │
     │ 2. HITL approvals    │ 4. Reparse DAG file  │
     │                      │                      │
HIGH ├──────────────────────┼──────────────────────┤ LOW
EFFORT                      │                      EFFORT
     │ 7. Backfills         │ 5. Mapped / tries    │
     │                      │ 6. Cross-DAG runs    │
     │                      │ 8. Pools, DAG stats  │
     │                      │ 9. DAG versions      │
     │                      │ 10. Event log        │
     └──────────────────────┼──────────────────────┘
                            │
                        LOW VALUE
```

> [!TIP]
> **Quick wins:** #3 and #4 together give DAG authors a full edit → reparse → see-errors loop inside the editor, mostly using data the extension already fetches. #6 is a small change that fixes the slowest report and an AI tool that misses failures.

> [!IMPORTANT]
> **Biggest gap:** the extension can act on whole DAGs and runs but **not on individual tasks** (#1), and it can't respond to **human-in-the-loop** tasks (#2). These are the main reasons a user still has to open the Airflow UI.
