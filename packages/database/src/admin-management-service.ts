import { createHash, createHmac, randomBytes } from "node:crypto";
import type postgres from "postgres";
import type { RequestCipher } from "./request-cipher.ts";

type SqlClient = ReturnType<typeof postgres>;
type TransactionClient = postgres.TransactionSql;
type Sql = SqlClient | TransactionClient;
type PoolGpuTargetInput = Readonly<{ provider: string; region_id: string; gpu_sku: string; gpu_count?: number }>;
type PoolGpuTarget = Readonly<{ provider: string; region_id: string; gpu_sku: string; gpu_count: number }>;

export type ManagementActor = Readonly<{
  actorId: string;
  sessionId: string;
  organizationId: string;
  projectId: string;
}>;

export type ManagementRequest = Readonly<{
  requestId: string;
  sourceIp?: string;
  userAgent?: string;
  traceId?: string;
}>;

export type ResolvedOciImage = Readonly<{
  sourceImage: string;
  digest: string;
  mediaType: string;
  configDigest: string;
  manifestSizeBytes: number;
  releaseMetadata?: Readonly<{
    workflowHash: string;
    manifest: Record<string, unknown>;
  }>;
}>;

export interface OciImageResolver {
  resolve(sourceImage: string): Promise<ResolvedOciImage>;
}

export class AdminManagementError extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 404 | 409 | 422 | 503,
    readonly retryable = false,
  ) {
    super(code);
  }
}

type MutationResult = Readonly<{ status: number; body: Record<string, unknown> }>;

type RolloutStrategy = Readonly<{
  max_surge: number;
  max_unavailable: number;
  batch_size: number;
  readiness_timeout_seconds: number;
  readiness_stability_seconds: number;
  progress_deadline_seconds: number;
  pause_on_failure: boolean;
  maximum_failure_rate_basis_points: number;
  maximum_duration_regression_basis_points: number;
  maximum_extra_cost_minor: number;
  currency: string;
  rollback_retention_seconds: number;
}>;

