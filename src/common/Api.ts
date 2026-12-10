import { encode } from 'base-64';
import * as ui from './UI';
import { MethodResult } from './MethodResult';
import { ServerConfig } from './Types';

// Wrapper for fetch to handle ESM node-fetch in CommonJS
const fetch = async (url: string, init?: any) => {
    const module = await import('node-fetch');
    return module.default(url, init);
};

/** Path-segment encoder: DAG ids, run ids (e.g. manual__2026-01-01T00:00:00+00:00), task ids, keys. */
const enc = (value: string | number) => encodeURIComponent(String(value));

/** Builds "?a=1&b=2" from the defined entries of a query object. */
function toQuery(query: Record<string, string | number | boolean | undefined>): string {
    const parts = Object.entries(query)
        .filter(([, v]) => v !== undefined && v !== '')
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    return parts.length ? `?${parts.join('&')}` : '';
}

/** One log line, normalized across API v1 (plain text) and v2 (structured or string[]). */
export interface LogMessage {
    event: string;
    timestamp?: string;
    level?: string;
    logger?: string;
    error_detail?: any;
    [key: string]: any;
}

/** Normalized task log response. `detail` is set when the server returned an error. */
export interface TaskLog {
    content: LogMessage[];
    continuation_token?: string | null;
    detail?: string;
}

interface SendOptions {
    method?: string;
    body?: any;
    accept?: string;
}

interface PageOptions {
    /** Stop after collecting this many items. */
    maxItems?: number;
    /** Don't pop up an error message on failure. */
    silent?: boolean;
    errorTitle?: string;
}

const PAGE_SIZE = 100;
const MAX_PAGES = 500;

export class AirflowApi {
    private jwtToken: string | undefined;

    constructor(public config: ServerConfig) {}

    /** API URL without trailing slashes. */
    private get baseUrl(): string {
        return this.config.apiUrl.trim().replace(/\/+$/, '');
    }

    /** Version is read from the URL path only, so hosts such as "airflow-v1.corp" don't confuse it. */
    public get version(): 'v1' | 'v2' | 'unknown' {
        let path = this.baseUrl;
        try { path = new URL(this.baseUrl).pathname; } catch { /* not a full URL; use as-is */ }
        const match = path.match(/\/api\/(v1|v2)$/);
        if (match) { return match[1] as 'v1' | 'v2'; }
        if (path.includes('v2')) { return 'v2'; }
        if (path.includes('v1')) { return 'v1'; }
        return 'unknown';
    }

    /** `/auth/token` lives next to `/api/v2`, keeping any base-path prefix (e.g. /airflow/auth/token). */
    private get tokenUrl(): string {
        try {
            const url = new URL(this.baseUrl);
            url.pathname = url.pathname.replace(/\/api\/v2$/, '').replace(/\/+$/, '') + '/auth/token';
            url.search = '';
            url.hash = '';
            return url.toString();
        } catch {
            return this.baseUrl.replace(/\/api\/v2$/, '') + '/auth/token';
        }
    }

