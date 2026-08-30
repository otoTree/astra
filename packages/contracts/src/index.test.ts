import { describe, expect, test } from "bun:test";
import {
  apiKeyCreateSchema,
  apiKeyRevokeSchema,
  capabilitiesSchema,
  executionInputSchema,
  imageEditSchema,
  imageGenerationSchema,
  inputMediaTypeForContentType,
  modelDeleteSchema,
  modelUpdateSchema,
  outputManifestSchema,
  poolCreateSchema,
  poolDeleteSchema,
  poolUpdateSchema,
  providerCredentialRevokeSchema,
  providerCredentialUpdateSchema,
  providerSyncRequestSchema,
  regionPolicyConfigurationSchema,
  releaseCreateSchema,
  releaseManifestSchema,
  resolveVideoGenerationRequest,
  rolloutStrategySchema,
  rolloutPreviewSchema,
  rolloutCreateSchema,
  videoEditSchema,
  videoGenerationSchema,
  videoGenerationApiSchema,
} from "./index.ts";

describe("contracts", () => {
  test("accepts the shared 4 through 15 second request range", () => {
    expect(videoGenerationSchema.parse({ model: "h3", prompt: "x", aspect_ratio: "16:9", resolution: "0.4mp", duration: 5 })).toMatchObject({ duration: 5 });
    expect(videoGenerationSchema.parse({ model: "h3", prompt: "x", aspect_ratio: "16:9", resolution: "0.4mp", duration: 15 })).toMatchObject({ duration: 15 });
    expect(videoGenerationSchema.parse({ model: "h3", prompt: "x", aspect_ratio: "16:9", resolution: "0.4mp", duration: 4 })).toMatchObject({ duration: 4 });
    expect(() => videoGenerationApiSchema.parse({ model: "h3", prompt: "x", aspect_ratio: "16:9", resolution: "0.4mp", duration: 16 })).toThrow();
  });
  test("validates versioned model lifecycle mutations", () => {
    expect(
      modelUpdateSchema.parse({
        expected_version: 2,
        status: "disabled",
        description: "Internal video model",
        reason: "Take model out of service",
      }),
    ).toMatchObject({ expected_version: 2, status: "disabled" });
    expect(modelDeleteSchema.parse({ expected_version: 3, reason: "Permanently remove unused model" })).toEqual({
      expected_version: 3,
      reason: "Permanently remove unused model",
    });
    expect(() => modelDeleteSchema.parse({ expected_version: 3, reason: "short", force: true })).toThrow();
  });

  test("validates API Key management without accepting unknown scopes", () => {
    expect(
      apiKeyCreateSchema.parse({
        name: "production-client",
        scopes: ["generations:create", "tasks:read", "tasks:read"],
        expires_at: 1_800_000_000,
        reason: "Create production client key",
      }).scopes,
    ).toEqual(["generations:create", "tasks:read"]);
    expect(() =>
      apiKeyCreateSchema.parse({
        name: "invalid",
        scopes: ["admin:write"],
        reason: "Create invalid client key",
      }),
    ).toThrow();
    expect(() => apiKeyRevokeSchema.parse({ reason: "short" })).toThrow();
  });

  test("accepts image-driven release creation and validates environment variables", () => {
    expect(
      releaseCreateSchema.parse({
        model_id: "model_h3",
        source_image: "registry.example.test/team/h3:v1",
        environment: { H3_WEIGHT_ROOT: "/weights" },
        reason: "Register the H3 model image",
      }),
    ).toMatchObject({ environment: { H3_WEIGHT_ROOT: "/weights" }, maturity: "candidate" });
    expect(() =>
      releaseCreateSchema.parse({
        model_id: "model_h3",
        source_image: "registry.example.test/team/h3:v1",
        environment: { WORKER_RELEASE_ID: "release_override" },
        reason: "Register the H3 model image",
      }),
    ).toThrow();
    expect(() =>
      releaseCreateSchema.parse({
        model_id: "model_h3",
        source_image: "registry.example.test/team/h3:v1",
        environment: { HF_TOKEN: "secret" },
        reason: "Register the H3 model image",
      }),
    ).toThrow();
  });

  test("validates provider credential mutations without exposing response shapes", () => {
    expect(
      providerCredentialUpdateSchema.parse({ token: "gongji-token", reason: "Rotate Gongji access token" }),
    ).toEqual({
      token: "gongji-token",
      reason: "Rotate Gongji access token",
    });
    expect(
      providerCredentialRevokeSchema.parse({ expected_version: 2, reason: "Revoke compromised access token" }),
    ).toEqual({
      expected_version: 2,
      reason: "Revoke compromised access token",
    });
    expect(providerSyncRequestSchema.parse({ reason: "Refresh Gongji GPU inventory" })).toEqual({
      reason: "Refresh Gongji GPU inventory",
    });
    expect(() => providerSyncRequestSchema.parse({ reason: "sync", provider: "gongji" })).toThrow();
  });

  test("defaults rollout prewarm to enabled and accepts an explicit skip", () => {
    const base = {
      max_surge: 1,
      max_unavailable: 0,
      batch_size: 1,
      readiness_timeout_seconds: 1800,
      readiness_stability_seconds: 60,
      progress_deadline_seconds: 7200,
      pause_on_failure: true,
      maximum_failure_rate_basis_points: 500,
      maximum_duration_regression_basis_points: 2500,
      maximum_extra_cost_minor: 700,
      currency: "CNY",
      rollback_retention_seconds: 604800,
    };
    expect(rolloutStrategySchema.parse(base).skip_prewarm).toBe(false);
    expect(rolloutStrategySchema.parse({ ...base, skip_prewarm: true }).skip_prewarm).toBe(true);
  });

  test("accepts a mixed GPU pool grouped by provider regions", () => {
    expect(
      poolCreateSchema.parse({
        release_id: "release_h3",
        gpu_targets: [
          { provider: "gongji", region_id: "gongji:beijing", gpu_sku: "h20" },
          { provider: "gongji", region_id: "gongji:shanghai", gpu_sku: "5090" },
        ],
        execution_mode: "deployment",
        reason: "Create a mixed GPU deployment pool",
      }).gpu_targets,
    ).toHaveLength(2);
    expect(
      poolCreateSchema.parse({
        release_id: "release_h3",
        gpu_targets: [{ provider: "gongji", region_id: "gongji:zjsx-p1", gpu_sku: "4090-48G", gpu_count: 1 }],
        execution_mode: "deployment",
        reason: "Create a provider GPU pool",
      }).gpu_targets?.[0]?.gpu_sku,
    ).toBe("4090-48G");
    expect(
      poolUpdateSchema.parse({
        expected_version: 2,
        gpu_targets: [{ provider: "gongji", region_id: "gongji:beijing", gpu_sku: "h20" }],
        execution_mode: "batch",
        reason: "Move the disabled pool to batch capacity",
      }),
    ).toMatchObject({ expected_version: 2, execution_mode: "batch" });
    expect(poolDeleteSchema.parse({ expected_version: 3, reason: "Delete the unused disabled pool" })).toEqual({
      expected_version: 3,
      reason: "Delete the unused disabled pool",
    });
    expect(() => poolUpdateSchema.parse({ expected_version: 2, reason: "No effective pool changes" })).toThrow();
    expect(() => poolDeleteSchema.parse({ expected_version: 3, reason: "short", cascade: true })).toThrow();
  });

  test("keeps GPU pools independent from releases and supports multi-pool rollout", () => {
    const pool = poolCreateSchema.parse({
      gpu_targets: [{ provider: "gongji", region_id: "gongji:beijing", gpu_sku: "h20" }],
      execution_mode: "deployment",
      reason: "Create an unbound GPU resource pool",
    });
    expect(pool.release_id).toBeUndefined();
    const preview = rolloutPreviewSchema.parse({
      release_id: "release_video",
      target_pool_ids: ["pool_image", "pool_video"],
      expected_pool_versions: { pool_image: 2, pool_video: 4 },
      strategy: {
        max_surge: 1,
        max_unavailable: 0,
        batch_size: 1,
        readiness_timeout_seconds: 1800,
        readiness_stability_seconds: 60,
        progress_deadline_seconds: 7200,
        pause_on_failure: true,
        maximum_failure_rate_basis_points: 500,
        maximum_duration_regression_basis_points: 2500,
        maximum_extra_cost_minor: 100,
        currency: "CNY",
        rollback_retention_seconds: 604800,
      },
      reason: "Replace images across isolated GPU pools",
    });
    expect(preview.target_pool_ids).toHaveLength(2);
    expect(
      rolloutCreateSchema.parse({
        release_id: "release_video",
        target_pool_ids: ["pool_image", "pool_video"],
        preview_ids: ["preview_image", "preview_video"],
        reason: "Start independent pool image rollouts",
      }).target_pool_ids,
    ).toHaveLength(2);
  });

  test("accepts provider GPU SKU casing in release manifests", () => {
    expect(
      releaseManifestSchema.parse({
        worker_contract_version: "v1",
        modalities: ["video"],
        operations: ["generation"],
        capabilities: {},
        parameter_schema: {},
        output_contract: {},
        resource_requirements: { gpu_skus: ["4090-48G", "L40S"], gpu_memory_bytes: 1 },
        components: [],
        weights: [],
      }).resource_requirements.gpu_skus,
    ).toEqual(["4090-48G", "L40S"]);
    expect(
      regionPolicyConfigurationSchema.parse({
        allowed_regions: ["gongji:zjsx-p1"],
        max_price_per_gpu_hour_minor: 10000,
        completion_weight: 5,
        cost_weight: 5,
        failure_weight: 5,
        cold_start_weight: 5,
        transfer_weight: 5,
      }).allowed_regions,
    ).toEqual(["gongji:zjsx-p1"]);
  });

  test("accepts a valid video generation request", () => {
    const result = videoGenerationSchema.parse({
      model: "minimax-h3-10eros",
      prompt: "a slow camera move",
      aspect_ratio: "16:9",
      resolution: "0.7mp",
      duration: 15,
    });
    expect(result.priority).toBe("online");
    expect(result.input_files).toEqual([]);
  });

  test("accepts the Work-Fisher resolution tiers", () => {
    for (const resolution of ["0.7mp", "0.9mp"] as const) {
      const result = videoGenerationSchema.parse({
        model: "minimax-h3-work-fisher",
        prompt: "a slow camera move",
        aspect_ratio: "16:9",
        resolution,
        duration: 15,
      });
      expect(result.resolution).toBe(resolution);
    }
  });

  test("does not treat named video standards as resolution values", () => {
    for (const resolution of ["480p", "720p", "1080p"]) {
      expect(() =>
        videoGenerationSchema.parse({
          model: "minimax-h3-work-fisher",
          prompt: "a slow camera move",
          aspect_ratio: "16:9",
          resolution,
          duration: 15,
        }),
      ).toThrow();
    }
  });

  test("rejects an invalid aspect ratio", () => {
    expect(() =>
      videoGenerationSchema.parse({
        model: "h3",
        prompt: "x",
        aspect_ratio: "wide",
        resolution: "0.7mp",
        duration: 15,
      }),
    ).toThrow();
  });

  test("rejects client-controlled seed, fps, negative prompt and arbitrary URLs", () => {
    expect(() =>
      videoGenerationSchema.parse({
        model: "h3",
        prompt: "x",
        aspect_ratio: "16:9",
        resolution: "0.7mp",
        duration: 15,
        seed: 1,
      }),
    ).toThrow();
    expect(() =>
      videoGenerationSchema.parse({
        model: "h3",
        prompt: "x",
        aspect_ratio: "16:9",
        resolution: "0.7mp",
        duration: 15,
        fps: 24,
      }),
    ).toThrow();
    expect(() =>
      videoGenerationSchema.parse({
        model: "h3",
        prompt: "x",
        aspect_ratio: "16:9",
        resolution: "0.7mp",
        duration: 15,
        negative_prompt: "x",
      }),
    ).toThrow();
    expect(() =>
      videoGenerationSchema.parse({
        model: "h3",
        prompt: "x",
        aspect_ratio: "16:9",
        resolution: "0.7mp",
        duration: 15,
        input_files: [
          { file_id: "file_1", type: "image", role: "reference_image", url: "https://example.invalid/a.png" },
        ],
      }),
    ).toThrow();
  });

  test("accepts HTTPS URL sources while requiring exactly one source", () => {
    const request = videoGenerationApiSchema.parse({
      model: "h3", prompt: "x", aspect_ratio: "16:9", resolution: "0.7mp", duration: 5,
      input_files: [
        { url: "https://cdn.example.com/a.png", type: "image", role: "reference_image" },
        { url: "https://cdn.example.com/b.mp4", type: "video", role: "reference_video" },
        { url: "https://cdn.example.com/c.wav", type: "audio", role: "reference_audio" },
      ], audio: { mode: "reference" },
    });
    expect(request.input_files).toHaveLength(3);
    expect(() => videoGenerationApiSchema.parse({ model: "h3", prompt: "x", aspect_ratio: "16:9", resolution: "0.7mp", duration: 5, input_files: [{ file_id: "f", url: "https://cdn.example.com/a.png", type: "image", role: "reference_image" }] })).toThrow();
    expect(() => videoGenerationApiSchema.parse({ model: "h3", prompt: "x", aspect_ratio: "16:9", resolution: "0.7mp", duration: 5, input_files: [{ url: "http://cdn.example.com/a.png", type: "image", role: "reference_image" }] })).toThrow();
  });

  test("resolves system seed and release fps", () => {
    const request = videoGenerationSchema.parse({
      model: "h3",
      prompt: "x",
      aspect_ratio: "16:9",
      resolution: "0.7mp",
      duration: 15,
    });
    const resolved = resolveVideoGenerationRequest(request, {
      fps: 24,
      resolutionMatrix: { "16:9/0.7mp": { width: 1152, height: 640 } },
    });
    expect(resolved.fps).toBe(24);
    expect([resolved.width, resolved.height]).toEqual([1152, 640]);
    expect(Number.isSafeInteger(resolved.seed)).toBe(true);
  });

  test("rejects a resolution combination not declared by the release", () => {
    const request = videoGenerationSchema.parse({
      model: "h3",
      prompt: "x",
      aspect_ratio: "9:16",
      resolution: "0.7mp",
      duration: 15,
    });
    expect(() =>
      resolveVideoGenerationRequest(request, {
        fps: 24,
        resolutionMatrix: { "16:9/0.7mp": { width: 1152, height: 640 } },
      }),
    ).toThrow("model_capability_mismatch");
  });

  test("strictly binds input media type to role", () => {
    expect(() =>
      videoGenerationSchema.parse({
        model: "h3",
        prompt: "x",
        aspect_ratio: "16:9",
        resolution: "0.7mp",
        duration: 15,
        input_files: [{ file_id: "file_1", type: "audio", role: "reference_image" }],
      }),
    ).toThrow();
    const request = videoGenerationSchema.parse({
      model: "h3",
      prompt: "x",
      aspect_ratio: "16:9",
      resolution: "0.7mp",
      duration: 15,
      input_files: [{ file_id: "file_1", type: "audio", role: "reference_audio" }],
    });
    expect(request.input_files[0]?.type).toBe("audio");
  });

  test("strictly validates source audio mixing", () => {
    expect(() =>
      videoGenerationSchema.parse({
        model: "h3",
        prompt: "x",
        aspect_ratio: "16:9",
        resolution: "0.7mp",
        duration: 15,
        audio: { mode: "native", source_mix: 0.5 },
      }),
    ).toThrow();
    expect(() =>
      videoGenerationSchema.parse({
        model: "h3",
        prompt: "x",
        aspect_ratio: "16:9",
        resolution: "0.7mp",
        duration: 15,
        audio: { mode: "remix_source", source_mix: 0.5 },
        input_files: [{ file_id: "file_source", type: "audio", role: "source_audio" }],
      }),
    ).not.toThrow();
  });

  test("strictly separates generation and edit input roles", () => {
    expect(() =>
      imageGenerationSchema.parse({
        model: "image",
        prompt: "x",
        size: "1024x1024",
        input_files: [{ file_id: "file_1", type: "image", role: "mask" }],
      }),
    ).toThrow();
    expect(() =>
      imageEditSchema.parse({
        model: "image",
        prompt: "x",
        size: "1024x1024",
        input_files: [{ file_id: "file_1", type: "image", role: "reference_image" }],
      }),
    ).not.toThrow();
    expect(() =>
      videoEditSchema.parse({
        model: "h3",
        prompt: "x",
        aspect_ratio: "16:9",
        resolution: "0.7mp",
        duration: 15,
        input_files: [],
      }),
    ).toThrow();
  });

  test("maps only approved reference MIME types", () => {
    expect(inputMediaTypeForContentType("image/png")).toBe("image");
    expect(inputMediaTypeForContentType("video/mp4")).toBe("video");
    expect(inputMediaTypeForContentType("audio/mpeg")).toBe("audio");
    expect(inputMediaTypeForContentType("application/pdf")).toBeUndefined();
    expect(inputMediaTypeForContentType("image/svg+xml")).toBeUndefined();
  });

  test("requires a declared worker contract", () => {
    expect(() => capabilitiesSchema.parse({ contract_version: "1.0" })).toThrow();
  });

  test("rejects links and undeclared fields in a worker execution input", () => {
    expect(() =>
      executionInputSchema.parse({
        file_id: "file_1",
        type: "image",
        role: "reference_image",
        path: "/work/tasks/task_1/inputs/file_1.png",
        content_type: "image/png",
        size_bytes: 1,
        sha256: "0".repeat(64),
        url: "https://example.invalid/a.png",
      }),
    ).toThrow();
  });

  test("requires output provenance and execution usage", () => {
    expect(() =>
      outputManifestSchema.parse({
        execution_id: "execution_1",
        status: "completed",
        outputs: [
          {
            role: "result",
            path: "/work/tasks/attempt_1/outputs/result.mp4",
            content_type: "video/mp4",
            sha256: "0".repeat(64),
            size_bytes: 1,
            media: {},
            provenance: { producer: "model_app", transformations: ["platform_transcode"] },
          },
        ],
      }),
    ).toThrow();
  });
});
