import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type postgres from "postgres";

type SqlClient = ReturnType<typeof postgres>;
export type AdminQueryContext = Readonly<{ organizationId: string; projectId: string }>;
export type AdminResource =
  | "tasks"
  | "models"
  | "releases"
  | "pools"
  | "rollouts"
  | "workers"
  | "replicas"
  | "provider_operations"
  | "audit_events"
  | "regions"
  | "inventory"
  | "provider_syncs"
  | "aliases"
  | "policies"
  | "policy_previews"
  | "release_approvals"
  | "capacity_plans"
  | "api_keys"
  | "worker_endpoints"
  | "dispatch_attempts";
export type AdminListResource = Exclude<AdminResource, "tasks">;

export type AdminListResult = Readonly<{
  object: "list";
  data: readonly Record<string, unknown>[];
  has_more: boolean;
  next_after: string | null;
}>;

const tableByResource: Readonly<Record<Exclude<AdminResource, "tasks" | "regions" | "inventory">, string>> = {
  models: "models",
  releases: "model_releases",
  pools: "model_pools",
  rollouts: "model_rollouts",
  workers: "workers",
  replicas: "replicas",
  provider_operations: "provider_operations",
  provider_syncs: "provider_sync_requests",
  audit_events: "audit_events",
  aliases: "model_alias_versions",
  policies: "policy_versions",
  policy_previews: "policy_impact_previews",
  release_approvals: "release_approvals",
  capacity_plans: "capacity_plans",
  api_keys: "api_keys",
  worker_endpoints: "worker_endpoints",
  dispatch_attempts: "dispatch_attempts",
};

const unix = (value: unknown): number | null =>
  value instanceof Date || typeof value === "string" ? Math.floor(new Date(value).getTime() / 1000) : null;

const jsonRecord = (row: Record<string, unknown>): Record<string, unknown> => {
  const output = { ...row };
  for (const key of [
    "created_at",
    "updated_at",
    "completed_at",
    "expires_at",
    "last_heartbeat_at",
    "last_observed_at",
    "observed_at",
    "started_at",
    "paused_at",
    "rollback_requested_at",
    "revoked_at",
    "last_used_at",
    "requested_at",
  ]) {
    if (key in output) output[key] = output[key] === null ? null : unix(output[key]);
  }
  return output;
};

export class AdminQueryService {
  private readonly cursorKey: Buffer;

  constructor(
    private readonly sql: SqlClient,
    cursorSigningKey: string,
  ) {
    this.cursorKey = createHash("sha256").update(`astra-admin-cursor-v1:${cursorSigningKey}`).digest();
  }

  private encodeCursor(resource: AdminResource, context: AdminQueryContext, createdAt: string, id: string): string {
    const body = Buffer.from(
      JSON.stringify({ resource, project_id: context.projectId, created_at: createdAt, id }),
    ).toString("base64url");
    return `${body}.${createHmac("sha256", this.cursorKey).update(body).digest("base64url")}`;
  }

