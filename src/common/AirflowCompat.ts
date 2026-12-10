// Helpers that read fields whose names differ between Airflow REST API v1 (Airflow 2) and v2 (Airflow 3).

/**
 * Date a run is "for". Airflow 3 renamed execution_date to logical_date, which can be null
 * for manually triggered runs; run_after is always set there.
 */
export function runDateOf(run: any): string {
    return run?.logical_date ?? run?.execution_date ?? run?.run_after ?? run?.start_date ?? '';
}

/** Airflow 3 replaced is_active with is_stale (inverted). */
export function isDagActive(dag: any): boolean {
    if (typeof dag?.is_active === 'boolean') { return dag.is_active; }
    if (typeof dag?.is_stale === 'boolean') { return !dag.is_stale; }
    return true;
}
