import { PutObjectCommand, S3Client } from "../apps/api/node_modules/@aws-sdk/client-s3";
import { loadPublicApiConfig } from "@astra/config";
import { createDatabase, DirectDispatchRepository, TaskService } from "@astra/database";
import { DirectComfyuiDispatcher } from "../apps/worker-dispatcher/src/index.ts";
import { createHash } from "node:crypto";

const config = loadPublicApiConfig();
const database = createDatabase(config.DATABASE_URL);
const sql = database.client;
const releaseId = "release_01a04e70-4b5c-7001-9039-b3789d4f784f";
const replicaId = "replica_01a04e70-ff83-7001-a827-7ad78a6b8484";

const taskService = new TaskService(sql, { requestEncryptionKey: config.ASTRA_REQUEST_ENCRYPTION_KEY, enforceAdmission: false });
const created = await taskService.create(
  { organizationId: "org_local", projectId: "project_local" },
  {
    model: releaseId,
    aspect_ratio: "16:9",
    resolution: "0.5mp",
    duration: 5,
    input_files: [],
    audio: { mode: "native" },
    model_options: {},
  },
  "video",
  "generation",
  "/real-direct-dispatch",
  `real-direct-${Date.now()}`,
  `trace_real_direct_${Date.now()}`,
);
const taskId = created.task.id;
console.log(JSON.stringify({ event: "task_created", task_id: taskId }));

let attempt: { id: string; execution_key: string; replica_id: string; lease_id: string } | undefined;
for (let i = 0; i < 120; i += 1) {
  const rows = await sql`SELECT a.id, a.execution_key, a.replica_id, l.id AS lease_id FROM attempts a
    JOIN leases l ON l.attempt_id=a.id WHERE a.task_id=${taskId} ORDER BY a.created_at DESC LIMIT 1`;
  if (rows[0]) {
    attempt = rows[0] as typeof attempt;
    break;
  }
  await Bun.sleep(500);
}
if (!attempt) throw new Error("scheduler_did_not_reserve");
const endpoints = await sql`SELECT id, port FROM worker_endpoints WHERE replica_id=${replicaId} AND port=8188 AND status='active' ORDER BY generation DESC LIMIT 1`;
const endpoint = endpoints[0];
if (!endpoint) throw new Error("comfyui_endpoint_missing");

const repo = new DirectDispatchRepository(sql);
const dispatcher = new DirectComfyuiDispatcher(repo);
const s3 = new S3Client({
  region: "us-east-1",
  forcePathStyle: true,
  endpoint: config.S3_ENDPOINT,
  credentials: { accessKeyId: config.S3_ACCESS_KEY, secretAccessKey: config.S3_SECRET_KEY },
});
const result = await dispatcher.execute(
  {
    attemptId: String(attempt.id),
    endpointId: String(endpoint.id),
    prompt: "A cinematic aerial view of a futuristic coastal city at sunrise, stable camera, detailed architecture",
    width: 768,
    height: 432,
    length: 124,
    seed: 20260830,
    filenamePrefix: `astra-real-dispatch/${taskId}`,
  },
  {
    pollIntervalMs: 1_000,
    timeoutMs: 30 * 60_000,
    validateOutput: async (bytes) => {
      if (bytes.length < 1024 || String.fromCharCode(...bytes.slice(4, 8)) !== "ftyp") throw new Error("output_validation_failed");
    },
    uploadOutput: async (bytes, index, output) => {
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const objectKey = `outputs/project_local/${taskId}/${attempt?.id ?? "unknown-attempt"}/${index}-${output.filename}`;
      await s3.send(new PutObjectCommand({ Bucket: config.S3_BUCKET, Key: objectKey, Body: bytes, ContentType: "video/mp4", Metadata: { sha256 } }));
      return {
        filename: output.filename,
        contentType: "video/mp4",
        sizeBytes: bytes.byteLength,
        sha256,
        objectKey,
        media: { media_type: "video", container: "mp4", width: 768, height: 432, duration_seconds: 5.167, fps: 24, audio_channels: 2 },
      };
    },
  },
);
await s3.destroy();
const final = await sql`SELECT t.status AS task_status, a.status AS attempt_status, l.status AS lease_status,
    d.status AS dispatch_status, d.remote_prompt_id, f.object_key, f.size_bytes, f.sha256
  FROM tasks t JOIN attempts a ON a.task_id=t.id JOIN leases l ON l.attempt_id=a.id
  LEFT JOIN dispatch_attempts d ON d.attempt_id=a.id
  LEFT JOIN task_files tf ON tf.task_id=t.id AND tf.direction='output'
  LEFT JOIN files f ON f.id=tf.file_id WHERE t.id=${taskId} ORDER BY tf.ordinal LIMIT 1`;
console.log(JSON.stringify({ event: "real_direct_dispatch_completed", task_id: taskId, attempt_id: attempt.id, prompt_id: result.promptId, final: final[0] ?? null }));
await sql.end();
