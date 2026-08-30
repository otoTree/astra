import { createHash } from "node:crypto";
import type postgres from "postgres";

type SqlClient = ReturnType<typeof postgres>;
export type DirectEndpoint = Readonly<{
  id: string;
  replica_id: string;
  provider_resource_id: string;
  base_url: string;
  port: number;
  generation: number;
  status: string;
}>;

export type DirectOutput = Readonly<{
  filename: string;
  contentType: "video/mp4" | "video/quicktime";
  sizeBytes: number;
  sha256: string;
  media: Record<string, unknown>;
  objectKey: string;
}>;

export class DirectDispatchRepository {
  constructor(
    private readonly sql: SqlClient,
    private readonly now: () => Date = () => new Date(),
    private readonly createId: (prefix: string) => string = (prefix) => `${prefix}_${Bun.randomUUIDv7()}`,
  ) {}

  async claimReserved(attemptId: string, endpointId: string, requestHash: string): Promise<Readonly<{
    attemptId: string;
    taskId: string;
    executionKey: string;
    leaseId: string;
    leaseVersion: number;
    endpoint: DirectEndpoint;
  }> | undefined> {
    if (!/^[0-9a-f]{64}$/.test(requestHash)) throw new Error("invalid_request_hash");
    const now = this.now();
    return this.sql.begin(async (tx) => {
      const rows = await tx`SELECT a.id, a.task_id, a.execution_key, a.status, a.release_id,
          l.id AS lease_id, l.version AS lease_version, l.status AS lease_status,
          e.id AS endpoint_id, e.replica_id, e.provider_resource_id, e.base_url, e.port,
          e.generation, e.status AS endpoint_status
        FROM attempts a JOIN leases l ON l.attempt_id=a.id
        JOIN worker_endpoints e ON e.id=${endpointId}
        WHERE a.id=${attemptId} FOR UPDATE OF a, l, e`;
      const row = rows[0];
      if (!row) return undefined;
      if (String(row.status) !== "reserved" || String(row.lease_status) !== "reserved") return undefined;
      if (String(row.endpoint_status) !== "active" || Number(row.port) !== 8188) return undefined;
      const lease = await tx`UPDATE leases SET status='active', version=version+1,
          heartbeat_at=${now.toISOString()}, updated_at=${now.toISOString()}
        WHERE id=${String(row.lease_id)} AND version=${Number(row.lease_version)} AND status='reserved'
        RETURNING version`;
      if (!lease[0]) return undefined;
      const request = await tx`INSERT INTO dispatch_attempts (
          id, attempt_id, execution_key, endpoint_id, endpoint_generation, request_hash,
          status, retry_count, created_at, updated_at
        ) VALUES (
          ${this.createId("dispatch")}, ${attemptId}, ${String(row.execution_key)}, ${endpointId},
          ${Number(row.generation)}, ${requestHash}, 'pending', 0, ${now.toISOString()}, ${now.toISOString()}
        ) ON CONFLICT (attempt_id) DO UPDATE SET endpoint_id=EXCLUDED.endpoint_id,
          endpoint_generation=EXCLUDED.endpoint_generation, request_hash=EXCLUDED.request_hash,
          updated_at=EXCLUDED.updated_at RETURNING id`;
      await tx`UPDATE attempts SET status='leased', started_at=COALESCE(started_at, ${now.toISOString()}),
        updated_at=${now.toISOString()} WHERE id=${attemptId} AND status='reserved'`;
      if (!request[0]) return undefined;
      return {
        attemptId,
        taskId: String(row.task_id),
        executionKey: String(row.execution_key),
        leaseId: String(row.lease_id),
        leaseVersion: Number(lease[0].version),
        endpoint: {
          id: String(row.endpoint_id),
          replica_id: String(row.replica_id),
          provider_resource_id: String(row.provider_resource_id),
          base_url: String(row.base_url),
          port: Number(row.port),
          generation: Number(row.generation),
          status: String(row.endpoint_status),
        },
      };
    });
  }

  async updateDispatch(
    attemptId: string,
    patch: Readonly<{
      status: string;
      remotePromptId?: string;
      error?: Readonly<Record<string, unknown>>;
      incrementRetry?: boolean;
      submittedAt?: Date;
      lastPolledAt?: Date;
      completedAt?: Date;
    }>,
  ): Promise<void> {
    const now = this.now();
    await this.sql`
      UPDATE dispatch_attempts SET status=${patch.status},
        remote_prompt_id=COALESCE(${patch.remotePromptId ?? null}, remote_prompt_id),
        last_error=COALESCE(${patch.error ? JSON.stringify(patch.error) : null}, last_error),
        retry_count=retry_count + ${patch.incrementRetry ? 1 : 0},
        submitted_at=COALESCE(${patch.submittedAt?.toISOString() ?? null}, submitted_at),
        last_polled_at=COALESCE(${patch.lastPolledAt?.toISOString() ?? null}, last_polled_at),
        completed_at=COALESCE(${patch.completedAt?.toISOString() ?? null}, completed_at),
        updated_at=${now.toISOString()} WHERE attempt_id=${attemptId}`;
  }

