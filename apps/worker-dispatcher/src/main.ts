import { createHash } from "node:crypto";
import { loadPublicApiConfig } from "@astra/config";
import { mediaValidationResponseSchema } from "@astra/contracts";
import { createDatabase, DirectDispatchRepository, RequestCipher } from "@astra/database";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "../../api/node_modules/@aws-sdk/client-s3";
import { DirectComfyuiDispatcher } from "./index.ts";
import { h3FrameLengthForDuration } from "./workflow.ts";

type Snapshot = Readonly<{
  request: Record<string, any>;
  execution: Record<string, any>;
}>;

const config = loadPublicApiConfig();
const database = createDatabase(config.DATABASE_URL);
const sql = database.client;
const cipher = new RequestCipher(config.ASTRA_REQUEST_ENCRYPTION_KEY);
const repository = new DirectDispatchRepository(sql);
const dispatcher = new DirectComfyuiDispatcher(repository);
const s3 = new S3Client({
  region: "us-east-1",
  forcePathStyle: true,
  endpoint: config.S3_ENDPOINT,
  credentials: { accessKeyId: config.S3_ACCESS_KEY, secretAccessKey: config.S3_SECRET_KEY },
});
const active = new Set<string>();
const allowedTaskIds = new Set(
  (process.env.ASTRA_DISPATCH_TASK_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
);
const logger = (event: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ component: "worker-dispatcher", event, ...fields }));

const bytesFromBody = async (body: unknown): Promise<Uint8Array> => {
  if (!body || typeof (body as { transformToByteArray?: unknown }).transformToByteArray !== "function") {
    throw new Error("s3_body_unavailable");
  }
  return new Uint8Array(await (body as { transformToByteArray: () => Promise<Uint8Array> }).transformToByteArray());
};

