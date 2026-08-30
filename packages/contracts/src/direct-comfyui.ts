import { z } from "zod";

export const dispatchModeSchema = z.enum(["worker_agent", "direct_comfyui"]);
export type DispatchMode = z.infer<typeof dispatchModeSchema>;

export const workflowProfileSchema = z.enum([
  "minimax-h3-ref2va",
  "minimax-h3-fl2va-turbo4-direct",
]);

export const workerEndpointStatusSchema = z.enum(["active", "degraded", "unknown", "draining", "expired"]);
export const dispatchAttemptStatusSchema = z.enum([
  "pending",
  "uploading",
  "submitted",
  "polling",
  "downloading",
  "completed",
  "failed",
  "canceling",
  "canceled",
  "unknown",
]);

export const workerEndpointSchema = z
  .object({
    id: z.string().min(1),
    replica_id: z.string().min(1),
    provider_resource_id: z.string().min(1),
    scheme: z.enum(["http", "https"]),
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    base_url: z.string().url(),
    source: z.enum(["provider_remote_port", "manual", "discovered"]),
    status: workerEndpointStatusSchema,
    generation: z.number().int().positive(),
    last_probe_at: z.number().int().nonnegative().nullable(),
    last_success_at: z.number().int().nonnegative().nullable(),
    consecutive_failures: z.number().int().nonnegative(),
    expires_at: z.number().int().nonnegative().nullable(),
    created_at: z.number().int().nonnegative(),
    updated_at: z.number().int().nonnegative(),
  })
  .strict();

export const dispatchAttemptSchema = z
  .object({
    id: z.string().min(1),
    attempt_id: z.string().min(1),
    execution_key: z.string().min(1),
    endpoint_id: z.string().min(1),
    endpoint_generation: z.number().int().positive(),
    request_hash: z.string().regex(/^[0-9a-f]{64}$/),
    remote_prompt_id: z.string().nullable(),
    status: dispatchAttemptStatusSchema,
    retry_count: z.number().int().nonnegative(),
    last_error: z.record(z.string(), z.unknown()).nullable(),
    submitted_at: z.number().int().nonnegative().nullable(),
    last_polled_at: z.number().int().nonnegative().nullable(),
    completed_at: z.number().int().nonnegative().nullable(),
    created_at: z.number().int().nonnegative(),
    updated_at: z.number().int().nonnegative(),
  })
  .strict();

export const directComfyuiReleaseSchema = z
  .object({
    dispatch_mode: dispatchModeSchema.default("worker_agent"),
    workflow_profile: workflowProfileSchema.default("minimax-h3-ref2va"),
    comfyui_port: z.number().int().min(1).max(65535).default(8188),
    max_concurrency: z.number().int().positive().max(16).default(1),
    supported_profiles: z
      .object({
        resolutions: z.array(z.string().min(1)).max(32).default([]),
        durations_seconds: z.array(z.number().positive()).max(32).default([]),
        qualities: z.array(z.string().min(1)).max(32).default([]),
      })
      .strict()
      .default({ resolutions: [], durations_seconds: [], qualities: [] }),
  })
  .strict();

export const endpointProbeSchema = z.object({ reason: z.string().min(8).max(1000) }).strict();
export const dispatchCancelSchema = z.object({ reason: z.string().min(8).max(1000) }).strict();