  async completeDirect(attemptId: string, outputs: readonly DirectOutput[], usage: Record<string, number> = {}): Promise<void> {
    if (outputs.length === 0) throw new Error("direct_outputs_required");
    const timestamp = this.now();
    await this.sql.begin(async (tx) => {
      const rows = await tx`SELECT a.id, a.task_id, a.execution_key, a.status, a.output_manifest,
          a.replica_id, a.release_id, a.pool_id, a.task_version_at_assignment, l.id AS lease_id,
          l.version AS lease_version, l.status AS lease_status, t.version AS task_version,
          t.status AS task_status, t.project_id, p.organization_id
        FROM attempts a JOIN leases l ON l.attempt_id=a.id JOIN tasks t ON t.id=a.task_id
        JOIN projects p ON p.id=t.project_id WHERE a.id=${attemptId} FOR UPDATE OF a,l,t`;
      const current = rows[0] as Record<string, unknown> | undefined;
      if (!current) throw new Error("attempt_not_found");
      if (["completed", "failed", "canceled"].includes(String(current.status))) return;
      if (String(current.lease_status) !== "active") throw new Error("lease_not_active");
      const manifest = {
        execution_id: String(current.execution_key),
        status: "completed" as const,
        outputs: outputs.map((output) => ({
          role: "generated_video",
          path: `/work/tasks/${attemptId}/outputs/${output.filename}`,
          content_type: output.contentType,
          sha256: output.sha256,
          size_bytes: output.sizeBytes,
          media: output.media,
          provenance: { producer: "model_app" as const, transformations: [] },
        })),
        usage,
      };
      const fileIds: string[] = [];
      for (const [index, output] of outputs.entries()) {
        const fileId = this.createId("file");
        fileIds.push(fileId);
        await tx`INSERT INTO files (id, project_id, filename, purpose, content_type, size_bytes, sha256, object_key,
            status, media, created_at, updated_at, expires_at)
          VALUES (${fileId}, ${String(current.project_id)}, ${output.filename}, 'generation_output', ${output.contentType},
            ${output.sizeBytes}, ${output.sha256}, ${output.objectKey}, 'available', ${JSON.stringify(output.media)},
            ${timestamp.toISOString()}, ${timestamp.toISOString()}, ${new Date(timestamp.getTime() + 86400000).toISOString()})`;
        await tx`INSERT INTO attempt_output_files (attempt_id, output_index, file_id, role, content_type, size_bytes,
            sha256, media, provenance, status, created_at, committed_at)
          VALUES (${attemptId}, ${index}, ${fileId}, 'generated_video', ${output.contentType}, ${output.sizeBytes},
            ${output.sha256}, ${JSON.stringify(output.media)}, ${JSON.stringify({ producer: "model_app", transformations: [] })},
            'committed', ${timestamp.toISOString()}, ${timestamp.toISOString()})`;
        await tx`INSERT INTO task_files (id, task_id, file_id, direction, role, ordinal)
          VALUES (${this.createId("taskfile")}, ${String(current.task_id)}, ${fileId}, 'output', 'generated_video', ${index})`;
      }
      await tx`UPDATE attempts SET status='completed', outputs_status='committed', output_manifest=${JSON.stringify(manifest)},
          usage=${JSON.stringify(usage)}, progress=100, completed_at=${timestamp.toISOString()}, updated_at=${timestamp.toISOString()}
        WHERE id=${attemptId} AND status NOT IN ('completed','failed','canceled')`;
      const taskRows = await tx`UPDATE tasks SET status='completed', progress=100,
          output=${JSON.stringify({ file_ids: fileIds, manifest })}, version=version+1,
          completed_at=${timestamp.toISOString()}, updated_at=${timestamp.toISOString()}
        WHERE id=${String(current.task_id)} AND version=${Number(current.task_version)} RETURNING version`;
      if (!taskRows[0]) throw new Error("task_completion_cas_conflict");
      await tx`UPDATE leases SET status='released', version=version+1, updated_at=${timestamp.toISOString()}
        WHERE id=${String(current.lease_id)} AND version=${Number(current.lease_version)} AND status='active'`;
      await tx`UPDATE admission_reservations SET status='released', release_reason='task_completed', released_at=${timestamp.toISOString()}
        WHERE resource_type='task' AND resource_id=${String(current.task_id)} AND status='held'`;
      await tx`INSERT INTO task_state_events (id, task_id, from_status, to_status, reason, version, created_at)
        VALUES (${this.createId("evt")}, ${String(current.task_id)}, ${String(current.task_status)}, 'completed', 'direct_comfyui_completed',
          ${Number(taskRows[0].version)}, ${timestamp.toISOString()})`;
    });
  }