    private async getJwtToken(): Promise<string | undefined> {
        if (this.jwtToken) { return this.jwtToken; }

        try {
            const response = await fetch(this.tokenUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: this.config.apiUserName, password: this.config.apiPassword }),
            });

            const result = await this.readBody(response);
            if (response.status === 201 || response.status === 200) {
                this.jwtToken = result['access_token'];
                return this.jwtToken;
            } else {
                ui.logToOutput(`getJwtToken failed: ${response.status} - ${JSON.stringify(result)}`);
            }
        } catch (error) {
            ui.logToOutput("getJwtToken Error", error as Error);
        }
        return undefined;
    }

    private async getHeaders(): Promise<Record<string, string>> {
        const headers: Record<string, string> = {
            'Content-Type': 'application/json'
        };

        if (this.version === 'v1') {
            headers['Authorization'] = 'Basic ' + encode(`${this.config.apiUserName}:${this.config.apiPassword}`);
        } else if (this.version === 'v2') {
            const token = await this.getJwtToken();
            if (token) {
                headers['Authorization'] = 'Bearer ' + token;
            } else {
                ui.showWarningMessage('Unable to obtain JWT token for Airflow API v2.');
            }
        } else {
            ui.logToOutput(`Cannot tell the API version from "${this.config.apiUrl}". Expected it to end with /api/v1 or /api/v2. Sending no credentials.`);
        }
        return headers;
    }

    /**
     * Sends an authenticated request. On a 401 from API v2 the cached JWT is dropped
     * and the request is retried once with a fresh token (tokens expire, 24h by default).
     */
    private async send(path: string, options: SendOptions = {}, allowRetry: boolean = true): Promise<any> {
        const headers = await this.getHeaders();
        if (options.accept) { headers['Accept'] = options.accept; }

        const response = await fetch(`${this.baseUrl}${path}`, {
            method: options.method ?? 'GET',
            headers,
            body: options.body === undefined ? undefined : JSON.stringify(options.body),
        });

        if (response.status === 401 && allowRetry && this.version === 'v2' && this.jwtToken) {
            ui.logToOutput('Airflow returned 401; refreshing JWT token and retrying.');
            this.jwtToken = undefined;
            return this.send(path, options, false);
        }
        return response;
    }

    /** Reads a JSON body without throwing on empty or non-JSON (e.g. proxy HTML) responses. */
    private async readBody(response: any): Promise<any> {
        const text: string = await response.text();
        if (!text) { return {}; }
        try {
            return JSON.parse(text);
        } catch {
            return { status: response.status, detail: `${response.status} ${response.statusText}: ${text.slice(0, 500)}` };
        }
    }

    /**
     * Fetches every page of a collection endpoint and returns `{ [key]: allItems, total_entries }`,
     * the same shape as a single page, so callers don't change.
     */
    private async getAllPages(path: string, key: string, query: Record<string, string | number | boolean | undefined> = {}, options: PageOptions = {}): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        const maxItems = options.maxItems ?? Number.MAX_SAFE_INTEGER;
        const errorTitle = options.errorTitle ?? `Error fetching ${path}`;
        const items: any[] = [];
        let total: number | undefined;
        let offset = 0;

        try {
            for (let page = 0; page < MAX_PAGES; page++) {
                const limit = Math.min(PAGE_SIZE, maxItems - items.length);
                const response = await this.send(path + toQuery({ ...query, limit, offset }));
                const data = await this.readBody(response);

                if (response.status !== 200) {
                    if (!options.silent) { ui.showApiErrorMessage(errorTitle, data); }
                    result.isSuccessful = false;
                    result.result = data;
                    return result;
                }

                const pageItems: any[] = Array.isArray(data[key]) ? data[key] : [];
                items.push(...pageItems);
                if (typeof data.total_entries === 'number') { total = data.total_entries; }

                // The server may cap the page size below `limit` (maximum_page_limit), so stop on
                // total_entries when the server reports it, and on an empty page otherwise.
                const done = pageItems.length === 0
                    || items.length >= maxItems
                    || (total !== undefined ? items.length >= total : pageItems.length < limit);
                if (done) { break; }
                offset += pageItems.length;
            }

            result.result = { [key]: items, total_entries: total ?? items.length };
            result.isSuccessful = true;
        } catch (error) {
            if (!options.silent) { ui.showErrorMessage(errorTitle, error as Error); }
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    public async checkConnection(): Promise<boolean> {
        try {
            const response = await this.send('/dags?limit=1');
            return response.status === 200;
        } catch (e) {
            return false;
        }
    }

    public async getDagList(): Promise<MethodResult<any[]>> {
        const result = new MethodResult<any[]>();
        const pages = await this.getAllPages('/dags', 'dags', {}, { silent: true });
        if (pages.isSuccessful) {
            result.result = pages.result.dags;
            result.isSuccessful = true;
        } else if (pages.error) {
            ui.showErrorMessage('Cannot connect to Airflow.', pages.error);
            result.error = pages.error;
        } else {
            ui.showApiErrorMessage('Api Call Error', pages.result);
        }
        return result;
    }

    /**
     * Accepts "YYYY-MM-DD" (midnight UTC) or any ISO 8601 datetime and returns an ISO string.
     * Throws a readable error for anything else.
     */
    public static normalizeLogicalDate(date?: string): string | undefined {
        const value = date?.trim();
        if (!value) { return undefined; }
        if (/^\d{4}-\d{2}-\d{2}$/.test(value)) { return `${value}T00:00:00Z`; }
        const parsed = new Date(value);
        if (isNaN(parsed.getTime())) {
            throw new Error(`Invalid date "${date}". Use YYYY-MM-DD or an ISO 8601 datetime such as 2026-01-31T10:00:00Z.`);
        }
        return parsed.toISOString();
    }

    public async triggerDag(dagId: string, config: string = "{}", date?: string): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        try {
            let conf: any;
            try {
                conf = JSON.parse(config && config.trim() ? config : '{}');
            } catch (parseError) {
                throw new Error(`Config is not valid JSON: ${(parseError as Error).message}`);
            }
            const body: any = { conf };

            const logicalDate = AirflowApi.normalizeLogicalDate(date);
            if (this.version === 'v2') {
                // logical_date is required in v2. "now" keeps {{ ds }}-style templates working,
                // which a null logical_date would break.
                body.logical_date = logicalDate ?? new Date().toISOString();
            } else if (logicalDate) {
                body.logical_date = logicalDate;
            }

            const response = await this.send(`/dags/${enc(dagId)}/dagRuns`, { method: 'POST', body });
            const data = await this.readBody(response);
            if (response.status === 200 || response.status === 201) {
                result.result = data;
                result.isSuccessful = true;
            } else {
                ui.showApiErrorMessage(`${dagId} Trigger Error`, data);
                result.isSuccessful = false;
            }
        } catch (error) {
            ui.showErrorMessage(`${dagId} Trigger Error`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    public async getDagRun(dagId: string, dagRunId: string): Promise<MethodResult<any>> {
        return this.genericGet(`/dags/${enc(dagId)}/dagRuns/${enc(dagRunId)}`, true);
    }

    /** Newest first. v2 sorts by run_after, which is set even for queued runs that have no start_date yet. */
    private get dagRunOrderBy(): string {
        return this.version === 'v2' ? '-run_after' : '-execution_date';
    }

    public async getLastDagRun(dagId: string): Promise<MethodResult<any>> {
        const res = new MethodResult<any>();
        const page = await this.genericGet(`/dags/${enc(dagId)}/dagRuns${toQuery({ limit: 1, order_by: this.dagRunOrderBy })}`, true);
        const lastRun = page.result?.dag_runs?.[0];
        if (page.isSuccessful && lastRun) {
            res.result = lastRun;
            res.isSuccessful = true;
        } else {
            res.error = page.error;
        }
        return res;
    }

    /**
     * Runs for a DAG, newest first. With `date`, all runs that started that day;
     * without it, the most recent `maxItems` runs.
     */
    public async getDagRunHistory(dagId: string, date?: string, maxItems: number = 1000): Promise<MethodResult<any>> {
        const query: Record<string, string> = { order_by: this.dagRunOrderBy };
        if (date) {
            query.start_date_gte = `${date}T00:00:00Z`;
            query.start_date_lte = `${date}T23:59:59Z`;
        }
        return this.getAllPages(`/dags/${enc(dagId)}/dagRuns`, 'dag_runs', query, { maxItems, silent: true });
    }

    public async pauseDag(dagId: string, isPaused: boolean): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        try {
            const response = await this.send(`/dags/${enc(dagId)}`, { method: 'PATCH', body: { is_paused: isPaused } });
            const data = await this.readBody(response);

            if (response.status === 200) {
                result.result = data;
                result.isSuccessful = true;
            } else {
                ui.showApiErrorMessage(`${dagId} Pause Error`, data);
                result.isSuccessful = false;
            }
        } catch (error) {
            ui.showErrorMessage(`${dagId} Pause Error`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    public async getSourceCode(dagId: string, fileToken?: string): Promise<MethodResult<string>> {
        const result = new MethodResult<string>();
        try {
            let path = "";
            if (this.version === 'v1' && fileToken) {
                path = `/dagSources/${enc(fileToken)}`;
            } else if (this.version === 'v2') {
                path = `/dagSources/${enc(dagId)}`;
            } else {
                throw new Error("Unknown Airflow Version or missing file token");
            }

            const response = await this.send(path);

            if (response.status === 200) {
                if (this.version === 'v2') {
                    const json = await this.readBody(response);
                    result.result = json.content;
                } else {
                    result.result = await response.text();
                }
                result.isSuccessful = true;
            } else {
                const data = await this.readBody(response);
                ui.showApiErrorMessage(`${dagId} Source Code Error`, data);
                result.isSuccessful = false;
            }
        } catch (error) {
            ui.showErrorMessage(`${dagId} Source Code Error`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    public async getImportErrors(): Promise<MethodResult<any>> {
        return this.getAllPages('/importErrors', 'import_errors', {}, { silent: true });
    }

    /** Turns the v1 text body or the v2 JSON body into `LogMessage[]`. */
    private static toLogMessages(content: any): LogMessage[] {
        if (typeof content === 'string') {
            return content.split('\n').map(line => ({ event: line }));
        }
        if (Array.isArray(content)) {
            return content.flatMap((entry: any) => {
                if (typeof entry === 'string') { return entry.split('\n').map(line => ({ event: line })); }
                if (entry && typeof entry === 'object') { return [{ ...entry, event: entry.event ?? '' }]; }
                return [];
            });
        }
        return [];
    }

    /** Plain-text rendering of a normalized log, one line per message. */
    public static formatLogText(log: TaskLog): string {
        if (log.detail && log.content.length === 0) {
            return `Log unavailable: ${log.detail}`;
        }
        const shown = new Set(['event', 'timestamp', 'level', 'logger', 'error_detail']);
        return log.content.map(msg => {
            const parts: string[] = [];
            if (msg.timestamp) { parts.push(`[${msg.timestamp}]`); }
            if (msg.level) { parts.push(`{${String(msg.level).toUpperCase()}}`); }
            if (msg.logger) { parts.push(`${msg.logger} -`); }
            parts.push(msg.event ?? '');
            const extras = Object.entries(msg).filter(([k, v]) => !shown.has(k) && v !== undefined && v !== null);
            if (extras.length) {
                parts.push(extras.map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join(' '));
            }
            let line = parts.join(' ');
            if (msg.error_detail) {
                line += '\n' + JSON.stringify(msg.error_detail, null, 2);
            }
            return line;
        }).join('\n');
    }

    /**
     * Full log of one task try, normalized to `TaskLog`. `mapIndex` is needed for mapped tasks.
     * On an HTTP error, `isSuccessful` is false and `result.detail` holds the server's message.
     */
    public async getTaskInstanceLog(dagId: string, dagRunId: string, taskId: string, tryNumber: number, mapIndex?: number): Promise<MethodResult<TaskLog>> {
        const result = new MethodResult<TaskLog>();
        try {
            const query: Record<string, string | number | boolean | undefined> = { full_content: true };
            if (mapIndex !== undefined && mapIndex >= 0) { query.map_index = mapIndex; }

            // v1 JSON wraps the text in a Python repr, so ask v1 for plain text instead.
            const accept = this.version === 'v1' ? 'text/plain' : 'application/json';
            const path = `/dags/${enc(dagId)}/dagRuns/${enc(dagRunId)}/taskInstances/${enc(taskId)}/logs/${enc(tryNumber)}${toQuery(query)}`;
            const response = await this.send(path, { accept });

            if (response.status !== 200) {
                const data = await this.readBody(response);
                const detail = typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail ?? data);
                result.result = { content: [], detail: `${response.status}: ${detail}` };
                result.isSuccessful = false;
                return result;
            }

            if (accept === 'text/plain') {
                result.result = { content: AirflowApi.toLogMessages(await response.text()) };
            } else {
                const data = await this.readBody(response);
                result.result = { content: AirflowApi.toLogMessages(data.content), continuation_token: data.continuation_token };
            }
            result.isSuccessful = true;
        } catch (error) {
            ui.showErrorMessage(`${dagId} Log Error`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    private static logHeader(dagId: string, dagRunId: string, taskId: string, tryNumber: number, mapIndex?: number): string {
        let header = `############################################################\n`;
        header += `Dag=${dagId}\nDagRun=${dagRunId}\nTaskId=${taskId}\n`;
        if (mapIndex !== undefined && mapIndex >= 0) { header += `MapIndex=${mapIndex}\n`; }
        header += `Try=${tryNumber}\n`;
        header += `############################################################\n\n`;
        return header;
    }

    public async getTaskInstanceLogText(dagId: string, dagRunId: string, taskId: string, tryNumber?: number, mapIndex?: number): Promise<MethodResult<string>> {
        const result = new MethodResult<string>();
        try {
            if (tryNumber === undefined) {
                // get latest try number
                const taskInstancesResult = await this.getTaskInstances(dagId, dagRunId);
                if (!taskInstancesResult.isSuccessful) {
                    result.isSuccessful = false;
                    result.error = taskInstancesResult.error;
                    return result;
                }

                const candidates = taskInstancesResult.result.task_instances.filter((ti: any) => ti.task_id === taskId);
                const taskInstance = candidates.find((ti: any) => mapIndex === undefined || ti.map_index === mapIndex) ?? candidates[0];
                if (!taskInstance) {
                    throw new Error(`Task instance not found for taskId: ${taskId}`);
                }
                tryNumber = taskInstance.try_number;
                mapIndex = taskInstance.map_index;
            }

            if (tryNumber === undefined) {
                throw new Error(`Try number not found for taskId: ${taskId}`);
            }
            const logResult = await this.getTaskInstanceLog(dagId, dagRunId, taskId, tryNumber, mapIndex);
            if (!logResult.isSuccessful && !logResult.result) {
                result.isSuccessful = false;
                result.error = logResult.error;
                return result;
            }

            result.result = AirflowApi.logHeader(dagId, dagRunId, taskId, tryNumber, mapIndex) + AirflowApi.formatLogText(logResult.result);
            result.isSuccessful = true;
        } catch (error) {
            ui.showErrorMessage(`${dagId} Log Error`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    public async getLastDagRunLogText(dagId: string): Promise<MethodResult<string>> {
        const result = new MethodResult<string>();
        try {
            const lastRun = await this.getLastDagRun(dagId);
            if (!lastRun.isSuccessful || !lastRun.result) {
                throw new Error("No DAG runs found");
            }

            const logContent = await this.getDagRunLogText(dagId, lastRun.result.dag_run_id);
            if (!logContent.isSuccessful) {
                result.isSuccessful = false;
                result.error = logContent.error;
                return result;
            }
            result.result = logContent.result;
            result.isSuccessful = true;
        } catch (error) {
            ui.showErrorMessage(`${dagId} Log Error`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    /**
     * Logs of every task instance in a run, including each index of mapped tasks.
     * A task whose log can't be read gets a note instead of failing the whole run.
     */
    public async getDagRunLogText(dagId: string, dagRunId: string): Promise<MethodResult<string>> {
        const result = new MethodResult<string>();
        try {
            const taskInstancesResult = await this.getTaskInstances(dagId, dagRunId);
            if (!taskInstancesResult.isSuccessful) {
                result.isSuccessful = false;
                result.error = taskInstancesResult.error;
                return result;
            }

            const taskInstances: any[] = taskInstancesResult.result.task_instances;
            const sections: string[] = new Array(taskInstances.length);
            const concurrency = 5;

            for (let i = 0; i < taskInstances.length; i += concurrency) {
                await Promise.all(taskInstances.slice(i, i + concurrency).map(async (ti: any, j: number) => {
                    const tryNumber: number = ti.try_number ?? 0;
                    const header = AirflowApi.logHeader(dagId, dagRunId, ti.task_id, tryNumber, ti.map_index);
                    if (tryNumber < 1) {
                        sections[i + j] = header + `Task has not run (state: ${ti.state ?? 'none'}).`;
                        return;
                    }
                    const log = await this.getTaskInstanceLog(dagId, dagRunId, ti.task_id, tryNumber, ti.map_index);
                    sections[i + j] = header + (log.result ? AirflowApi.formatLogText(log.result) : `Log unavailable: ${log.error?.message ?? 'unknown error'}`);
                }));
            }

            result.result = sections.join('\n\n') + (sections.length ? '\n\n' : '');
            result.isSuccessful = true;
        } catch (error) {
            ui.showErrorMessage(`${dagId} Log Error`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    public async getDagInfo(dagId: string): Promise<MethodResult<any>> {
        return this.genericGet(`/dags/${enc(dagId)}`);
    }

    public async getDagTasks(dagId: string): Promise<MethodResult<any>> {
        return this.genericGet(`/dags/${enc(dagId)}/tasks`);
    }

    public async getTaskInstances(dagId: string, dagRunId: string): Promise<MethodResult<any>> {
        return this.getAllPages(`/dags/${enc(dagId)}/dagRuns/${enc(dagRunId)}/taskInstances`, 'task_instances');
    }

    public async cancelDagRun(dagId: string, dagRunId: string): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        try {
            const response = await this.send(`/dags/${enc(dagId)}/dagRuns/${enc(dagRunId)}`, { method: 'PATCH', body: { state: 'failed' } });
            const data = await this.readBody(response);
            if (response.status === 200) {
                result.result = data;
                result.isSuccessful = true;
            } else {
                ui.showApiErrorMessage(`${dagId} Cancel Error`, data);
                result.isSuccessful = false;
            }
        } catch (error) {
            ui.showErrorMessage(`${dagId} Cancel Error`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    public async getTaskXComs(dagId: string, dagRunId: string, taskId: string): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        try {
            const response = await this.send(`/dags/${enc(dagId)}/dagRuns/${enc(dagRunId)}/taskInstances/${enc(taskId)}/xcomEntries`);
            const data = await this.readBody(response);

            if (response.status === 200) {
                result.result = data;
                result.isSuccessful = true;
            } else {
                ui.showApiErrorMessage(`XCom fetch error for ${taskId}`, data);
                result.isSuccessful = false;
            }
        } catch (error) {
            ui.showErrorMessage(`XCom fetch error for ${taskId}`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    public async updateDagRunNote(dagId: string, dagRunId: string, note: string): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        try {
            const response = await this.send(`/dags/${enc(dagId)}/dagRuns/${enc(dagRunId)}`, { method: 'PATCH', body: { note: note } });
            const data = await this.readBody(response);

            if (response.status === 200) {
                result.result = data;
                result.isSuccessful = true;
            } else {
                ui.showApiErrorMessage(`Failed to update note`, data);
                result.isSuccessful = false;
            }
        } catch (error) {
            ui.showErrorMessage(`Failed to update note`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    // ─── Connections CRUD ─────────────────────────────────────────────────────
    // The API (v1 and v2) names the id field `connection_id`.

    public async getConnections(): Promise<MethodResult<any>> {
        return this.getAllPages('/connections', 'connections', {}, { errorTitle: 'Error fetching connections' });
    }

    public async createConnection(body: { connection_id: string; conn_type: string; host?: string; port?: number; schema?: string; login?: string; password?: string; extra?: string; description?: string }): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        try {
            const response = await this.send('/connections', { method: 'POST', body });
            const data = await this.readBody(response);
            if (response.status === 201 || response.status === 200) {
                result.result = data;
                result.isSuccessful = true;
            } else {
                ui.showApiErrorMessage('Create Connection Error', data);
                result.isSuccessful = false;
            }
        } catch (error) {
            ui.showErrorMessage('Create Connection Error', error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    public async updateConnection(connectionId: string, body: { connection_id: string; conn_type: string; host?: string; port?: number; schema?: string; login?: string; password?: string; extra?: string; description?: string }): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        try {
            const response = await this.send(`/connections/${enc(connectionId)}`, { method: 'PATCH', body });
            const data = await this.readBody(response);
            if (response.status === 200) {
                result.result = data;
                result.isSuccessful = true;
            } else {
                ui.showApiErrorMessage(`Update Connection Error (${connectionId})`, data);
                result.isSuccessful = false;
            }
        } catch (error) {
            ui.showErrorMessage(`Update Connection Error (${connectionId})`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    public async deleteConnection(connectionId: string): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        try {
            const response = await this.send(`/connections/${enc(connectionId)}`, { method: 'DELETE' });
            if (response.status === 204) {
                result.isSuccessful = true;
            } else {
                const data = await this.readBody(response);
                ui.showApiErrorMessage(`Delete Connection Error (${connectionId})`, data);
                result.isSuccessful = false;
            }
        } catch (error) {
            ui.showErrorMessage(`Delete Connection Error (${connectionId})`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    public async testConnection(body: { connection_id: string; conn_type: string; host?: string; port?: number; schema?: string; login?: string; password?: string; extra?: string }): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        try {
            const response = await this.send('/connections/test', { method: 'POST', body });
            const data = await this.readBody(response);
            if (response.status === 200) {
                result.result = data;
                result.isSuccessful = true;
            } else {
                ui.showApiErrorMessage('Test Connection Error', data);
                result.isSuccessful = false;
            }
        } catch (error) {
            ui.showErrorMessage('Test Connection Error', error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    // ─── Variables CRUD ───────────────────────────────────────────────────────

    public async getVariables(): Promise<MethodResult<any>> {
        return this.getAllPages('/variables', 'variables', {}, { errorTitle: 'Error fetching variables' });
    }

    public async createVariable(key: string, value: string, description?: string): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        try {
            const body: any = { key, value };
            if (description !== undefined) { body.description = description; }
            const response = await this.send('/variables', { method: 'POST', body });
            const data = await this.readBody(response);
            if (response.status === 201 || response.status === 200) {
                result.result = data;
                result.isSuccessful = true;
            } else {
                ui.showApiErrorMessage('Create Variable Error', data);
                result.isSuccessful = false;
            }
        } catch (error) {
            ui.showErrorMessage('Create Variable Error', error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    public async updateVariable(key: string, value: string, description?: string): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        try {
            const body: any = { key, value };
            if (description !== undefined) { body.description = description; }
            const response = await this.send(`/variables/${enc(key)}`, { method: 'PATCH', body });
            const data = await this.readBody(response);
            if (response.status === 200) {
                result.result = data;
                result.isSuccessful = true;
            } else {
                ui.showApiErrorMessage(`Update Variable Error (${key})`, data);
                result.isSuccessful = false;
            }
        } catch (error) {
            ui.showErrorMessage(`Update Variable Error (${key})`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    public async deleteVariable(key: string): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        try {
            const response = await this.send(`/variables/${enc(key)}`, { method: 'DELETE' });
            if (response.status === 204) {
                result.isSuccessful = true;
            } else {
                const data = await this.readBody(response);
                ui.showApiErrorMessage(`Delete Variable Error (${key})`, data);
                result.isSuccessful = false;
            }
        } catch (error) {
            ui.showErrorMessage(`Delete Variable Error (${key})`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    // ─── DAG Run: Clear & Retry ───────────────────────────────────────────────

    public async clearDagRun(dagId: string, dagRunId: string, dryRun: boolean = false): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        try {
            const response = await this.send(`/dags/${enc(dagId)}/dagRuns/${enc(dagRunId)}/clear`, { method: 'POST', body: { dry_run: dryRun } });
            const data = await this.readBody(response);
            if (response.status === 200) {
                result.result = data;
                result.isSuccessful = true;
            } else {
                ui.showApiErrorMessage(`Clear DAG Run Error (${dagId})`, data);
                result.isSuccessful = false;
            }
        } catch (error) {
            ui.showErrorMessage(`Clear DAG Run Error (${dagId})`, error as Error);
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }

    // ─── Other read-only endpoints ────────────────────────────────────────────

    public async getProviders(): Promise<MethodResult<any>> {
        // v1 /providers takes no paging parameters and returns everything.
        if (this.version === 'v1') { return this.genericGet('/providers'); }
        return this.getAllPages('/providers', 'providers', {}, { errorTitle: 'Error fetching providers' });
    }

    public async getConfig(): Promise<MethodResult<any>> {
        return this.genericGet('/config');
    }

    public async getPlugins(): Promise<MethodResult<any>> {
        return this.getAllPages('/plugins', 'plugins', {}, { errorTitle: 'Error fetching plugins' });
    }

    public async getHealth(): Promise<MethodResult<any>> {
        return this.genericGet(this.version === 'v1' ? '/health' : '/monitor/health');
    }

    private async genericGet(endpoint: string, silent: boolean = false): Promise<MethodResult<any>> {
        const result = new MethodResult<any>();
        try {
            const response = await this.send(endpoint);
            const data = await this.readBody(response);
            if (response.status === 200) {
                result.result = data;
                result.isSuccessful = true;
            } else {
                if (!silent) { ui.showApiErrorMessage(`Error fetching ${endpoint}`, data); }
                result.isSuccessful = false;
            }
        } catch (error) {
            if (!silent) { ui.showErrorMessage(`Error fetching ${endpoint}`, error as Error); }
            result.isSuccessful = false;
            result.error = error as Error;
        }
        return result;
    }
}