const canonical = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(",")}}`;
};
const hash = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");
const releaseManifestForModel = (
  modality: "video" | "image",
  sourceManifest: Record<string, unknown> | undefined,
  environment: Record<string, string>,
  remotePorts: number[] | undefined,
): Record<string, unknown> =>
  sourceManifest
    ? {
        ...sourceManifest,
        ...(Object.keys(environment).length > 0 ? { runtime_environment: environment } : {}),
        ...(remotePorts ? { remote_ports: remotePorts } : {}),
      }
    : {
        worker_contract_version: "v1",
        modalities: [modality],
        operations: ["generation", "edit"],
        capabilities: {},
        parameter_schema: {},
        output_contract: {},
        resource_requirements: { gpu_skus: [], gpu_memory_bytes: null, concurrency: 16 },
        components: [],
        weights: [],
        capability_source: "runtime_probe",
        ...(Object.keys(environment).length > 0 ? { runtime_environment: environment } : {}),
        ...(remotePorts ? { remote_ports: remotePorts } : {}),
      };

const directH3Capabilities = {
  fps: [24],
  durations: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  audio_modes: ["native", "none", "reference"],
  input_roles: ["reference_image", "first_frame", "last_frame", "reference_video", "source_video", "reference_audio", "reference_video_audio", "source_audio"],
  input_types: ["image", "video", "audio"],
  resolutions: ["0.2mp", "0.3mp", "0.4mp", "0.5mp", "0.6mp", "0.7mp", "0.8mp", "0.9mp", "0.98mp", "1.0mp", "1mp"],
  aspect_ratios: ["16:9"],
  resolution_matrix: {
    "16:9/0.2mp": { width: 608, height: 352 },
    "16:9/0.3mp": { width: 736, height: 416 },
    "16:9/0.4mp": { width: 864, height: 480 },
    "16:9/0.5mp": { width: 960, height: 544 },
    "16:9/0.6mp": { width: 1056, height: 608 },
    "16:9/0.7mp": { width: 1152, height: 640 },
    "16:9/0.8mp": { width: 1216, height: 672 },
    "16:9/0.9mp": { width: 1280, height: 736 },
    "16:9/0.98mp": { width: 1344, height: 768 },
    "16:9/1.0mp": { width: 1376, height: 768 },
    // Compatibility alias retained for clients that used the old direct H3 profile.
    "16:9/1mp": { width: 1280, height: 720 },
  },
};

const directRuntimeCapabilities = (manifest: unknown, profile: unknown): Record<string, unknown> => {
  const source = manifest && typeof manifest === "object" && !Array.isArray(manifest)
    ? (manifest as Record<string, unknown>)
    : {};
  const existing = source.capabilities && typeof source.capabilities === "object" && !Array.isArray(source.capabilities)
    ? (source.capabilities as Record<string, unknown>)
    : {};
  return {
    ...source,
    capability_source: "direct_comfyui_probe",
    workflow_profile: typeof profile === "string" ? profile : "minimax-h3-ref2va",
    capabilities: {
      ...existing,
      ...directH3Capabilities,
      resolution_matrix: {
        ...(existing.resolution_matrix && typeof existing.resolution_matrix === "object" && !Array.isArray(existing.resolution_matrix)
          ? existing.resolution_matrix
          : {}),
        ...directH3Capabilities.resolution_matrix,
      },
    },
  };
};
const id = (prefix: string): string => `${prefix}_${Bun.randomUUIDv7()}`;
const unix = (value: Date | string): number => Math.floor(new Date(value).getTime() / 1000);
const publicApiScopes = new Set([
  "generations:create",
  "tasks:read",
  "tasks:cancel",
  "tasks:read_sensitive",
  "files:write",
  "files:read",
  "models:read",
]);

const apiKeyView = (row: Record<string, unknown>): Record<string, unknown> => ({
  id: String(row.id),
  object: "api_key",
  name: String(row.name),
  key_prefix: String(row.key_prefix),
  key_last_four: String(row.key_last_four),
  scopes: Array.isArray(row.scopes) ? row.scopes.map(String) : [],
  status: String(row.status),
  expires_at: row.expires_at ? unix(row.expires_at as Date | string) : null,
  revoked_at: row.revoked_at ? unix(row.revoked_at as Date | string) : null,
  last_used_at: row.last_used_at ? unix(row.last_used_at as Date | string) : null,
  created_at: unix(row.created_at as Date | string),
  updated_at: unix(row.updated_at as Date | string),
});

export class AdminManagementService {
  private readonly auditKey: Buffer;

  constructor(
    private readonly sql: SqlClient,
    private readonly imageResolver: OciImageResolver,
    auditSigningKey: string,
    private readonly now: () => Date = () => new Date(),
    private readonly credentialCipher?: RequestCipher,
  ) {
    this.auditKey = createHash("sha256").update(`astra-admin-audit-v1:${auditSigningKey}`).digest();
  }

  async providerCredential(provider: string): Promise<Record<string, unknown>> {
    const rows = await this.sql`SELECT id, provider, credential_name, token_fingerprint, version, status,
        created_at, updated_at, rotated_at, revoked_at
      FROM provider_credentials WHERE provider=${provider} AND credential_name='default'
      ORDER BY version DESC LIMIT 1`;
    const row = rows[0];
    if (!row) {
      return { object: "provider.credential", provider, configured: false };
    }
    return {
      id: String(row.id),
      object: "provider.credential",
      provider: String(row.provider),
      credential_name: String(row.credential_name),
      configured: row.status === "active",
      token_fingerprint: String(row.token_fingerprint),
      version: Number(row.version),
      status: String(row.status),
      created_at: unix(row.created_at as string),
      updated_at: unix(row.updated_at as string),
      rotated_at: row.rotated_at ? unix(row.rotated_at as string) : null,
      revoked_at: row.revoked_at ? unix(row.revoked_at as string) : null,
    };
  }

  async rotateProviderCredential(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    provider: string,
    input: Readonly<{ token: string; reason: string }>,
  ) {
    const credentialCipher = this.credentialCipher;
    if (!credentialCipher) throw new AdminManagementError("provider_credential_service_unavailable", 503, true);
    return this.mutate(actor, `provider-credentials:rotate:${provider}`, idempotencyKey, input, async (transaction) => {
      await transaction`SELECT pg_advisory_xact_lock(hashtext(${`provider-credential:${provider}:default`}))`;
      const current = await transaction`SELECT version FROM provider_credentials
        WHERE provider=${provider} AND credential_name='default' AND status='active' FOR UPDATE`;
      const version = Number(current[0]?.version ?? 0) + 1;
      const timestamp = this.now();
      const credentialId = id("provider_credential");
      const fingerprint = createHash("sha256").update(input.token).digest("hex");
      await transaction`UPDATE provider_credentials SET status='revoked', revoked_at=${timestamp.toISOString()},
          updated_at=${timestamp.toISOString()}
        WHERE provider=${provider} AND credential_name='default' AND status='active'`;
      await transaction`INSERT INTO provider_credentials (
          id, provider, credential_name, token_ciphertext, token_fingerprint, version, status,
          created_by, created_at, updated_at, rotated_at
        ) VALUES (
          ${credentialId}, ${provider}, 'default', ${credentialCipher.seal(input.token)}, ${fingerprint},
          ${version}, 'active', ${actor.actorId}, ${timestamp.toISOString()}, ${timestamp.toISOString()},
          ${version > 1 ? timestamp.toISOString() : null}
        )`;
      await this.audit(
        transaction,
        actor,
        request,
        version > 1 ? "provider_credential.rotate" : "provider_credential.configure",
        "provider_credential",
        credentialId,
        input.reason,
        { provider, credential_name: "default", token_fingerprint: fingerprint, version },
      );
      return {
        status: 201,
        body: {
          id: credentialId,
          object: "provider.credential",
          provider,
          credential_name: "default",
          configured: true,
          token_fingerprint: fingerprint,
          version,
          status: "active",
          created_at: unix(timestamp),
          updated_at: unix(timestamp),
          rotated_at: version > 1 ? unix(timestamp) : null,
          revoked_at: null,
        },
      };
    });
  }

  async revokeProviderCredential(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    provider: string,
    input: Readonly<{ expected_version: number; reason: string }>,
  ) {
    return this.mutate(actor, `provider-credentials:revoke:${provider}`, idempotencyKey, input, async (transaction) => {
      const timestamp = this.now();
      const rows = await transaction`UPDATE provider_credentials SET status='revoked',
          revoked_at=${timestamp.toISOString()}, updated_at=${timestamp.toISOString()}
        WHERE provider=${provider} AND credential_name='default' AND status='active'
          AND version=${input.expected_version}
        RETURNING id, token_fingerprint, version`;
      if (!rows[0]) {
        const found = await transaction`SELECT version FROM provider_credentials
          WHERE provider=${provider} AND credential_name='default' ORDER BY version DESC LIMIT 1`;
        throw new AdminManagementError(
          found[0] ? "version_conflict" : "provider_credential_not_found",
          found[0] ? 409 : 404,
        );
      }
      const credentialId = String(rows[0].id);
      await this.audit(
        transaction,
        actor,
        request,
        "provider_credential.revoke",
        "provider_credential",
        credentialId,
        input.reason,
        {
          provider,
          credential_name: "default",
          token_fingerprint: String(rows[0].token_fingerprint),
          version: Number(rows[0].version),
        },
      );
      return {
        status: 200,
        body: {
          id: credentialId,
          object: "provider.credential",
          provider,
          credential_name: "default",
          configured: false,
          token_fingerprint: String(rows[0].token_fingerprint),
          version: Number(rows[0].version),
          status: "revoked",
          updated_at: unix(timestamp),
          revoked_at: unix(timestamp),
        },
      };
    });
  }

  async requestProviderSync(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    provider: string,
    input: Readonly<{ reason: string }>,
  ) {
    return this.mutate(actor, `provider-syncs:create:${provider}`, idempotencyKey, input, async (transaction) => {
      const credentials = await transaction`SELECT id FROM provider_credentials
        WHERE provider=${provider} AND credential_name='default' AND status='active' LIMIT 1`;
      if (!credentials[0]) throw new AdminManagementError("provider_credential_not_configured", 422);
      const timestamp = this.now();
      const syncId = id("provider_sync");
      await transaction`INSERT INTO provider_sync_requests (
          id, organization_id, project_id, provider, status, reason, requested_by,
          requested_at, created_at, updated_at, version
        ) VALUES (
          ${syncId}, ${actor.organizationId}, ${actor.projectId}, ${provider}, 'pending', ${input.reason},
          ${actor.actorId}, ${timestamp.toISOString()}, ${timestamp.toISOString()}, ${timestamp.toISOString()}, 1
        )`;
      await this.audit(transaction, actor, request, "provider.sync_requested", "provider_sync", syncId, input.reason, {
        provider,
      });
      return {
        status: 202,
        body: {
          id: syncId,
          object: "provider.sync",
          provider,
          status: "pending",
          requested_at: unix(timestamp),
          version: 1,
        },
      };
    });
  }

  private async audit(
    sql: Sql,
    actor: ManagementActor,
    request: ManagementRequest,
    action: string,
    resourceType: string,
    resourceId: string,
    reason: string,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    const eventId = id("audit");
    const createdAt = this.now();
    const payload = JSON.stringify({
      id: eventId,
      actor_type: "admin_user",
      actor_id: actor.actorId,
      api_key_id: null,
      organization_id: actor.organizationId,
      project_id: actor.projectId,
      action,
      resource_type: resourceType,
      resource_id: resourceId,
      outcome: "success",
      reason_code: null,
      source_ip: request.sourceIp ?? null,
      user_agent: request.userAgent ?? null,
      request_id: request.requestId,
      trace_id: request.traceId ?? null,
      purpose: null,
      details: { ...details, reason },
      created_at: createdAt.toISOString(),
    });
    const signature = createHmac("sha256", this.auditKey).update(payload).digest("base64url");
    await sql`INSERT INTO audit_events (
      id, actor_type, actor_id, organization_id, project_id, action, resource_type,
      resource_id, outcome, request_id, source_ip, user_agent, trace_id, details, signature, created_at
    ) VALUES (
      ${eventId}, 'admin_user', ${actor.actorId}, ${actor.organizationId}, ${actor.projectId}, ${action},
      ${resourceType}, ${resourceId}, 'success', ${request.requestId}, ${request.sourceIp ?? null},
      ${request.userAgent ?? null}, ${request.traceId ?? null}, ${JSON.stringify({ ...details, reason })},
      ${signature}, ${createdAt.toISOString()}
    )`;
  }

  private async mutate(
    actor: ManagementActor,
    endpoint: string,
    idempotencyKey: string,
    input: unknown,
    operation: (transaction: TransactionClient) => Promise<MutationResult>,
    storedBody: (body: Record<string, unknown>) => Record<string, unknown> = (body) => body,
  ): Promise<MutationResult & { replayed: boolean }> {
    const requestHash = hash(input);
    return this.sql.begin(async (transaction) => {
      await transaction`SELECT pg_advisory_xact_lock(hashtextextended(${`${actor.projectId}:${endpoint}:${idempotencyKey}`}, 0))`;
      const existing = await transaction`SELECT request_hash, response_status, response_body
        FROM admin_idempotency_records
        WHERE project_id=${actor.projectId} AND endpoint=${endpoint} AND idempotency_key=${idempotencyKey}
        FOR UPDATE`;
      if (existing[0]) {
        if (String(existing[0].request_hash) !== requestHash) {
          throw new AdminManagementError("idempotency_conflict", 409);
        }
        return {
          status: Number(existing[0].response_status),
          body: existing[0].response_body as Record<string, unknown>,
          replayed: true,
        };
      }
      const result = await operation(transaction);
      const resourceId = String(result.body.id ?? result.body.resource_id ?? "unknown");
      await transaction`INSERT INTO admin_idempotency_records (
        id, project_id, session_id, endpoint, idempotency_key, request_hash,
        resource_type, resource_id, response_status, response_body, created_at
      ) VALUES (
        ${id("adminidem")}, ${actor.projectId}, ${actor.sessionId}, ${endpoint}, ${idempotencyKey},
        ${requestHash}, ${endpoint.split("/")[1] ?? "management"}, ${resourceId}, ${result.status},
        ${JSON.stringify(storedBody(result.body))}, ${this.now().toISOString()}
      )`;
      return { ...result, replayed: false };
    });
  }

  async createApiKey(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    input: Readonly<{ name: string; scopes: readonly string[]; expires_at?: number | undefined; reason: string }>,
  ) {
    const scopes = [...new Set(input.scopes)];
    if (scopes.length === 0 || scopes.some((scope) => !publicApiScopes.has(scope))) {
      throw new AdminManagementError("invalid_api_key_scopes", 422);
    }
    const expiresAt = input.expires_at === undefined ? undefined : new Date(input.expires_at * 1000);
    if (expiresAt && expiresAt <= this.now()) throw new AdminManagementError("invalid_api_key_expiry", 422);

    const prefix = randomBytes(6).toString("hex");
    const secret = randomBytes(32).toString("base64url");
    const apiKey = `astra_sk_${prefix}_${secret}`;
    const secretHash = await Bun.password.hash(apiKey, {
      algorithm: "argon2id",
      memoryCost: 65_536,
      timeCost: 3,
    });
    return this.mutate(
      actor,
      "api-keys:create",
      idempotencyKey,
      input,
      async (transaction) => {
        const timestamp = this.now();
        const apiKeyId = id("key");
        await transaction`SELECT id FROM projects
          WHERE id=${actor.projectId} AND organization_id=${actor.organizationId} AND status='active' FOR SHARE`;
        try {
          await transaction`INSERT INTO api_keys (
              id, organization_id, default_project_id, name, key_prefix, key_last_four,
              secret_hash, scopes, status, expires_at, created_at, updated_at
            ) VALUES (
              ${apiKeyId}, ${actor.organizationId}, ${actor.projectId}, ${input.name}, ${prefix},
              ${secret.slice(-4)}, ${secretHash}, ${this.sql.array(scopes)}, 'active',
              ${expiresAt?.toISOString() ?? null}, ${timestamp.toISOString()}, ${timestamp.toISOString()}
            )`;
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "23505") {
            throw new AdminManagementError("api_key_prefix_conflict", 409, true);
          }
          throw error;
        }
        await transaction`INSERT INTO api_key_project_grants (api_key_id, project_id, created_at)
          VALUES (${apiKeyId}, ${actor.projectId}, ${timestamp.toISOString()})`;
        await this.audit(transaction, actor, request, "api_key.create", "api_key", apiKeyId, input.reason, {
          name: input.name,
          key_prefix: prefix,
          key_last_four: secret.slice(-4),
          scopes,
          expires_at: expiresAt?.toISOString() ?? null,
        });
        return {
          status: 201,
          body: {
            ...apiKeyView({
              id: apiKeyId,
              name: input.name,
              key_prefix: prefix,
              key_last_four: secret.slice(-4),
              scopes,
              status: "active",
              expires_at: expiresAt ?? null,
              revoked_at: null,
              last_used_at: null,
              created_at: timestamp,
              updated_at: timestamp,
            }),
            api_key: apiKey,
          },
        };
      },
      ({ api_key: _apiKey, ...metadata }) => metadata,
    );
  }

  async revokeApiKey(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    apiKeyId: string,
    input: Readonly<{ reason: string }>,
  ) {
    return this.mutate(actor, `api-keys:revoke:${apiKeyId}`, idempotencyKey, input, async (transaction) => {
      const rows = await transaction`SELECT k.* FROM api_keys k
        JOIN api_key_project_grants g ON g.api_key_id=k.id
        WHERE k.id=${apiKeyId} AND k.organization_id=${actor.organizationId} AND g.project_id=${actor.projectId}
        FOR UPDATE OF k`;
      const key = rows[0] as Record<string, unknown> | undefined;
      if (!key) throw new AdminManagementError("api_key_not_found", 404);
      if (key.status !== "active") throw new AdminManagementError("api_key_not_active", 409);
      const timestamp = this.now();
      const updated = await transaction`UPDATE api_keys SET status='revoked', revoked_at=${timestamp.toISOString()},
          updated_at=${timestamp.toISOString()} WHERE id=${apiKeyId} AND status='active' RETURNING *`;
      if (!updated[0]) throw new AdminManagementError("api_key_not_active", 409);
      await this.audit(transaction, actor, request, "api_key.revoke", "api_key", apiKeyId, input.reason, {
        name: key.name,
        key_prefix: key.key_prefix,
        key_last_four: key.key_last_four,
      });
      return { status: 200, body: apiKeyView(updated[0] as Record<string, unknown>) };
    });
  }

  private async existingMutation(
    actor: ManagementActor,
    endpoint: string,
    idempotencyKey: string,
    input: unknown,
  ): Promise<(MutationResult & { replayed: true }) | undefined> {
    const rows = await this.sql`SELECT request_hash, response_status, response_body
      FROM admin_idempotency_records
      WHERE project_id=${actor.projectId} AND endpoint=${endpoint} AND idempotency_key=${idempotencyKey}`;
    if (!rows[0]) return undefined;
    if (String(rows[0].request_hash) !== hash(input)) throw new AdminManagementError("idempotency_conflict", 409);
    return {
      status: Number(rows[0].response_status),
      body: rows[0].response_body as Record<string, unknown>,
      replayed: true,
    };
  }

  async createModel(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    input: Readonly<{
      alias: string;
      modality: "video" | "image";
      description: string;
      source_image?: string;
      dispatch_mode?: "worker_agent" | "direct_comfyui";
      workflow_profile?: string;
      comfyui_port?: number;
      remote_ports?: number[] | undefined;
      max_concurrency?: number;
      environment?: Record<string, string>;
      reason: string;
    }>,
  ) {
    const resolved = input.source_image ? await this.imageResolver.resolve(input.source_image) : undefined;
    const workflowHash = resolved ? hash({ source: "runtime_capabilities", image_digest: resolved.digest }) : undefined;
    return this.mutate(actor, "models:create", idempotencyKey, input, async (transaction) => {
      const modelId = id("model");
      const releaseId = id("release");
      const createdAt = this.now();
      const manifest = releaseManifestForModel(input.modality, undefined, input.environment ?? {}, input.remote_ports);
      try {
        await transaction`INSERT INTO models (
          id, project_id, alias, modality, description, status, version, created_at, updated_at
        ) VALUES (
          ${modelId}, ${actor.projectId}, ${input.alias}, ${input.modality}, ${input.description},
          'active', 1, ${createdAt.toISOString()}, ${createdAt.toISOString()}
        )`;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "23505") {
          throw new AdminManagementError("model_alias_conflict", 409);
        }
        throw error;
      }
      if (resolved && input.source_image && workflowHash)
        await transaction`INSERT INTO model_releases (
        id, project_id, model_id, alias, maturity, source_image, image_digest, workflow_hash,
        manifest, manifest_digest, manifest_media_type, config_digest, capabilities_status, runtime_capabilities,
        dispatch_mode, workflow_profile, comfyui_port, max_concurrency, status, version, accept_new_tasks, created_by, created_at
      ) VALUES (
        ${releaseId}, ${actor.projectId}, ${modelId}, ${input.alias}, 'candidate', ${input.source_image}, ${resolved.digest},
        ${workflowHash}, ${JSON.stringify(manifest)}, ${resolved.digest}, ${resolved.mediaType}, ${resolved.configDigest},
        'pending', NULL, ${input.dispatch_mode ?? "worker_agent"}, ${input.workflow_profile ?? "minimax-h3-ref2va"},
        ${input.comfyui_port ?? 8188}, ${input.max_concurrency ?? 1}, 'approved', 1, false, ${actor.actorId}, ${createdAt.toISOString()}
      )`;
      if (resolved && workflowHash)
        await transaction`INSERT INTO release_approvals (
        id, project_id, release_id, release_version, decision, reason, created_by, created_at
      ) VALUES (
        ${id("approval")}, ${actor.projectId}, ${releaseId}, 1, 'approved', ${input.reason}, ${actor.actorId},
        ${createdAt.toISOString()}
      )`;
      await this.audit(transaction, actor, request, "model.create", "model", modelId, input.reason);
      if (resolved && input.source_image)
        await this.audit(transaction, actor, request, "release.create", "model_release", releaseId, input.reason, {
          source_image: input.source_image,
          resolved_digest: resolved.digest,
          capabilities_status: "pending",
          auto_approved: true,
        });
      return {
        status: 201,
        body: {
          id: modelId,
          object: "model",
          alias: input.alias,
          modality: input.modality,
          description: input.description,
          status: "active",
          version: 1,
          created_at: unix(createdAt),
          updated_at: unix(createdAt),
          ...(resolved
            ? {
                release_id: releaseId,
                release_status: "approved",
                release_capabilities_status: "pending",
              }
            : {}),
        },
      };
    });
  }

  async updateModel(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    modelId: string,
    input: Readonly<{ expected_version: number; status: string; description: string; reason: string }>,
  ) {
    return this.mutate(actor, `models:update:${modelId}`, idempotencyKey, input, async (transaction) => {
      const updatedAt = this.now();
      const current = await transaction`SELECT * FROM models
        WHERE id=${modelId} AND project_id=${actor.projectId} FOR UPDATE`;
      if (!current[0]) throw new AdminManagementError("model_not_found", 404);
      if (Number(current[0].version) !== input.expected_version) {
        throw new AdminManagementError("version_conflict", 409);
      }
      const previousStatus = String(current[0].status);
      const rows = await transaction`UPDATE models SET
        status=${input.status}, description=${input.description}, version=version+1, updated_at=${updatedAt.toISOString()}
        WHERE id=${modelId} AND project_id=${actor.projectId} AND version=${input.expected_version}
        RETURNING *`;
      if (!rows[0]) throw new AdminManagementError("version_conflict", 409);
      if (previousStatus !== input.status) {
        await transaction`UPDATE model_releases SET accept_new_tasks=false
          WHERE model_id=${modelId} AND project_id=${actor.projectId}`;
        if (input.status === "active") {
          const activeAlias = await transaction`SELECT mav.release_id FROM model_alias_versions mav
            JOIN model_releases mr ON mr.id=mav.release_id
            WHERE mav.project_id=${actor.projectId} AND mav.model_id=${modelId} AND mav.status='active'
              AND mr.status='approved'
            ORDER BY mav.version DESC LIMIT 1`;
          if (activeAlias[0]) {
            await transaction`UPDATE model_releases SET accept_new_tasks=true
              WHERE id=${String(activeAlias[0].release_id)} AND model_id=${modelId} AND project_id=${actor.projectId}`;
          }
        }
      }
      const action =
        previousStatus === input.status
          ? "model.update"
          : input.status === "disabled"
            ? "model.disable"
            : "model.enable";
      await this.audit(transaction, actor, request, action, "model", modelId, input.reason, {
        previous_version: input.expected_version,
        previous_status: previousStatus,
        status: input.status,
      });
      return {
        status: 200,
        body: { ...rows[0], created_at: unix(rows[0].created_at as string), updated_at: unix(updatedAt) },
      };
    });
  }

  async deleteModel(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    modelId: string,
    input: Readonly<{ expected_version: number; reason: string }>,
  ) {
    return this.mutate(actor, `models:delete:${modelId}`, idempotencyKey, input, async (transaction) => {
      const rows = await transaction`SELECT * FROM models
        WHERE id=${modelId} AND project_id=${actor.projectId} FOR UPDATE`;
      const model = rows[0];
      if (!model) throw new AdminManagementError("model_not_found", 404);
      if (Number(model.version) !== input.expected_version) throw new AdminManagementError("version_conflict", 409);
      if (String(model.status) !== "disabled") throw new AdminManagementError("model_must_be_disabled", 409);
      const dependencies = await transaction`SELECT
        (SELECT COUNT(*)::int FROM model_releases WHERE model_id=${modelId}) AS release_count,
        (SELECT COUNT(*)::int FROM model_alias_versions WHERE model_id=${modelId}) AS alias_count,
        (SELECT COUNT(*)::int FROM model_rollouts WHERE model_id=${modelId}) AS rollout_count`;
      const dependencyCounts = dependencies[0] as Record<string, unknown>;
      if (
        Number(dependencyCounts.release_count) > 0 ||
        Number(dependencyCounts.alias_count) > 0 ||
        Number(dependencyCounts.rollout_count) > 0
      ) {
        throw new AdminManagementError("model_has_dependencies", 409);
      }
      const deleted = await transaction`DELETE FROM models
        WHERE id=${modelId} AND project_id=${actor.projectId} AND status='disabled' AND version=${input.expected_version}
        RETURNING id, alias, modality, version`;
      if (!deleted[0]) throw new AdminManagementError("version_conflict", 409);
      await this.audit(transaction, actor, request, "model.delete", "model", modelId, input.reason, {
        alias: String(deleted[0].alias),
        modality: String(deleted[0].modality),
        version: Number(deleted[0].version),
      });
      return {
        status: 200,
        body: {
          id: modelId,
          object: "model.deleted",
          alias: String(deleted[0].alias),
          deleted: true,
        },
      };
    });
  }

  async createRelease(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    input: Readonly<{
      model_id: string;
      source_image: string;
      workflow_hash?: string | undefined;
      maturity: string;
      manifest?: Record<string, unknown> | undefined;
      dispatch_mode?: "worker_agent" | "direct_comfyui" | undefined;
      workflow_profile?: string | undefined;
      comfyui_port?: number | undefined;
      remote_ports?: number[] | undefined;
      max_concurrency?: number | undefined;
      environment?: Record<string, string> | undefined;
      reason: string;
    }>,
  ) {
    const existing = await this.existingMutation(actor, "releases:create", idempotencyKey, input);
    if (existing) return existing;
    const resolved = await this.imageResolver.resolve(input.source_image);
    const sourceManifest = input.manifest;
    const workflowHash = input.workflow_hash ?? hash({
        source: "runtime_capabilities",
        image_digest: resolved.digest,
      });
    const environment = input.environment ?? {};
    return this.mutate(actor, "releases:create", idempotencyKey, input, async (transaction) => {
      const models = await transaction`SELECT id, alias, modality FROM models
        WHERE id=${input.model_id} AND project_id=${actor.projectId} AND status='active' FOR SHARE`;
      const model = models[0];
      if (!model) throw new AdminManagementError("model_not_found", 404);
      if (input.dispatch_mode === "direct_comfyui" && input.maturity === "stable") {
        throw new AdminManagementError("direct_comfyui_experimental_only", 409);
      }
      const manifest: Record<string, unknown> = sourceManifest
        ? {
            ...sourceManifest,
            ...(Object.keys(environment).length > 0 ? { runtime_environment: environment } : {}),
            ...(input.remote_ports ? { remote_ports: input.remote_ports } : {}),
          }
        : {
            worker_contract_version: "v1",
            modalities: [String(model.modality)],
            operations: ["generation", "edit"],
            capabilities: {},
            parameter_schema: {},
            output_contract: {},
            resource_requirements: { gpu_skus: [], gpu_memory_bytes: null, concurrency: 16 },
            components: [],
            weights: [],
            capability_source: "runtime_probe",
            ...(Object.keys(environment).length > 0 ? { runtime_environment: environment } : {}),
            ...(input.remote_ports ? { remote_ports: input.remote_ports } : {}),
          };
      const modalities = Array.isArray(manifest.modalities) ? manifest.modalities : [];
      if (!modalities.includes(String(model.modality)))
        throw new AdminManagementError("release_modality_mismatch", 422);
      const releaseId = id("release");
      const createdAt = this.now();
      await transaction`INSERT INTO model_releases (
        id, project_id, model_id, alias, maturity, source_image, image_digest, workflow_hash,
        manifest, manifest_digest, manifest_media_type, config_digest, capabilities_status, runtime_capabilities,
        dispatch_mode, workflow_profile, comfyui_port, max_concurrency, status, version,
        accept_new_tasks, created_by, created_at
      ) VALUES (
        ${releaseId}, ${actor.projectId}, ${input.model_id}, ${String(model.alias)}, ${input.maturity},
        ${input.source_image}, ${resolved.digest}, ${workflowHash}, ${JSON.stringify(manifest)},
        ${resolved.digest}, ${resolved.mediaType}, ${resolved.configDigest}, ${sourceManifest ? "verified" : "pending"}, NULL,
        ${input.dispatch_mode ?? "worker_agent"}, ${input.workflow_profile ?? "minimax-h3-ref2va"},
        ${input.comfyui_port ?? 8188}, ${input.max_concurrency ?? 1}, 'draft', 1, false,
        ${actor.actorId}, ${createdAt.toISOString()}
      )`;
      await this.audit(transaction, actor, request, "release.create", "model_release", releaseId, input.reason, {
        source_image: input.source_image,
        resolved_digest: resolved.digest,
        manifest_size_bytes: resolved.manifestSizeBytes,
      });
      return {
        status: 201,
        body: {
          id: releaseId,
          object: "model.release",
          model_id: input.model_id,
          source_image: input.source_image,
          image_digest: resolved.digest,
          workflow_hash: workflowHash,
          capabilities_status: sourceManifest ? "verified" : "pending",
          environment_names: Object.keys(environment).sort(),
          maturity: input.maturity,
          status: "draft",
          version: 1,
          accept_new_tasks: false,
          created_at: unix(createdAt),
        },
      };
    });
  }

  async approveRelease(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    releaseId: string,
    input: Readonly<{ expected_version: number; decision: "approve" | "reject"; reason: string }>,
  ) {
    return this.mutate(actor, `releases:approve:${releaseId}`, idempotencyKey, input, async (transaction) => {
      const status = input.decision === "approve" ? "approved" : "rejected";
      const rows = await transaction`UPDATE model_releases SET status=${status}, version=version+1
        WHERE id=${releaseId} AND project_id=${actor.projectId} AND version=${input.expected_version} AND status='draft'
        RETURNING *`;
      if (!rows[0]) {
        const found = await transaction`SELECT version, status FROM model_releases
          WHERE id=${releaseId} AND project_id=${actor.projectId}`;
        throw new AdminManagementError(found[0] ? "version_conflict" : "release_not_found", found[0] ? 409 : 404);
      }
      await transaction`INSERT INTO release_approvals (
        id, project_id, release_id, release_version, decision, reason, created_by, created_at
      ) VALUES (
        ${id("approval")}, ${actor.projectId}, ${releaseId}, ${input.expected_version}, ${status},
        ${input.reason}, ${actor.actorId}, ${this.now().toISOString()}
      )`;
      await this.audit(transaction, actor, request, `release.${status}`, "model_release", releaseId, input.reason, {
        image_digest: rows[0].image_digest,
      });
      return {
        status: 200,
        body: { id: releaseId, status, version: Number(rows[0].version), image_digest: rows[0].image_digest },
      };
    });
  }

  async createPool(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    input: Readonly<{
      release_id?: string | undefined;
      gpu_targets?: readonly PoolGpuTargetInput[] | undefined;
      provider?: string | undefined;
      region_id?: string | undefined;
      gpu_sku?: string | undefined;
      gpu_count?: number | undefined;
      execution_mode: "deployment" | "batch";
      dispatch_mode?: "worker_agent" | "direct_comfyui" | undefined;
      reason: string;
    }>,
  ) {
    return this.mutate(actor, "pools:create", idempotencyKey, input, async (transaction) => {
      const targets = input.gpu_targets?.length
        ? [...input.gpu_targets]
        : input.provider && input.region_id && input.gpu_sku
          ? [
              {
                provider: input.provider,
                region_id: input.region_id,
                gpu_sku: input.gpu_sku,
                gpu_count: input.gpu_count ?? 1,
              },
            ]
          : [];
      const uniqueTargets = await this.validatePoolTargets(transaction, targets);
      const primary = uniqueTargets[0];
      if (!primary) throw new AdminManagementError("provider_gpu_inventory_not_available", 422);
      const poolId = id("pool");
      const createdAt = this.now();
      await transaction`INSERT INTO model_pools (
        id, project_id, release_id, provider, region_id, gpu_sku, gpu_count, gpu_targets, execution_mode, dispatch_mode, status,
        version, created_by, created_at, updated_at
      ) VALUES (
        ${poolId}, ${actor.projectId}, ${null}, ${primary.provider}, ${primary.region_id},
        ${primary.gpu_sku}, ${primary.gpu_count}, ${JSON.stringify(uniqueTargets)}, ${input.execution_mode}, ${input.dispatch_mode ?? "worker_agent"}, 'disabled', 1, ${actor.actorId},
        ${createdAt.toISOString()}, ${createdAt.toISOString()}
      )`;
      await this.audit(transaction, actor, request, "pool.create", "model_pool", poolId, input.reason);
      return {
        status: 201,
        body: {
          id: poolId,
          object: "model.pool",
          release_id: null,
          provider: primary.provider,
          region_id: primary.region_id,
          gpu_sku: primary.gpu_sku,
          gpu_count: primary.gpu_count,
          gpu_targets: uniqueTargets,
          execution_mode: input.execution_mode,
          dispatch_mode: input.dispatch_mode ?? "worker_agent",
          reason: undefined,
          status: "disabled",
          version: 1,
          created_at: unix(createdAt),
        },
      };
    });
  }

  async updatePool(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    poolId: string,
    input: Readonly<{
      expected_version: number;
      gpu_targets?: readonly PoolGpuTargetInput[] | undefined;
      execution_mode?: "deployment" | "batch" | undefined;
      dispatch_mode?: "worker_agent" | "direct_comfyui" | undefined;
      status?: "active" | "disabled" | "degraded" | undefined;
      reason: string;
    }>,
  ) {
    return this.mutate(actor, `pools:update:${poolId}`, idempotencyKey, input, async (transaction) => {
      const updatedAt = this.now();
      const currentRows = await transaction`SELECT * FROM model_pools
        WHERE id=${poolId} AND project_id=${actor.projectId} FOR UPDATE`;
      const current = currentRows[0];
      if (!current) throw new AdminManagementError("pool_not_found", 404);
      if (Number(current.version) !== input.expected_version) throw new AdminManagementError("version_conflict", 409);
      const previousStatus = String(current.status);
      const nextStatus = input.status ?? previousStatus;
      const configurationChanged = input.gpu_targets !== undefined || input.execution_mode !== undefined || input.dispatch_mode !== undefined;
      if (configurationChanged && previousStatus !== "disabled") {
        throw new AdminManagementError("pool_must_be_disabled", 409);
      }
      if (configurationChanged) {
        const activeResources = await transaction`SELECT
          (SELECT COUNT(*)::int FROM replicas
            WHERE pool_id=${poolId} AND (desired_state<>'terminated' OR observed_state<>'terminated')) AS replica_count,
          (SELECT COUNT(*)::int FROM model_rollouts
            WHERE pool_id=${poolId} AND status IN ('pending', 'validating', 'rolling', 'paused', 'rolling_back')) AS rollout_count`;
        if (Number(activeResources[0]?.replica_count ?? 0) > 0 || Number(activeResources[0]?.rollout_count ?? 0) > 0) {
          throw new AdminManagementError("pool_has_active_resources", 409);
        }
      }
      const targets = input.gpu_targets
        ? await this.validatePoolTargets(transaction, input.gpu_targets)
        : undefined;
      const primary = targets?.[0];
      if (nextStatus === "active") {
        const policies = await transaction`SELECT policy_type FROM policy_versions
          WHERE pool_id=${poolId} AND status='published' GROUP BY policy_type`;
        const types = new Set(policies.map((row) => String(row.policy_type)));
        if (!["capacity", "budget", "region", "retry"].every((type) => types.has(type))) {
          throw new AdminManagementError("pool_policy_incomplete", 422);
        }
      }
      const rows = await transaction`UPDATE model_pools SET
        provider=${primary?.provider ?? String(current.provider)},
        region_id=${primary?.region_id ?? String(current.region_id)},
        gpu_sku=${primary?.gpu_sku ?? String(current.gpu_sku)},
        gpu_count=${primary?.gpu_count ?? Number(current.gpu_count)},
        gpu_targets=${targets ? JSON.stringify(targets) : JSON.stringify(current.gpu_targets)},
        execution_mode=${input.execution_mode ?? String(current.execution_mode)},
        dispatch_mode=${input.dispatch_mode ?? String(current.dispatch_mode ?? "worker_agent")},
        status=${nextStatus}, version=version+1, updated_at=${updatedAt.toISOString()}
        WHERE id=${poolId} AND project_id=${actor.projectId} AND version=${input.expected_version}
        RETURNING *`;
      if (!rows[0]) {
        throw new AdminManagementError("version_conflict", 409);
      }
      const action =
        previousStatus === nextStatus
          ? "pool.update"
          : nextStatus === "disabled"
            ? "pool.disable"
            : nextStatus === "active"
              ? "pool.enable"
              : "pool.degrade";
      await this.audit(transaction, actor, request, action, "model_pool", poolId, input.reason, {
        previous_version: input.expected_version,
        previous_status: previousStatus,
        status: nextStatus,
        configuration_changed: configurationChanged,
      });
      return {
        status: 200,
        body: { ...rows[0], created_at: unix(rows[0].created_at as string), updated_at: unix(updatedAt) },
      };
    });
  }

  async deletePool(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    poolId: string,
    input: Readonly<{ expected_version: number; reason: string }>,
  ) {
    return this.mutate(actor, `pools:delete:${poolId}`, idempotencyKey, input, async (transaction) => {
      const rows = await transaction`SELECT * FROM model_pools
        WHERE id=${poolId} AND project_id=${actor.projectId} FOR UPDATE`;
      const pool = rows[0];
      if (!pool) throw new AdminManagementError("pool_not_found", 404);
      if (Number(pool.version) !== input.expected_version) throw new AdminManagementError("version_conflict", 409);
      if (String(pool.status) !== "disabled") throw new AdminManagementError("pool_must_be_disabled", 409);
      const dependencies = await transaction`SELECT
        (SELECT COUNT(*)::int FROM replicas WHERE pool_id=${poolId}) AS replica_count,
        (SELECT COUNT(*)::int FROM workers WHERE pool_id=${poolId}) AS worker_count,
        (SELECT COUNT(*)::int FROM policy_versions WHERE pool_id=${poolId}) AS policy_count,
        (SELECT COUNT(*)::int FROM rollout_impact_previews WHERE pool_id=${poolId}) AS preview_count,
        (SELECT COUNT(*)::int FROM model_rollouts WHERE pool_id=${poolId}) AS rollout_count,
        (SELECT COUNT(*)::int FROM scheduling_decisions WHERE pool_id=${poolId}) AS decision_count,
        (SELECT COUNT(*)::int FROM attempts WHERE pool_id=${poolId}) AS attempt_count,
        (SELECT COUNT(*)::int FROM service_time_samples WHERE pool_id=${poolId}) AS sample_count,
        (SELECT COUNT(*)::int FROM capacity_plans WHERE pool_id=${poolId}) AS plan_count`;
      const counts = dependencies[0] ?? {};
      if (Object.values(counts).some((value) => Number(value) > 0)) {
        throw new AdminManagementError("pool_has_dependencies", 409);
      }
      const deleted = await transaction`DELETE FROM model_pools
        WHERE id=${poolId} AND project_id=${actor.projectId} AND status='disabled' AND version=${input.expected_version}
        RETURNING id, release_id, execution_mode, version`;
      if (!deleted[0]) throw new AdminManagementError("version_conflict", 409);
      await this.audit(transaction, actor, request, "pool.delete", "model_pool", poolId, input.reason, {
        release_id: String(deleted[0].release_id),
        execution_mode: String(deleted[0].execution_mode),
        version: Number(deleted[0].version),
      });
      return {
        status: 200,
        body: { id: poolId, object: "model_pool.deleted", deleted: true },
      };
    });
  }

  private async validatePoolTargets(
    transaction: TransactionClient,
    targets: readonly PoolGpuTargetInput[],
  ): Promise<PoolGpuTarget[]> {
    if (targets.length === 0) throw new AdminManagementError("provider_gpu_inventory_not_available", 422);
    const normalizedTargets = targets.map((target) => ({ ...target, gpu_count: target.gpu_count ?? 1 }));
    const uniqueTargets = [
      ...new Map(
        normalizedTargets.map((target) => [
          `${target.provider}|${target.region_id}|${target.gpu_sku}|${target.gpu_count}`,
          target,
        ]),
      ).values(),
    ];
    // Pool planning is intentionally independent of any model or image. Hardware
    // compatibility is checked when a Release is rolled out to the pool.
    for (const target of uniqueTargets) {
      const regions = await transaction`SELECT id FROM provider_regions
        WHERE id=${target.region_id} AND provider=${target.provider} AND status IN ('healthy', 'degraded') FOR SHARE`;
      if (!regions[0]) throw new AdminManagementError("provider_region_not_available", 422);
      const inventory = await transaction`SELECT id FROM provider_inventory
        WHERE provider=${target.provider} AND region_id=${target.region_id} AND gpu_sku=${target.gpu_sku}
          AND gpu_count=${target.gpu_count} FOR SHARE`;
      if (!inventory[0]) throw new AdminManagementError("provider_gpu_inventory_not_available", 422);
    }
    return uniqueTargets;
  }

  private validatePolicyConfiguration(type: string, configuration: Record<string, unknown>): Record<string, unknown> {
    const errors: string[] = [];
    if (type === "capacity") {
      if (Number(configuration.max_replicas) < Number(configuration.min_replicas))
        errors.push("max_replicas_below_minimum");
      if (Number(configuration.target_utilization_percent) > 95) errors.push("target_utilization_above_safe_limit");
    }
    if (type === "budget" && Number(configuration.daily_limit_minor) < Number(configuration.hourly_limit_minor)) {
      errors.push("daily_limit_below_hourly_limit");
    }
    if (
      type === "region" &&
      (!Array.isArray(configuration.allowed_regions) || configuration.allowed_regions.length === 0)
    ) {
      errors.push("no_allowed_regions");
    }
    if (type === "retry" && Number(configuration.max_backoff_seconds) < Number(configuration.initial_backoff_seconds)) {
      errors.push("max_backoff_below_initial_backoff");
    }
    if (errors.length > 0) throw new AdminManagementError(errors[0] ?? "invalid_policy", 422);
    return { valid: true, checks: ["schema", "range", "cross_field"], warnings: [] };
  }

  async validatePolicy(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    input: Readonly<{ policy_type: string; pool_id: string; configuration: Record<string, unknown>; reason: string }>,
  ) {
    const validation = this.validatePolicyConfiguration(input.policy_type, input.configuration);
    return this.mutate(actor, "policies:validate", idempotencyKey, input, async (transaction) => {
      const pools = await transaction`SELECT id FROM model_pools
        WHERE id=${input.pool_id} AND project_id=${actor.projectId} FOR SHARE`;
      if (!pools[0]) throw new AdminManagementError("pool_not_found", 404);
      const versions = await transaction`SELECT COALESCE(MAX(version), 0) + 1 AS version FROM policy_versions
        WHERE pool_id=${input.pool_id} AND policy_type=${input.policy_type}`;
      const version = Number(versions[0]?.version ?? 1);
      const policyId = id("policy");
      const createdAt = this.now();
      await transaction`INSERT INTO policy_versions (
        id, project_id, pool_id, policy_type, version, status, configuration, validation,
        reason, created_by, created_at
      ) VALUES (
        ${policyId}, ${actor.projectId}, ${input.pool_id}, ${input.policy_type}, ${version},
        'validated', ${JSON.stringify(input.configuration)}, ${JSON.stringify(validation)},
        ${input.reason}, ${actor.actorId}, ${createdAt.toISOString()}
      )`;
      await this.audit(transaction, actor, request, "policy.validate", "policy_version", policyId, input.reason);
      return {
        status: 201,
        body: {
          id: policyId,
          object: "policy.version",
          pool_id: input.pool_id,
          policy_type: input.policy_type,
          version,
          status: "validated",
          configuration: input.configuration,
          validation,
          created_at: unix(createdAt),
        },
      };
    });
  }

  async previewPolicy(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    policyId: string,
    input: Readonly<{ expected_policy_version: number; horizon_seconds: number; reason: string }>,
  ) {
    return this.mutate(actor, `policies:preview:${policyId}`, idempotencyKey, input, async (transaction) => {
      const rows = await transaction`SELECT p.*, d.release_id,
        (SELECT COUNT(*)::int FROM tasks t WHERE t.model_release_id=d.release_id AND t.status='queued') AS queued_tasks,
        (SELECT COUNT(*)::int FROM replicas r WHERE r.pool_id=mp.id AND r.observed_state IN ('ready','busy')) AS active_replicas
        FROM policy_versions p JOIN model_pools mp ON mp.id=p.pool_id
        LEFT JOIN pool_deployments d ON d.pool_id=mp.id
        WHERE p.id=${policyId} AND p.project_id=${actor.projectId} AND p.version=${input.expected_policy_version}
          AND p.status='validated' FOR SHARE OF p, mp`;
      const policy = rows[0];
      if (!policy) throw new AdminManagementError("policy_version_conflict", 409);
      const previewId = id("preview");
      const createdAt = this.now();
      const expiresAt = new Date(createdAt.getTime() + 60 * 60 * 1000);
      const snapshot = {
        captured_at: unix(createdAt),
        queued_tasks: Number(policy.queued_tasks),
        active_replicas: Number(policy.active_replicas),
        horizon_seconds: input.horizon_seconds,
      };
      const configuration = policy.configuration as Record<string, unknown>;
      const impact = {
        current_replicas: Number(policy.active_replicas),
        projected_min_replicas: Number(configuration.min_replicas ?? policy.active_replicas),
        projected_max_replicas: Number(configuration.max_replicas ?? policy.active_replicas),
        queued_tasks_observed: Number(policy.queued_tasks),
        estimated_cost_change_minor: 0,
        warnings: Number(policy.queued_tasks) > 0 ? ["active_queue_present"] : [],
      };
      await transaction`INSERT INTO policy_impact_previews (
        id, project_id, policy_version_id, policy_version, snapshot, impact, reason,
        created_by, created_at, expires_at
      ) VALUES (
        ${previewId}, ${actor.projectId}, ${policyId}, ${input.expected_policy_version},
        ${JSON.stringify(snapshot)}, ${JSON.stringify(impact)}, ${input.reason}, ${actor.actorId},
        ${createdAt.toISOString()}, ${expiresAt.toISOString()}
      )`;
      await this.audit(transaction, actor, request, "policy.impact_preview", "policy_preview", previewId, input.reason);
      return {
        status: 201,
        body: {
          id: previewId,
          object: "policy.impact_preview",
          policy_version_id: policyId,
          policy_version: input.expected_policy_version,
          snapshot,
          impact,
          created_at: unix(createdAt),
          expires_at: unix(expiresAt),
        },
      };
    });
  }

  async publishPolicy(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    policyId: string,
    input: Readonly<{ expected_policy_version: number; preview_id: string; reason: string }>,
  ) {
    return this.mutate(actor, `policies:publish:${policyId}`, idempotencyKey, input, async (transaction) => {
      const rows = await transaction`SELECT p.* FROM policy_versions p
        JOIN policy_impact_previews i ON i.policy_version_id=p.id
        WHERE p.id=${policyId} AND p.project_id=${actor.projectId} AND p.version=${input.expected_policy_version}
          AND p.status='validated' AND i.id=${input.preview_id} AND i.expires_at>${this.now().toISOString()}
        FOR UPDATE`;
      const policy = rows[0];
      if (!policy) throw new AdminManagementError("valid_policy_preview_not_found", 409);
      await transaction`UPDATE policy_versions SET status='superseded'
        WHERE pool_id=${String(policy.pool_id)} AND policy_type=${String(policy.policy_type)} AND status='published'`;
      await transaction`UPDATE policy_versions SET status='published', published_at=${this.now().toISOString()} WHERE id=${policyId}`;
      await this.audit(transaction, actor, request, "policy.publish", "policy_version", policyId, input.reason, {
        preview_id: input.preview_id,
      });
      return {
        status: 200,
        body: {
          id: policyId,
          object: "policy.version",
          status: "published",
          version: Number(policy.version),
          preview_id: input.preview_id,
        },
      };
    });
  }

  async rollbackPolicy(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    poolId: string,
    policyType: string,
    input: Readonly<{ expected_current_version: number; target_policy_id: string; reason: string }>,
  ) {
    return this.mutate(
      actor,
      `policies:rollback:${poolId}:${policyType}`,
      idempotencyKey,
      input,
      async (transaction) => {
        const currentRows = await transaction`SELECT * FROM policy_versions
        WHERE pool_id=${poolId} AND policy_type=${policyType} AND project_id=${actor.projectId} AND status='published'
        FOR UPDATE`;
        const current = currentRows[0];
        if (!current || Number(current.version) !== input.expected_current_version) {
          throw new AdminManagementError("version_conflict", 409);
        }
        const targetRows = await transaction`SELECT configuration, validation FROM policy_versions
        WHERE id=${input.target_policy_id} AND pool_id=${poolId} AND policy_type=${policyType}
          AND project_id=${actor.projectId} FOR SHARE`;
        const target = targetRows[0];
        if (!target) throw new AdminManagementError("target_policy_not_found", 404);
        const next = await transaction`SELECT COALESCE(MAX(version), 0) + 1 AS version FROM policy_versions
        WHERE pool_id=${poolId} AND policy_type=${policyType}`;
        const version = Number(next[0]?.version ?? input.expected_current_version + 1);
        const newPolicyId = id("policy");
        const createdAt = this.now();
        await transaction`UPDATE policy_versions SET status='superseded'
        WHERE id=${String(current.id)}`;
        await transaction`INSERT INTO policy_versions (
        id, project_id, pool_id, policy_type, version, status, configuration, validation,
        reason, created_by, created_at, published_at
      ) VALUES (
        ${newPolicyId}, ${actor.projectId}, ${poolId}, ${policyType}, ${version}, 'published',
        ${JSON.stringify(target.configuration)}, ${JSON.stringify(target.validation)}, ${input.reason},
        ${actor.actorId}, ${createdAt.toISOString()}, ${createdAt.toISOString()}
      )`;
        await this.audit(transaction, actor, request, "policy.rollback", "policy_version", newPolicyId, input.reason, {
          source_policy_id: current.id,
          target_policy_id: input.target_policy_id,
        });
        return {
          status: 201,
          body: {
            id: newPolicyId,
            object: "policy.version",
            pool_id: poolId,
            policy_type: policyType,
            version,
            status: "published",
            rolled_back_from: current.id,
            copied_from: input.target_policy_id,
          },
        };
      },
    );
  }

  async switchAlias(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    alias: string,
    input: Readonly<{ model_id: string; release_id: string; expected_version: number; reason: string }>,
  ) {
    return this.mutate(actor, `aliases:switch:${alias}`, idempotencyKey, input, async (transaction) => {
      const releases = await transaction`SELECT r.id, r.image_digest, r.dispatch_mode, r.capabilities_status,
          r.manifest, r.runtime_capabilities, r.workflow_profile FROM model_releases r
        JOIN models m ON m.id=r.model_id
        WHERE r.id=${input.release_id} AND r.model_id=${input.model_id} AND r.project_id=${actor.projectId}
          AND r.status='approved' AND m.alias=${alias} FOR SHARE`;
      if (!releases[0]) throw new AdminManagementError("approved_release_not_found", 422);
      const current = await transaction`SELECT version, release_id FROM model_alias_versions
        WHERE project_id=${actor.projectId} AND alias=${alias} AND status='active' FOR UPDATE`;
      const currentVersion = current[0] ? Number(current[0].version) : 0;
      if (currentVersion !== input.expected_version) throw new AdminManagementError("version_conflict", 409);
      if (current[0]) {
        await transaction`UPDATE model_alias_versions SET status='superseded'
          WHERE project_id=${actor.projectId} AND alias=${alias} AND status='active'`;
      }
      const version = currentVersion + 1;
      const aliasVersionId = id("aliasver");
      await transaction`INSERT INTO model_alias_versions (
        id, project_id, alias, model_id, release_id, version, status, reason, created_by, created_at
      ) VALUES (
        ${aliasVersionId}, ${actor.projectId}, ${alias}, ${input.model_id}, ${input.release_id},
        ${version}, 'active', ${input.reason}, ${actor.actorId}, ${this.now().toISOString()}
      )`;
      await transaction`UPDATE model_releases SET accept_new_tasks=false WHERE model_id=${input.model_id}`;
      if (String(releases[0].dispatch_mode) === "direct_comfyui") {
        await transaction`UPDATE model_releases SET
            capabilities_status='verified',
            runtime_capabilities=${JSON.stringify(
              directRuntimeCapabilities(releases[0].runtime_capabilities ?? releases[0].manifest, releases[0].workflow_profile),
            )},
            accept_new_tasks=true
          WHERE id=${input.release_id}`;
      } else {
        await transaction`UPDATE model_releases SET accept_new_tasks=true WHERE id=${input.release_id}`;
      }
      await this.audit(transaction, actor, request, "model_alias.switch", "model_alias", alias, input.reason, {
        release_id: input.release_id,
        image_digest: releases[0].image_digest,
        previous_release_id: current[0]?.release_id ?? null,
      });
      return {
        status: 200,
        body: {
          id: aliasVersionId,
          object: "model.alias",
          alias,
          model_id: input.model_id,
          release_id: input.release_id,
          version,
          status: "active",
        },
      };
    });
  }

  private async previewRolloutSingle(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    input: Readonly<{
      release_id: string;
      pool_id: string;
      expected_pool_version: number;
      strategy: RolloutStrategy;
      reason: string;
    }>,
  ) {
    return this.mutate(actor, "rollouts:preview", idempotencyKey, input, async (transaction) => {
      const rows = await transaction`SELECT p.*, d.release_id AS deployment_release_id,
          source.model_id, source.alias,
          COALESCE(source.image_digest, target.image_digest) AS source_image_digest,
          target.image_digest AS target_image_digest,
          target.status AS target_status, target.manifest AS target_manifest,
          target.dispatch_mode AS target_dispatch_mode
        FROM model_pools p
        LEFT JOIN pool_deployments d ON d.pool_id=p.id
        LEFT JOIN model_releases source ON source.id=COALESCE(d.release_id, p.release_id)
        JOIN model_releases target ON target.id=${input.release_id}
          AND target.project_id=p.project_id
        WHERE p.id=${input.pool_id} AND p.project_id=${actor.projectId}
        FOR SHARE OF p, target`;
      const pool = rows[0];
      if (!pool) throw new AdminManagementError("rollout_target_not_found", 404);
      if (Number(pool.version) !== input.expected_pool_version) throw new AdminManagementError("version_conflict", 409);
      if (String(pool.status) !== "active") throw new AdminManagementError("rollout_pool_not_active", 422);
      if (String(pool.target_status) !== "approved") throw new AdminManagementError("approved_release_not_found", 422);
      if (String(pool.dispatch_mode ?? "worker_agent") !== String(pool.target_dispatch_mode ?? "worker_agent")) {
        throw new AdminManagementError("rollout_dispatch_mode_mismatch", 422);
      }
      const active = await transaction`SELECT id FROM model_rollouts WHERE pool_id=${input.pool_id}
        AND status IN ('pending','validating','rolling','paused','rolling_back') LIMIT 1`;
      if (active[0]) throw new AdminManagementError("rollout_already_active", 409);
      const policies = await transaction`SELECT policy_type FROM policy_versions
        WHERE pool_id=${input.pool_id} AND status='published' GROUP BY policy_type`;
      const policyTypes = new Set(policies.map((row) => String(row.policy_type)));
      if (!["capacity", "budget", "region", "retry"].every((type) => policyTypes.has(type))) {
        throw new AdminManagementError("release_policy_incomplete", 422);
      }
      const providerState = await transaction`SELECT latest_published_run_id, expires_at
        FROM provider_snapshot_state WHERE provider=${String(pool.provider)}`;
      if (
        !providerState[0]?.latest_published_run_id ||
        !providerState[0].expires_at ||
        new Date(providerState[0].expires_at as string | Date) <= this.now()
      ) {
        throw new AdminManagementError("provider_snapshot_stale", 503, true);
      }
      const targetManifest = pool.target_manifest as Record<string, unknown>;
      const requirements = targetManifest.resource_requirements as Record<string, unknown> | undefined;
      const gpuSkus = Array.isArray(requirements?.gpu_skus) ? requirements.gpu_skus.map(String) : [];
      if (gpuSkus.length > 0 && !gpuSkus.includes(String(pool.gpu_sku))) {
        throw new AdminManagementError("rollout_hardware_incompatible", 422);
      }
      if (Number(pool.gpu_count) < Math.max(1, Number(requirements?.gpu_count ?? 1))) {
        throw new AdminManagementError("rollout_gpu_count_incompatible", 422);
      }
      const inventory = await transaction`SELECT price_per_gpu_hour_minor, currency, available_replicas
        FROM provider_inventory WHERE provider=${String(pool.provider)} AND region_id=${String(pool.region_id)}
          AND gpu_sku=${String(pool.gpu_sku)} AND gpu_count=${Number(pool.gpu_count)}
        ORDER BY observed_at DESC LIMIT 1`;
      if (!inventory[0]) throw new AdminManagementError("rollout_inventory_unavailable", 503, true);
      if (String(inventory[0].currency) !== input.strategy.currency) {
        throw new AdminManagementError("rollout_currency_mismatch", 422);
      }
      if (Number(inventory[0].available_replicas) < input.strategy.max_surge) {
        throw new AdminManagementError("rollout_inventory_insufficient", 422);
      }
      const sourceReleaseId = pool.deployment_release_id ?? pool.release_id ?? null;
      const replicaCount = await transaction`SELECT count(*)::int AS count FROM replicas
        WHERE pool_id=${input.pool_id} AND (${sourceReleaseId}::text IS NULL OR release_id=${sourceReleaseId})
          AND desired_state<>'terminated' AND observed_state<>'terminated'`;
      const sourceReplicas = Number(replicaCount[0]?.count ?? 0);
      const pricePerHour = Number(inventory[0].price_per_gpu_hour_minor);
      const estimatedExtraCost =
        input.strategy.max_surge *
        pricePerHour *
        Number(pool.gpu_count) *
        Math.ceil(input.strategy.progress_deadline_seconds / 3600);
      if (estimatedExtraCost > input.strategy.maximum_extra_cost_minor) {
        throw new AdminManagementError("rollout_extra_cost_limit_exceeded", 422);
      }
      const createdAt = this.now();
      const expiresAt = new Date(createdAt.getTime() + 15 * 60 * 1000);
      const previewId = id("rolloutpreview");
      const snapshot = {
        provider_snapshot_run_id: providerState[0].latest_published_run_id,
        pool_version: Number(pool.version),
        source_replicas: sourceReplicas,
        available_replicas: Number(inventory[0].available_replicas),
        price_per_gpu_hour_minor: pricePerHour,
        gpu_count: Number(pool.gpu_count),
      };
      const impact = {
        estimated_extra_cost_minor: estimatedExtraCost,
        temporary_capacity_reduction: input.strategy.max_surge === 0 ? input.strategy.max_unavailable : 0,
        requires_queue_risk_acceptance: input.strategy.max_surge === 0,
        source_replicas: sourceReplicas,
        replacement_steps: Math.max(sourceReplicas, 1),
      };
      await transaction`INSERT INTO rollout_impact_previews (
          id, project_id, pool_id, source_release_id, target_release_id, pool_version,
          source_image_digest, target_image_digest, strategy, snapshot, impact, reason,
          created_by, created_at, expires_at
        ) VALUES (
          ${previewId}, ${actor.projectId}, ${input.pool_id}, ${sourceReleaseId}, ${input.release_id},
          ${Number(pool.version)}, ${String(pool.source_image_digest)}, ${String(pool.target_image_digest)},
          ${JSON.stringify(input.strategy)}, ${JSON.stringify(snapshot)}, ${JSON.stringify(impact)}, ${input.reason},
          ${actor.actorId}, ${createdAt.toISOString()}, ${expiresAt.toISOString()}
        )`;
      await this.audit(transaction, actor, request, "rollout.preview", "rollout_preview", previewId, input.reason, {
        pool_id: input.pool_id,
        source_release_id: sourceReleaseId,
        target_release_id: input.release_id,
        estimated_extra_cost_minor: estimatedExtraCost,
        currency: input.strategy.currency,
      });
      return {
        status: 201,
        body: {
          id: previewId,
          object: "rollout.preview",
          pool_id: input.pool_id,
          source_release_id: sourceReleaseId,
          target_release_id: input.release_id,
          source_image_digest: String(pool.source_image_digest),
          target_image_digest: String(pool.target_image_digest),
          pool_version: Number(pool.version),
          strategy: input.strategy,
          snapshot,
          impact,
          created_at: unix(createdAt),
          expires_at: unix(expiresAt),
        },
      };
    });
  }

  async previewRollout(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    input: Readonly<{
      release_id: string;
      pool_id?: string | undefined;
      target_pool_ids?: readonly string[] | undefined;
      expected_pool_version?: number | undefined;
      expected_pool_versions?: Readonly<Record<string, number>> | undefined;
      strategy: RolloutStrategy;
      reason: string;
    }>,
  ): Promise<{ status: number; body: Record<string, unknown>; replayed: boolean }> {
    const poolIds = input.target_pool_ids?.length ? [...input.target_pool_ids] : input.pool_id ? [input.pool_id] : [];
    if (poolIds.length <= 1) {
      return this.previewRolloutSingle(actor, request, idempotencyKey, {
        ...input,
        pool_id: poolIds[0] ?? "",
        expected_pool_version: input.expected_pool_version ?? input.expected_pool_versions?.[poolIds[0] ?? ""] ?? 0,
      });
    }
    const previews = [];
    for (const poolId of poolIds) {
      const result = await this.previewRolloutSingle(actor, request, `${idempotencyKey}:${poolId}`, {
        ...input,
        pool_id: poolId,
        expected_pool_version: input.expected_pool_versions?.[poolId] ?? 0,
      });
      previews.push(result.body);
    }
    return { status: 201, body: { object: "rollout.preview.batch", previews, target_release_id: input.release_id }, replayed: false };
  }

  private async createRolloutSingle(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    input: Readonly<{
      release_id: string;
      pool_id: string;
      preview_id: string;
      expected_pool_version: number;
      reason: string;
    }>,
  ) {
    return this.mutate(actor, "rollouts:create", idempotencyKey, input, async (transaction) => {
      const previews = await transaction`SELECT rp.*, target.model_id, target.alias, p.provider, p.region_id, p.gpu_sku,
          p.gpu_count,
          p.status AS pool_status, p.version AS current_pool_version
        FROM rollout_impact_previews rp
        JOIN model_pools p ON p.id=rp.pool_id
        JOIN model_releases target ON target.id=rp.target_release_id
        WHERE rp.id=${input.preview_id} AND rp.project_id=${actor.projectId}
        FOR UPDATE OF rp, p, target`;
      const preview = previews[0];
      if (!preview) throw new AdminManagementError("rollout_preview_not_found", 404);
      if (String(preview.pool_id) !== input.pool_id || String(preview.target_release_id) !== input.release_id) {
        throw new AdminManagementError("rollout_preview_mismatch", 409);
      }
      if (new Date(preview.expires_at as string | Date) <= this.now()) {
        throw new AdminManagementError("rollout_preview_expired", 409);
      }
      if (input.expected_pool_version > 0 &&
        (Number(preview.pool_version) !== input.expected_pool_version ||
          Number(preview.current_pool_version) !== input.expected_pool_version)) {
        throw new AdminManagementError("version_conflict", 409);
      }
      if (String(preview.pool_status) !== "active") throw new AdminManagementError("rollout_pool_not_active", 422);
      const rolloutId = id("rollout");
      const createdAt = this.now();
      const progress = {
        total_steps: Number((preview.impact as Record<string, unknown>).replacement_steps ?? 1),
        completed_steps: 0,
      };
      try {
        await transaction`INSERT INTO model_rollouts (
            id, project_id, pool_id, model_id, alias, provider, region_id, gpu_sku, gpu_count, preview_id,
            source_release_id, target_release_id, source_image_digest, target_image_digest,
            direction, status, strategy, progress, spent_extra_cost_minor, currency, reason,
            created_by, version, created_at, updated_at
          ) VALUES (
            ${rolloutId}, ${actor.projectId}, ${input.pool_id}, ${String(preview.model_id ?? "unknown")}, ${String(preview.alias ?? "pool")},
            ${String(preview.provider)}, ${String(preview.region_id)}, ${String(preview.gpu_sku)},
            ${Number(preview.gpu_count)}, ${input.preview_id},
            ${preview.source_release_id ?? null}, ${input.release_id}, ${String(preview.source_image_digest)},
            ${String(preview.target_image_digest)}, 'forward', 'pending', ${JSON.stringify(preview.strategy)},
            ${JSON.stringify(progress)}, 0, ${String((preview.strategy as Record<string, unknown>).currency)},
            ${input.reason}, ${actor.actorId}, 1, ${createdAt.toISOString()}, ${createdAt.toISOString()}
          )`;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "23505") {
          throw new AdminManagementError("rollout_already_active", 409);
        }
        throw error;
      }
      await transaction`INSERT INTO pool_deployments (
          pool_id, project_id, release_id, image_digest, accept_new_tasks, accept_existing_tasks, version, updated_at, created_at
        ) VALUES (
          ${input.pool_id}, ${actor.projectId}, ${input.release_id}, ${String(preview.target_image_digest)}, false, true, 1,
          ${createdAt.toISOString()}, ${createdAt.toISOString()}
        ) ON CONFLICT (pool_id) DO UPDATE SET
          release_id=EXCLUDED.release_id, image_digest=EXCLUDED.image_digest,
          accept_new_tasks=false, accept_existing_tasks=true,
          version=pool_deployments.version+1, updated_at=EXCLUDED.updated_at`;
      await transaction`UPDATE replicas SET desired_state='draining', version=version+1, updated_at=${createdAt.toISOString()}
        WHERE pool_id=${input.pool_id} AND release_id=${String(preview.source_release_id)}
          AND desired_state NOT IN ('draining','terminated')`;
      await transaction`UPDATE workers SET status='draining', updated_at=${createdAt.toISOString()}
        WHERE replica_id IN (SELECT id FROM replicas WHERE pool_id=${input.pool_id} AND release_id=${String(preview.source_release_id)})
          AND status NOT IN ('draining','drained','offline')`;
      await transaction`INSERT INTO rollout_events (
          id, rollout_id, rollout_version, event_type, actor_type, actor_id, reason, details, created_at
        ) VALUES (
          ${id("rolloutevent")}, ${rolloutId}, 1, 'rollout.created', 'admin_user', ${actor.actorId},
          ${input.reason}, ${JSON.stringify({ preview_id: input.preview_id, direction: "forward" })},
          ${createdAt.toISOString()}
        )`;
      await transaction`INSERT INTO outbox_events (
          id, aggregate_type, aggregate_id, aggregate_version, event_type, payload, trace_id, created_at
        ) VALUES (
          ${id("event")}, 'rollout', ${rolloutId}, 1, 'rollout.created.v1',
          ${JSON.stringify({ rollout_id: rolloutId, pool_id: input.pool_id, target_release_id: input.release_id })},
          ${request.traceId ?? request.requestId}, ${createdAt.toISOString()}
        )`;
      await this.audit(transaction, actor, request, "rollout.create", "rollout", rolloutId, input.reason, {
        pool_id: input.pool_id,
        source_release_id: preview.source_release_id ?? null,
        target_release_id: input.release_id,
        source_image_digest: preview.source_image_digest,
        target_image_digest: preview.target_image_digest,
      });
      return { status: 202, body: { id: rolloutId, object: "rollout", status: "pending", version: 1, progress } };
    });
  }

  async createRollout(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    input: Readonly<{
      release_id?: string | undefined;
      pool_id?: string | undefined;
      preview_id?: string | undefined;
      target_pool_ids?: readonly string[] | undefined;
      preview_ids?: readonly string[] | undefined;
      expected_pool_version?: number | undefined;
      reason: string;
    }>,
  ): Promise<{ status: number; body: Record<string, unknown>; replayed: boolean }> {
    const poolIds = input.target_pool_ids?.length ? [...input.target_pool_ids] : input.pool_id ? [input.pool_id] : [];
    const previewIds = input.preview_ids?.length ? [...input.preview_ids] : input.preview_id ? [input.preview_id] : [];
    if (poolIds.length <= 1) {
      return this.createRolloutSingle(actor, request, idempotencyKey, {
        release_id: input.release_id ?? "",
        pool_id: poolIds[0] ?? "",
        preview_id: previewIds[0] ?? "",
        expected_pool_version: input.expected_pool_version ?? 0,
        reason: input.reason,
      });
    }
    if (poolIds.length !== previewIds.length) throw new AdminManagementError("rollout_preview_mismatch", 409);
    const rollouts = [];
    for (let index = 0; index < poolIds.length; index += 1) {
      const result = await this.createRolloutSingle(actor, request, `${idempotencyKey}:${poolIds[index]}`, {
        release_id: input.release_id ?? "",
        pool_id: poolIds[index] ?? "",
        preview_id: previewIds[index] ?? "",
        expected_pool_version: input.expected_pool_version ?? 0,
        reason: input.reason,
      });
      rollouts.push(result.body);
    }
    return { status: 202, body: { object: "rollout.batch", rollouts }, replayed: false };
  }

  async reclaimReplicas(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    replicaIds: readonly string[],
    reason: string,
  ) {
    const ids = [...new Set(replicaIds)];
    return this.mutate(actor, "replicas:reclaim", idempotencyKey, { replica_ids: ids, reason }, async (transaction) => {
      if (ids.length === 0 || ids.length > 100) throw new AdminManagementError("invalid_replica_ids", 422);
      const rows = await transaction`SELECT r.id, r.provider, r.provider_resource_id, r.observed_state, r.desired_state,
          p.project_id, p.dispatch_mode
        FROM replicas r JOIN model_pools p ON p.id=r.pool_id
        WHERE r.id=ANY(${transaction.array(ids)}::text[]) AND p.project_id=${actor.projectId} FOR UPDATE`;
      if (rows.length !== ids.length) throw new AdminManagementError("replica_not_found", 404);
      const now = this.now();
      const operations: string[] = [];
      for (const row of rows) {
        if (!row.provider_resource_id) throw new AdminManagementError("replica_provider_resource_missing", 409);
        const active = await transaction`SELECT 1 FROM attempts WHERE replica_id=${String(row.id)}
          AND status IN ('reserved','leased','running','unknown') LIMIT 1`;
        if (active[0]) throw new AdminManagementError("replica_has_active_attempts", 409);
        const operationKey = `manual-reclaim:${String(row.id)}`;
        const requestHash = hash({ provider: String(row.provider), operation_type: "terminate", resource_type: "replica", resource_id: String(row.id), payload: { provider_resource_id: String(row.provider_resource_id) } });
        await transaction`UPDATE replicas SET desired_state='draining',
          observed_state='drained',
          version=version+1, updated_at=${now.toISOString()} WHERE id=${String(row.id)}`;
        await transaction`INSERT INTO provider_operations (
            id, project_id, provider, operation_key, operation_type, status, resource_type, resource_id,
            request_hash, retry_count, cost_minor, currency, error, desired_payload, next_attempt_at,
            maximum_attempts, version, created_at, updated_at
          ) VALUES (
            ${id("provider_operation")}, ${actor.projectId}, ${String(row.provider)}, ${operationKey}, 'terminate', 'pending',
            'replica', ${String(row.id)}, ${requestHash}, 0, 0, 'CNY', NULL,
            ${JSON.stringify({ provider_resource_id: String(row.provider_resource_id) })}, ${now.toISOString()},
            8, 1, ${now.toISOString()}, ${now.toISOString()}
          ) ON CONFLICT (operation_key) DO NOTHING`;
        operations.push(operationKey);
      }
      await this.audit(transaction, actor, request, "replica.reclaim", "replica", ids.join(","), reason, {
        replica_ids: ids,
        operation_keys: operations,
      });
      return {
        status: 202,
        body: { id: operations[0] ?? `replica-reclaim-${ids.length}`, object: "replica.reclaim", replica_ids: ids, operation_keys: operations },
      };
    });
  }

  private async controlRollout(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    rolloutId: string,
    action: "pause" | "resume" | "rollback",
    input: Readonly<{ expected_version: number; reason: string }>,
  ) {
    return this.mutate(actor, `rollouts:${action}:${rolloutId}`, idempotencyKey, input, async (transaction) => {
      const rows = await transaction`SELECT * FROM model_rollouts
        WHERE id=${rolloutId} AND project_id=${actor.projectId} FOR UPDATE`;
      const rollout = rows[0];
      if (!rollout) throw new AdminManagementError("rollout_not_found", 404);
      if (Number(rollout.version) !== input.expected_version) throw new AdminManagementError("version_conflict", 409);
      const current = String(rollout.status);
      const allowed =
        action === "pause"
          ? ["pending", "validating", "rolling", "rolling_back"]
          : action === "resume"
            ? ["paused"]
            : ["pending", "validating", "rolling", "paused", "completed", "failed"];
      if (!allowed.includes(current)) throw new AdminManagementError(`rollout_${action}_not_allowed`, 409);
      if (action === "rollback" && !rollout.source_release_id) {
        throw new AdminManagementError("rollout_rollback_source_missing", 422);
      }
      const nextStatus = action === "pause" ? "paused" : action === "resume" ? "pending" : "rolling_back";
      const nextVersion = input.expected_version + 1;
      const timestamp = this.now();
      await transaction`UPDATE model_rollouts SET
          status=${nextStatus}, direction=${action === "rollback" ? "rollback" : String(rollout.direction)},
          pause_code=${action === "pause" ? "operator_requested" : null},
          paused_at=${action === "pause" ? timestamp.toISOString() : null},
          rollback_requested_at=${action === "rollback" ? timestamp.toISOString() : rollout.rollback_requested_at},
          reason=${input.reason}, version=${nextVersion}, updated_at=${timestamp.toISOString()}, completed_at=NULL
        WHERE id=${rolloutId} AND version=${input.expected_version}`;
      if (action === "rollback") {
        // Rollback is scoped to the pool deployment. Model aliases are an
        // independent routing concern and are never changed by pool rollout.
        if (rollout.source_release_id) {
          const source = await transaction`SELECT image_digest FROM model_releases WHERE id=${String(rollout.source_release_id)}`;
          if (source[0]) {
            await transaction`INSERT INTO pool_deployments (
                pool_id, project_id, release_id, image_digest, accept_new_tasks, accept_existing_tasks, version, updated_at, created_at
              ) VALUES (
                ${String(rollout.pool_id)}, ${actor.projectId}, ${String(rollout.source_release_id)}, ${String(source[0].image_digest)}, false, true, 1,
                ${timestamp.toISOString()}, ${timestamp.toISOString()}
              ) ON CONFLICT (pool_id) DO UPDATE SET
                release_id=EXCLUDED.release_id, image_digest=EXCLUDED.image_digest,
                accept_new_tasks=false, accept_existing_tasks=true,
                version=pool_deployments.version+1, updated_at=EXCLUDED.updated_at`;
          }
        }
      }
      await transaction`INSERT INTO rollout_events (
          id, rollout_id, rollout_version, event_type, actor_type, actor_id, reason, details, created_at
        ) VALUES (
          ${id("rolloutevent")}, ${rolloutId}, ${nextVersion}, ${`rollout.${action}`}, 'admin_user',
          ${actor.actorId}, ${input.reason}, ${JSON.stringify({ previous_status: current, status: nextStatus })},
          ${timestamp.toISOString()}
        )`;
      await transaction`INSERT INTO outbox_events (
          id, aggregate_type, aggregate_id, aggregate_version, event_type, payload, trace_id, created_at
        ) VALUES (
          ${id("event")}, 'rollout', ${rolloutId}, ${nextVersion}, ${`rollout.${action}.v1`},
          ${JSON.stringify({ rollout_id: rolloutId, status: nextStatus, direction: action === "rollback" ? "rollback" : rollout.direction })},
          ${request.traceId ?? request.requestId}, ${timestamp.toISOString()}
        )`;
      await this.audit(transaction, actor, request, `rollout.${action}`, "rollout", rolloutId, input.reason, {
        previous_status: current,
        status: nextStatus,
        version: nextVersion,
      });
      return {
        status: action === "rollback" ? 202 : 200,
        body: {
          id: rolloutId,
          object: "rollout",
          status: nextStatus,
          direction: action === "rollback" ? "rollback" : rollout.direction,
          version: nextVersion,
        },
      };
    });
  }

  pauseRollout(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    rolloutId: string,
    input: Readonly<{ expected_version: number; reason: string }>,
  ) {
    return this.controlRollout(actor, request, idempotencyKey, rolloutId, "pause", input);
  }

  resumeRollout(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    rolloutId: string,
    input: Readonly<{ expected_version: number; reason: string }>,
  ) {
    return this.controlRollout(actor, request, idempotencyKey, rolloutId, "resume", input);
  }

  rollbackRollout(
    actor: ManagementActor,
    request: ManagementRequest,
    idempotencyKey: string,
    rolloutId: string,
    input: Readonly<{ expected_version: number; reason: string }>,
  ) {
    return this.controlRollout(actor, request, idempotencyKey, rolloutId, "rollback", input);
  }
}
