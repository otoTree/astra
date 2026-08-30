import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { DistributionOciImageResolver, parseOciImageReference } from "./oci-image-resolver.ts";

const manifestBytes = Buffer.from(
  JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: `sha256:${"b".repeat(64)}`, size: 100 },
    layers: [],
  }),
);
const digest = `sha256:${createHash("sha256").update(manifestBytes).digest("hex")}`;

describe("OCI image resolver", () => {
  test("follows an anonymous bearer challenge and selects the linux amd64 manifest", async () => {
    const childBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: {
          mediaType: "application/vnd.oci.image.config.v1+json",
          digest: `sha256:${"a".repeat(64)}`,
          size: 100,
        },
        layers: [],
      }),
    );
    const childDigest = `sha256:${createHash("sha256").update(childBytes).digest("hex")}`;
    const indexBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [
          {
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            digest: `sha256:${"b".repeat(64)}`,
            platform: { architecture: "arm64", os: "linux" },
          },
          {
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            digest: childDigest,
            platform: { architecture: "amd64", os: "linux" },
          },
        ],
      }),
    );
    const indexDigest = `sha256:${createHash("sha256").update(indexBytes).digest("hex")}`;
    const requested: Array<{ url: string; authorization?: string }> = [];
    const resolver = new DistributionOciImageResolver({
      allowPlainHttp: false,
      fetch: async (input, init) => {
        const url = String(input);
        const authorization = new Headers(init?.headers).get("authorization") ?? undefined;
        requested.push({ url, ...(authorization ? { authorization } : {}) });
        if (url.endsWith("/manifests/v3") && !authorization) {
          return new Response(null, {
            status: 401,
            headers: {
              "www-authenticate":
                'Bearer realm="https://registry.example/token",service="registry.example",scope="repository:team/image:pull"',
            },
          });
        }
        if (url.startsWith("https://registry.example/token")) {
          expect(new URL(url).searchParams.get("service")).toBe("registry.example");
          expect(new URL(url).searchParams.get("scope")).toBe("repository:team/image:pull");
          return Response.json({ token: "anonymous-pull-token" });
        }
        if (url.endsWith("/manifests/v3")) {
          return new Response(indexBytes, {
            headers: {
              "content-type": "application/vnd.oci.image.index.v1+json",
              "docker-content-digest": indexDigest,
              "content-length": String(indexBytes.byteLength),
            },
          });
        }
        expect(url.endsWith(`/manifests/${childDigest}`)).toBe(true);
        expect(authorization).toBe("Bearer anonymous-pull-token");
        return new Response(childBytes, {
          headers: {
            "content-type": "application/vnd.oci.image.manifest.v1+json",
            "docker-content-digest": childDigest,
            "content-length": String(childBytes.byteLength),
          },
        });
      },
    });
    const result = await resolver.resolve("registry.example/team/image:v3");
    expect(result.digest).toBe(childDigest);
    expect(result.configDigest).toBe(childDigest);
    expect(requested.map((request) => request.url)).toEqual([
      "https://registry.example/v2/team/image/manifests/v3",
      "https://registry.example/token?service=registry.example&scope=repository%3Ateam%2Fimage%3Apull",
      "https://registry.example/v2/team/image/manifests/v3",
      `https://registry.example/v2/team/image/manifests/${childDigest}`,
    ]);
  });

  test("reads the Astra release contract from OCI annotations", async () => {
    const releaseManifest = {
      worker_contract_version: "v1",
      modalities: ["video"],
      operations: ["generation"],
      capabilities: {},
      parameter_schema: { type: "object", additionalProperties: false },
      output_contract: { media_types: ["video/mp4"] },
      resource_requirements: { gpu_skus: ["rtx5090"], gpu_count: 1, gpu_memory_bytes: 34359738368, concurrency: 1 },
      components: [],
      weights: [],
    };
    const annotated = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: {
          mediaType: "application/vnd.oci.image.config.v1+json",
          digest: `sha256:${"b".repeat(64)}`,
          size: 100,
        },
        layers: [],
        annotations: {
          "io.astra.release-manifest.v1": JSON.stringify(releaseManifest),
          "io.astra.workflow-sha256": "7".repeat(64),
        },
      }),
    );
    const annotatedDigest = `sha256:${createHash("sha256").update(annotated).digest("hex")}`;
    const resolver = new DistributionOciImageResolver({
      allowPlainHttp: false,
      fetch: async () =>
        new Response(annotated, {
          headers: {
            "content-type": "application/vnd.oci.image.manifest.v1+json",
            "docker-content-digest": annotatedDigest,
          },
        }),
    });
    const result = await resolver.resolve("registry.internal/team/model:v3");
    expect(result.releaseMetadata).toBeUndefined();
  });

  test("parses tags and pinned digests without registry heuristics", () => {
    expect(parseOciImageReference("registry.internal:5000/team/model:v3")).toEqual({
      registry: "registry.internal:5000",
      repository: "team/model",
      reference: "v3",
    });
    expect(parseOciImageReference(`registry.internal/team/model@${digest}`)).toEqual({
      registry: "registry.internal",
      repository: "team/model",
      reference: digest,
      pinnedDigest: digest,
    });
  });

  test("verifies the registry digest against exact manifest bytes", async () => {
    let requested = "";
    const resolver = new DistributionOciImageResolver({
      allowPlainHttp: true,
      fetch: async (input) => {
        requested = String(input);
        return new Response(manifestBytes, {
          headers: {
            "content-type": "application/vnd.oci.image.manifest.v1+json",
            "docker-content-digest": digest,
            "content-length": String(manifestBytes.byteLength),
          },
        });
      },
    });
    const result = await resolver.resolve("registry.internal:5000/team/model:v3");
    expect(requested).toBe("http://registry.internal:5000/v2/team/model/manifests/v3");
    expect(result.digest).toBe(digest);
    expect(result.configDigest).toBe(digest);
  });

  test("rejects forged digest headers and pinned digest changes", async () => {
    const forged = new DistributionOciImageResolver({
      allowPlainHttp: false,
      fetch: async () =>
        new Response(manifestBytes, {
          headers: {
            "content-type": "application/vnd.oci.image.manifest.v1+json",
            "docker-content-digest": `sha256:${"c".repeat(64)}`,
          },
        }),
    });
    await expect(forged.resolve("registry.internal/team/model:v3")).rejects.toThrow("oci_manifest_digest_mismatch");
    const valid = new DistributionOciImageResolver({
      allowPlainHttp: false,
      fetch: async () =>
        new Response(manifestBytes, {
          headers: {
            "content-type": "application/vnd.oci.image.manifest.v1+json",
            "docker-content-digest": digest,
          },
        }),
    });
    await expect(valid.resolve(`registry.internal/team/model@sha256:${"d".repeat(64)}`)).rejects.toThrow(
      "oci_pinned_digest_mismatch",
    );
  });
});