  private decodeCursor(
    cursor: string,
    resource: AdminResource,
    context: AdminQueryContext,
  ): Readonly<{ createdAt: string; id: string }> {
    const [body, signature] = cursor.split(".");
    if (!body || !signature) throw new Error("invalid_cursor");
    const expected = createHmac("sha256", this.cursorKey).update(body).digest();
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error("invalid_cursor");
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>;
    } catch {
      throw new Error("invalid_cursor");
    }
    if (
      payload.resource !== resource ||
      payload.project_id !== context.projectId ||
      typeof payload.created_at !== "string" ||
      Number.isNaN(Date.parse(payload.created_at)) ||
      typeof payload.id !== "string"
    ) {
      throw new Error("invalid_cursor");
    }
    return { createdAt: payload.created_at, id: payload.id };
  }

  async list(
    context: AdminQueryContext,
    resource: AdminListResource,
    input: Readonly<{ limit: number; after?: string }>,
  ): Promise<AdminListResult> {
    const cursor = input.after ? this.decodeCursor(input.after, resource, context) : undefined;
    const limit = Math.min(Math.max(input.limit, 1), 200);
    let rows: readonly Record<string, unknown>[];
    if (resource === "api_keys") {
      rows = await this.sql`SELECT k.id, k.name, k.key_prefix, k.key_last_four, k.scopes, k.status,
          k.expires_at, k.revoked_at, k.last_used_at, k.created_at, k.updated_at
        FROM api_keys k
        JOIN api_key_project_grants g ON g.api_key_id=k.id
        WHERE k.organization_id=${context.organizationId} AND g.project_id=${context.projectId}
          AND (${cursor?.createdAt ?? null}::timestamptz IS NULL OR (k.created_at, k.id) < (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? ""}))
        ORDER BY k.created_at DESC, k.id DESC LIMIT ${limit + 1}`;
    } else if (resource === "regions") {
      rows = await this.sql`SELECT * FROM provider_regions
        WHERE (${cursor?.createdAt ?? null}::timestamptz IS NULL OR (created_at, id) < (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? ""}))
        ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`;
    } else if (resource === "inventory") {
      rows = await this.sql`SELECT i.*, r.name AS region_name, r.status AS region_status
        FROM provider_inventory i JOIN provider_regions r ON r.id=i.region_id
        WHERE (${cursor?.createdAt ?? null}::timestamptz IS NULL OR (i.created_at, i.id) < (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? ""}))
        ORDER BY i.created_at DESC, i.id DESC LIMIT ${limit + 1}`;
    } else if (resource === "audit_events") {
      rows = await this.sql`SELECT id, actor_type, actor_id, organization_id, project_id, action,
          resource_type, resource_id, outcome, reason_code, source_ip, user_agent,
          request_id, trace_id, purpose, details, created_at
        FROM audit_events
        WHERE organization_id=${context.organizationId} AND project_id=${context.projectId}
          AND (${cursor?.createdAt ?? null}::timestamptz IS NULL OR (created_at, id) < (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? ""}))
        ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`;
    } else if (resource === "pools") {
      rows = await this.sql`SELECT p.*, d.release_id AS current_release_id,
          d.image_digest AS current_image_digest, d.accept_new_tasks AS current_accept_new_tasks,
          d.accept_existing_tasks AS current_accept_existing_tasks, d.version AS deployment_version,
          r.alias AS current_model_alias, r.model_id AS current_model_id,
          (SELECT count(*)::int FROM replicas rp WHERE rp.pool_id=p.id AND rp.desired_state<>'terminated') AS replica_count,
          (SELECT count(*)::int FROM replicas rp WHERE rp.pool_id=p.id AND rp.observed_state IN ('ready','busy')) AS ready_replica_count
        FROM model_pools p LEFT JOIN pool_deployments d ON d.pool_id=p.id
        LEFT JOIN model_releases r ON r.id=d.release_id
        WHERE p.project_id=${context.projectId}
          AND (${cursor?.createdAt ?? null}::timestamptz IS NULL OR (p.created_at, p.id) < (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? ""}))
        ORDER BY p.created_at DESC, p.id DESC LIMIT ${limit + 1}`;
    } else if (resource === "worker_endpoints") {
      rows = await this.sql`SELECT e.*, r.pool_id, r.release_id, r.provider, p.project_id,
          a.id AS current_attempt_id, a.status AS current_attempt_status
        FROM worker_endpoints e JOIN replicas r ON r.id=e.replica_id JOIN model_pools p ON p.id=r.pool_id
        LEFT JOIN attempts a ON a.replica_id=r.id AND a.status IN ('reserved','leased','running','unknown')
        WHERE p.project_id=${context.projectId}
          AND (${cursor?.createdAt ?? null}::timestamptz IS NULL OR (e.created_at, e.id) < (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? ""}))
        ORDER BY e.created_at DESC, e.id DESC LIMIT ${limit + 1}`;
    } else if (resource === "dispatch_attempts") {
      rows = await this.sql`SELECT d.*, a.task_id, a.replica_id, r.pool_id, p.project_id
        FROM dispatch_attempts d JOIN attempts a ON a.id=d.attempt_id
        JOIN replicas r ON r.id=a.replica_id JOIN model_pools p ON p.id=r.pool_id
        WHERE p.project_id=${context.projectId}
          AND (${cursor?.createdAt ?? null}::timestamptz IS NULL OR (d.created_at, d.id) < (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? ""}))
        ORDER BY d.created_at DESC, d.id DESC LIMIT ${limit + 1}`;
    } else if (
      [
        "models",
        "releases",
        "pools",
        "provider_operations",
        "aliases",
        "policies",
        "policy_previews",
        "release_approvals",
        "capacity_plans",
        "provider_syncs",
      ].includes(resource)
    ) {
      const table = tableByResource[resource];
      rows = (await this.sql.unsafe(
        `SELECT * FROM ${table}
         WHERE project_id=$1
           AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3))
         ORDER BY created_at DESC, id DESC LIMIT $4`,
        [context.projectId, cursor?.createdAt ?? null, cursor?.id ?? "", limit + 1],
      )) as readonly Record<string, unknown>[];
    } else if (resource === "rollouts") {
      rows = await this.sql`SELECT r.* FROM model_rollouts r JOIN model_pools p ON p.id=r.pool_id
        WHERE p.project_id=${context.projectId}
          AND (${cursor?.createdAt ?? null}::timestamptz IS NULL OR (r.created_at, r.id) < (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? ""}))
        ORDER BY r.created_at DESC, r.id DESC LIMIT ${limit + 1}`;
    } else if (resource === "replicas") {
      rows = await this.sql`SELECT r.*, p.project_id, p.id AS pool_id, p.execution_mode,
          mr.model_id, mr.alias AS model_alias, mr.source_image, mr.image_digest AS release_image_digest,
          w.id AS worker_id, w.status AS worker_status, w.last_heartbeat_at,
          (r.observed_state IN ('ready','busy') AND w.status IN ('ready','busy')) AS ready,
          CASE WHEN r.observed_state IN ('failed','unknown') OR w.status IN ('unknown','offline') THEN 'unhealthy'
               WHEN r.observed_state='draining' OR w.status IN ('draining','drained') THEN 'draining'
               WHEN r.observed_state IN ('ready','busy') AND w.status IN ('ready','busy') THEN 'healthy'
               ELSE 'starting' END AS health_status,
          po.id AS provider_operation_id, po.operation_type AS provider_operation_type,
          po.status AS provider_operation_status, po.provider_resource_id AS operation_provider_resource_id
        FROM replicas r JOIN model_pools p ON p.id=r.pool_id
        LEFT JOIN model_releases mr ON mr.id=r.release_id
        LEFT JOIN workers w ON w.replica_id=r.id
        LEFT JOIN LATERAL (SELECT id, operation_type, status, provider_resource_id FROM provider_operations
          WHERE resource_type='replica' AND resource_id=r.id ORDER BY created_at DESC, id DESC LIMIT 1) po ON true
        WHERE p.project_id=${context.projectId}
          AND (${cursor?.createdAt ?? null}::timestamptz IS NULL OR (r.created_at, r.id) < (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? ""}))
        ORDER BY r.created_at DESC, r.id DESC LIMIT ${limit + 1}`;
    } else {
      rows = await this.sql`SELECT w.*, r.pool_id, r.provider, r.region_id, r.gpu_sku, r.gpu_count,
          r.image_digest, r.observed_state AS replica_observed_state, p.project_id,
          mr.model_id, mr.alias AS model_alias, mr.source_image,
          (r.observed_state IN ('ready','busy') AND w.status IN ('ready','busy')) AS ready,
          CASE WHEN r.observed_state IN ('failed','unknown') OR w.status IN ('unknown','offline') THEN 'unhealthy'
               WHEN r.observed_state='draining' OR w.status IN ('draining','drained') THEN 'draining'
               WHEN r.observed_state IN ('ready','busy') AND w.status IN ('ready','busy') THEN 'healthy'
               ELSE 'starting' END AS health_status,
          po.id AS provider_operation_id, po.status AS provider_operation_status
        FROM workers w
        JOIN replicas r ON r.id=w.replica_id JOIN model_pools p ON p.id=r.pool_id
        LEFT JOIN model_releases mr ON mr.id=w.release_id
        LEFT JOIN LATERAL (SELECT id, status FROM provider_operations
          WHERE resource_type='replica' AND resource_id=r.id ORDER BY created_at DESC, id DESC LIMIT 1) po ON true
        WHERE p.project_id=${context.projectId}
          AND (${cursor?.createdAt ?? null}::timestamptz IS NULL OR (w.created_at, w.id) < (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? ""}))
        ORDER BY w.created_at DESC, w.id DESC LIMIT ${limit + 1}`;
    }
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).map(jsonRecord);
    const last = page.at(-1);
    return {
      object: "list",
      data: page,
      has_more: hasMore,
      next_after:
        hasMore && last && typeof last.id === "string"
          ? this.encodeCursor(
              resource,
              context,
              new Date(rows[Math.min(limit, rows.length) - 1]?.created_at as Date | string).toISOString(),
              last.id,
            )
          : null,
    };
  }

  async listTasks(
    context: AdminQueryContext,
    input: Readonly<{ limit: number; after?: string }>,
  ): Promise<AdminListResult> {
    const cursor = input.after ? this.decodeCursor(input.after, "tasks", context) : undefined;
    const limit = Math.min(Math.max(input.limit, 1), 200);
    const rows = (await this.sql`SELECT t.id, t.project_id, t.type, t.operation, t.status, t.priority,
        t.model_release_id, r.alias AS model, t.progress, t.error, t.version,
        t.created_at, t.updated_at, t.completed_at, t.expires_at
      FROM tasks t JOIN model_releases r ON r.id=t.model_release_id
      WHERE t.project_id=${context.projectId}
        AND (${cursor?.createdAt ?? null}::timestamptz IS NULL OR (t.created_at, t.id) < (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? ""}))
      ORDER BY t.created_at DESC, t.id DESC LIMIT ${limit + 1}`) as readonly Record<string, unknown>[];
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).map(jsonRecord);
    const lastRow = rows[Math.min(limit, rows.length) - 1];
    return {
      object: "list",
      data: page,
      has_more: hasMore,
      next_after:
        hasMore && lastRow
          ? this.encodeCursor(
              "tasks",
              context,
              new Date(lastRow.created_at as Date | string).toISOString(),
              String(lastRow.id),
            )
          : null,
    };
  }

  async taskDetail(context: AdminQueryContext, taskId: string): Promise<Record<string, unknown> | undefined> {
    const rows = await this.sql`SELECT t.id, t.project_id, t.type, t.operation, t.status, t.priority,
        t.model_release_id, r.alias AS model, t.request_hash, t.progress, t.output, t.error,
        t.version, t.created_at, t.updated_at, t.completed_at, t.expires_at
      FROM tasks t JOIN model_releases r ON r.id=t.model_release_id
      WHERE t.id=${taskId} AND t.project_id=${context.projectId}`;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const [events, attempts, files] = await Promise.all([
      this.sql`SELECT id, from_status, to_status, reason, version, created_at
        FROM task_state_events WHERE task_id=${taskId} ORDER BY created_at, id`,
      this.sql`SELECT a.id, a.release_id, a.status, a.error, a.attempt_no, a.pool_id,
          a.replica_id, a.slot_index, a.decision_id, a.task_version_at_assignment,
          a.reservation_expires_at, a.created_at, a.updated_at, a.started_at, a.completed_at,
          l.id AS lease_id, l.worker_id, l.expires_at AS lease_expires_at, l.version AS lease_version,
          l.status AS lease_status, l.heartbeat_at AS lease_heartbeat_at,
          d.replica_version, d.policy_version, d.reason AS scheduling_reason,
          d.input_snapshot AS scheduling_snapshot, d.decided_at
        FROM attempts a LEFT JOIN leases l ON l.attempt_id=a.id
        LEFT JOIN scheduling_decisions d ON d.id=a.decision_id
        WHERE a.task_id=${taskId} ORDER BY a.created_at, a.id`,
      this.sql`SELECT tf.direction, tf.role, tf.ordinal, f.id AS file_id, f.content_type,
          f.size_bytes, f.sha256, f.status, f.expires_at
        FROM task_files tf JOIN files f ON f.id=tf.file_id
        WHERE tf.task_id=${taskId} ORDER BY tf.direction, tf.ordinal`,
    ]);
    return {
      ...jsonRecord(row),
      timeline: events.map((event) => jsonRecord(event as Record<string, unknown>)),
      attempts: attempts.map((attempt) => {
        const result = jsonRecord(attempt as Record<string, unknown>);
        if ("lease_expires_at" in result)
          result.lease_expires_at = result.lease_expires_at ? unix(result.lease_expires_at) : null;
        if ("reservation_expires_at" in result)
          result.reservation_expires_at = result.reservation_expires_at ? unix(result.reservation_expires_at) : null;
        if ("lease_heartbeat_at" in result)
          result.lease_heartbeat_at = result.lease_heartbeat_at ? unix(result.lease_heartbeat_at) : null;
        if ("decided_at" in result) result.decided_at = result.decided_at ? unix(result.decided_at) : null;
        return result;
      }),
      files: files.map((file) => jsonRecord(file as Record<string, unknown>)),
    };
  }

  async rolloutDetail(context: AdminQueryContext, rolloutId: string): Promise<Record<string, unknown> | undefined> {
    const rows = await this.sql`SELECT * FROM model_rollouts
      WHERE id=${rolloutId} AND project_id=${context.projectId}`;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const [steps, events, replicas, operations] = await Promise.all([
      this.sql`SELECT * FROM rollout_steps WHERE rollout_id=${rolloutId} ORDER BY ordinal, id`,
      this.sql`SELECT id, rollout_version, event_type, actor_type, actor_id, reason, details, created_at
        FROM rollout_events WHERE rollout_id=${rolloutId} ORDER BY created_at, id`,
      this.sql`SELECT id, release_id, provider_resource_id, image_digest, desired_state, observed_state,
          rollout_reserved, version, last_observed_at, created_at, updated_at
        FROM replicas WHERE rollout_id=${rolloutId} ORDER BY created_at, id`,
      this.sql`SELECT po.* FROM provider_operations po
        WHERE po.resource_type='replica' AND po.resource_id IN (
          SELECT id FROM replicas WHERE rollout_id=${rolloutId}
        ) ORDER BY po.created_at, po.id`,
    ]);
    return {
      ...jsonRecord(row),
      steps: steps.map((item) => jsonRecord(item as Record<string, unknown>)),
      timeline: events.map((item) => jsonRecord(item as Record<string, unknown>)),
      replicas: replicas.map((item) => jsonRecord(item as Record<string, unknown>)),
      provider_operations: operations.map((item) => jsonRecord(item as Record<string, unknown>)),
    };
  }

  async costSummary(context: AdminQueryContext): Promise<Record<string, unknown>> {
    const rows = await this.sql`SELECT metric, COALESCE(sum(quantity), 0)::bigint AS quantity,
        max(currency) AS currency FROM usage_ledger
      WHERE organization_id=${context.organizationId} AND project_id=${context.projectId}
        AND occurred_at >= date_trunc('day', now())
      GROUP BY metric ORDER BY metric`;
    return {
      object: "cost.summary",
      project_id: context.projectId,
      period_start: Math.floor(new Date().setUTCHours(0, 0, 0, 0) / 1000),
      metrics: rows.map((row) => ({
        metric: String(row.metric),
        quantity: Number(row.quantity),
        currency: row.currency === null ? null : String(row.currency),
      })),
    };
  }
}