const validateStoredOutput = async (input: Readonly<{ fileId: string; objectKey: string; sizeBytes: number; sha256: string }>) => {
  let response: Response;
  try {
    response = await fetch(new URL("/internal/v1/media/validate", config.MEDIA_VALIDATOR_URL), {
      method: "POST",
      headers: { authorization: `Bearer ${config.MEDIA_VALIDATOR_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        file_id: input.fileId,
        object_key: input.objectKey,
        content_type: "video/mp4",
        size_bytes: input.sizeBytes,
        sha256: input.sha256,
      }),
      signal: AbortSignal.timeout(config.MEDIA_VALIDATOR_CLIENT_TIMEOUT_SECONDS * 1000),
    });
  } catch {
    throw new Error("media_validator_unavailable");
  }
  const body = await response.json().catch(() => undefined);
  if (!response.ok) {
    const code = body && typeof body === "object" && !Array.isArray(body)
      ? (body as { error?: { code?: unknown } }).error?.code
      : undefined;
    throw new Error(typeof code === "string" ? code : response.status >= 500 ? "media_validator_unavailable" : "media_validation_failed");
  }
  const parsed = mediaValidationResponseSchema.safeParse(body);
  if (!parsed.success || parsed.data.file_id !== input.fileId || parsed.data.media.media_type !== "video") {
    throw new Error("media_validator_unavailable");
  }
  return parsed.data.media;
};

const claimable = async (): Promise<Array<Record<string, unknown>>> => {
  const rows = await sql`SELECT a.id, a.task_id, a.execution_key, a.replica_id, t.project_id,
      t.request_ciphertext, t.model_release_id, r.alias AS model, e.id AS endpoint_id,
      e.base_url, e.generation
    FROM attempts a
    JOIN leases l ON l.attempt_id=a.id
    JOIN tasks t ON t.id=a.task_id
    JOIN model_releases r ON r.id=t.model_release_id
    JOIN model_pools p ON p.id=a.pool_id AND p.dispatch_mode='direct_comfyui'
    JOIN worker_endpoints e ON e.replica_id=a.replica_id AND e.status='active' AND e.port=8188
    WHERE a.status='reserved' AND l.status='reserved'
      AND (${allowedTaskIds.size === 0} OR t.id = ANY(${sql.array([...allowedTaskIds])}::text[]))
    ORDER BY a.created_at ASC LIMIT 8`;
  return rows as Array<Record<string, unknown>>;
};

const loadInputs = async (taskId: string, snapshot: Snapshot) => {
  const rows = await sql`SELECT f.filename, f.content_type, f.object_key, tf.role, tf.ordinal
    FROM task_files tf JOIN files f ON f.id=tf.file_id
    WHERE tf.task_id=${taskId} AND tf.direction='input' ORDER BY tf.ordinal`;
  const requested = Array.isArray(snapshot.request.input_files) ? snapshot.request.input_files : [];
  return Promise.all(
    (rows as Array<Record<string, unknown>>).map(async (row) => {
      const object = await s3.send(new GetObjectCommand({ Bucket: config.S3_BUCKET, Key: String(row.object_key) }));
      const bytes = await bytesFromBody(object.Body);
      const requestFile = requested.find((item) => String(item?.role) === String(row.role));
      const type = String(requestFile?.type ?? String(row.content_type).split("/")[0]) as "image" | "video" | "audio";
      return { bytes, filename: String(row.filename), contentType: String(row.content_type), type, role: String(row.role) };
    }),
  );
};

const dispatchOne = async (row: Record<string, unknown>): Promise<void> => {
  const attemptId = String(row.id);
  if (active.has(attemptId)) return;
  active.add(attemptId);
  try {
    const snapshot = cipher.open<Snapshot>(String(row.request_ciphertext));
    const execution = snapshot.execution;
    const video = snapshot.request;
    const references = await loadInputs(String(row.task_id), snapshot);
    const width = Number(execution.width);
    const height = Number(execution.height);
    const fps = Number(execution.fps ?? 24);
    const duration = Number(video.duration ?? 5);
    const length = Number(execution.length ?? h3FrameLengthForDuration(duration, fps));
    const prefix = `astra-real/${String(row.task_id)}`;
    logger("dispatch_start", { attempt_id: attemptId, task_id: row.task_id, replica_id: row.replica_id, references: references.length });
    await dispatcher.execute(
      {
        attemptId,
        endpointId: String(row.endpoint_id),
        prompt: String(video.prompt),
        width,
        height,
        length,
        seed: Number(execution.seed ?? Math.floor(Math.random() * 2 ** 31)),
        filenamePrefix: prefix,
        audioMode: String(video.audio?.mode ?? "native") as "native" | "reference" | "lock_source" | "remix_source",
        references,
      },
      {
        pollIntervalMs: 2_000,
        timeoutMs: 45 * 60_000,
        validateOutput: async (bytes) => {
          if (bytes.byteLength < 1024) throw new Error("output_too_small");
          const header = new TextDecoder().decode(bytes.slice(4, 8));
          if (header !== "ftyp") throw new Error("output_not_mp4");
        },
        uploadOutput: async (bytes, index, output) => {
          const sha256 = createHash("sha256").update(bytes).digest("hex");
          const key = `outputs/${String(row.project_id)}/${String(row.task_id)}/${attemptId}/${index}-${output.filename}`;
          await s3.send(new PutObjectCommand({ Bucket: config.S3_BUCKET, Key: key, Body: bytes, ContentType: "video/mp4", Metadata: { sha256 } }));
          try {
            const media = await validateStoredOutput({
              fileId: `output_${attemptId}_${index}`,
              objectKey: key,
              sizeBytes: bytes.byteLength,
              sha256,
            });
            return {
              filename: output.filename,
              contentType: "video/mp4",
              sizeBytes: bytes.byteLength,
              sha256,
              objectKey: key,
              media,
            };
          } catch (error) {
            await s3.send(new DeleteObjectCommand({ Bucket: config.S3_BUCKET, Key: key })).catch(() => undefined);
            throw error;
          }
        },
      },
    );
    logger("dispatch_complete", { attempt_id: attemptId, task_id: row.task_id });
  } catch (error) {
    await repository.failDirect(attemptId, {
      code: error instanceof Error ? error.message : "direct_dispatch_failed",
      message: error instanceof Error ? error.message : "direct_dispatch_failed",
    }).catch(() => undefined);
    logger("dispatch_error", { attempt_id: attemptId, task_id: row.task_id, error: error instanceof Error ? error.message : "unknown" });
  } finally {
    active.delete(attemptId);
  }
};

logger("started", {
  task_filter: allowedTaskIds.size > 0 ? "explicit_allowlist" : "all_reserved_direct_attempts",
  allowlisted_task_count: allowedTaskIds.size,
});
const metricsPort = Number(process.env.WORKER_DISPATCHER_METRICS_PORT ?? 4115);
if (!Number.isInteger(metricsPort) || metricsPort < 1 || metricsPort > 65535) {
  throw new Error("WORKER_DISPATCHER_METRICS_PORT must be a valid port");
}
const metricsServer = Bun.serve({
  port: metricsPort,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/health/live") return Response.json({ status: "live", component: "worker-dispatcher" });
    if (path === "/health/ready") return Response.json({ status: "ready", component: "worker-dispatcher" });
    return new Response("not_found", { status: 404 });
  },
});
const abort = new AbortController();
process.on("SIGINT", () => abort.abort());
process.on("SIGTERM", () => abort.abort());
while (!abort.signal.aborted) {
  try {
    const rows = await claimable();
    await Promise.all(rows.map((row) => dispatchOne(row)));
  } catch (error) {
    logger("poll_error", { error: error instanceof Error ? error.message : "unknown" });
  }
  await Bun.sleep(500);
}
metricsServer.stop(true);
await s3.destroy();
await sql.end();