  /** Close a direct attempt when the remote request fails before completion. */
  async failDirect(attemptId: string, error: Readonly<{ code: string; message?: string }>): Promise<void> {
    const timestamp = this.now();
    await this.sql.begin(async (tx) => {
      const rows = await tx`SELECT a.id, a.task_id, a.status, a.execution_key, l.id AS lease_id,
          l.version AS lease_version, l.status AS lease_status, t.status AS task_status,
          t.version AS task_version
        FROM attempts a JOIN leases l ON l.attempt_id=a.id JOIN tasks t ON t.id=a.task_id
        WHERE a.id=${attemptId} FOR UPDATE OF a,l,t`;
      const current = rows[0] as Record<string, unknown> | undefined;
      if (!current || ["completed", "failed", "canceled"].includes(String(current.status))) return;
      const taskStatus = String(current.task_status);
      const canceled = taskStatus === "canceling" || taskStatus === "canceled";
      const attemptStatus = canceled ? "canceled" : "failed";
      await tx`UPDATE attempts SET status=${attemptStatus}, error=${JSON.stringify({ code: error.code, message: error.message ?? error.code })},
          failure_code=${error.code}, completed_at=${timestamp.toISOString()}, updated_at=${timestamp.toISOString()}
        WHERE id=${attemptId} AND status NOT IN ('completed','failed','canceled')`;
      await tx`UPDATE leases SET status=${canceled ? "canceled" : "released"}, version=version+1,
          updated_at=${timestamp.toISOString()} WHERE id=${String(current.lease_id)}
          AND version=${Number(current.lease_version)} AND status IN ('reserved','active')`;
      if (!canceled) {
        await tx`UPDATE tasks SET status='failed', error=${JSON.stringify({ code: error.code, message: error.message ?? error.code })},
            version=version+1, completed_at=${timestamp.toISOString()}, updated_at=${timestamp.toISOString()}
          WHERE id=${String(current.task_id)} AND version=${Number(current.task_version)} AND status NOT IN ('completed','failed','canceled')`;
      }
      await tx`UPDATE admission_reservations SET status='released', release_reason=${canceled ? "task_canceled" : "direct_dispatch_failed"},
          released_at=${timestamp.toISOString()} WHERE resource_type='task' AND resource_id=${String(current.task_id)} AND status='held'`;
    });
  }

  async endpointForReplica(replicaId: string, port = 8188): Promise<DirectEndpoint | undefined> {
    const rows = await this.sql`SELECT id, replica_id, provider_resource_id, base_url, port, generation, status
      FROM worker_endpoints WHERE replica_id=${replicaId} AND port=${port} AND status IN ('active','degraded')
      ORDER BY generation DESC LIMIT 1`;
    const row = rows[0];
    return row
      ? {
          id: String(row.id),
          replica_id: String(row.replica_id),
          provider_resource_id: String(row.provider_resource_id),
          base_url: String(row.base_url),
          port: Number(row.port),
          generation: Number(row.generation),
          status: String(row.status),
        }
      : undefined;
  }

  async recordEndpointProbe(endpointId: string, success: boolean): Promise<void> {
    const now = this.now();
    await this.sql`UPDATE worker_endpoints SET status=${success ? "active" : "degraded"},
      last_probe_at=${now.toISOString()}, last_success_at=${success ? now.toISOString() : null},
      consecutive_failures=CASE WHEN ${success} THEN 0 ELSE consecutive_failures+1 END,
      updated_at=${now.toISOString()} WHERE id=${endpointId}`;
  }

  static requestHash(request: unknown): string {
    const canonicalize = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(canonicalize);
      // Never expand media bytes into a JSON object. Direct dispatch inputs can
      // contain tens of megabytes of Uint8Array data; hashing the digest keeps
      // claimReserved below the lease window while preserving idempotency.
      if (value instanceof Uint8Array) {
        return { __bytes_sha256: createHash("sha256").update(value).digest("hex"), length: value.byteLength };
      }
      if (value && typeof value === "object")
        return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonicalize(item)]));
      return value;
    };
    return createHash("sha256").update(JSON.stringify(canonicalize(request))).digest("hex");
  }
}
