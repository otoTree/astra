import { createHash } from "node:crypto";
import { AdminManagementError, type OciImageResolver, type ResolvedOciImage } from "@astra/database";

const manifestAccept = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
].join(", ");
const imageManifestMediaTypes = new Set([
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
]);
const imageIndexMediaTypes = new Set([
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
]);
const digestPattern = /^sha256:[0-9a-f]{64}$/;

type ParsedReference = Readonly<{ registry: string; repository: string; reference: string; pinnedDigest?: string }>;
type OciFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type BearerChallenge = Readonly<{ realm: string; service?: string; scope?: string }>;
type RegistryManifest = Readonly<{
  bytes: Uint8Array;
  digest: string;
  mediaType: string;
  document: Record<string, unknown>;
  bearerToken?: string;
}>;

const parseBearerChallenge = (header: string | null): BearerChallenge | undefined => {
  if (!header || !/^Bearer\s/i.test(header)) return undefined;
  const parameters: Record<string, string> = {};
  for (const match of header.matchAll(/([a-z][a-z0-9_]*)\s*=\s*"((?:\\.|[^"])*)"/gi)) {
    const name = match[1];
    const value = match[2];
    if (name && value !== undefined) parameters[name.toLowerCase()] = value.replace(/\\(.)/g, "$1");
  }
  const realm = parameters.realm;
  if (!realm) return undefined;
  return {
    realm,
    ...(parameters.service ? { service: parameters.service } : {}),
    ...(parameters.scope ? { scope: parameters.scope } : {}),
  };
};

export function parseOciImageReference(sourceImage: string): ParsedReference {
  const withoutScheme = sourceImage.replace(/^https?:\/\//, "");
  const slash = withoutScheme.indexOf("/");
  if (slash <= 0) throw new AdminManagementError("invalid_oci_image_reference", 422);
  const registry = withoutScheme.slice(0, slash);
  const remainder = withoutScheme.slice(slash + 1);
  const digestSeparator = remainder.lastIndexOf("@");
  if (digestSeparator > 0) {
    const repository = remainder.slice(0, digestSeparator);
    const digest = remainder.slice(digestSeparator + 1);
    if (!digestPattern.test(digest)) throw new AdminManagementError("invalid_oci_image_digest", 422);
    return { registry, repository, reference: digest, pinnedDigest: digest };
  }
  const lastSlash = remainder.lastIndexOf("/");
  const colon = remainder.lastIndexOf(":");
  const hasTag = colon > lastSlash;
  const repository = hasTag ? remainder.slice(0, colon) : remainder;
  const reference = hasTag ? remainder.slice(colon + 1) : "latest";
  if (!registry || !repository || !reference || /\s/.test(sourceImage)) {
    throw new AdminManagementError("invalid_oci_image_reference", 422);
  }
  return { registry, repository, reference };
}

export class DistributionOciImageResolver implements OciImageResolver {
  constructor(
    private readonly options: Readonly<{
      allowPlainHttp: boolean;
      bearerToken?: string;
      fetch?: OciFetch;
      timeoutMilliseconds?: number;
    }>,
  ) {}

  async resolve(sourceImage: string): Promise<ResolvedOciImage> {
    const parsed = parseOciImageReference(sourceImage);
    const protocol = this.options.allowPlainHttp ? "http" : "https";
    const manifestUrl = `${protocol}://${parsed.registry}/v2/${parsed.repository}/manifests/${parsed.reference}`;
    const index = await this.fetchManifest(manifestUrl);
    let manifest = index;
    if (imageIndexMediaTypes.has(index.mediaType)) {
      if (parsed.pinnedDigest && parsed.pinnedDigest !== index.digest) {
        throw new AdminManagementError("oci_pinned_digest_mismatch", 409);
      }
      const descriptor = this.selectPlatformManifest(index.document);
      manifest = await this.fetchManifest(
        `${protocol}://${parsed.registry}/v2/${parsed.repository}/manifests/${descriptor}`,
        index.bearerToken,
      );
    } else if (parsed.pinnedDigest && parsed.pinnedDigest !== index.digest) {
      throw new AdminManagementError("oci_pinned_digest_mismatch", 409);
    }
    if (!imageManifestMediaTypes.has(manifest.mediaType)) throw new AdminManagementError("invalid_oci_manifest", 422);
    // Only pin the registry digest. Business metadata in config, labels and
    // annotations is deliberately ignored; Release settings come from Admin.
    const configDigest = manifest.digest;
    return {
      sourceImage,
      digest: manifest.digest,
      mediaType: manifest.mediaType,
      configDigest,
      manifestSizeBytes: manifest.bytes.byteLength,
    };
  }

  private selectPlatformManifest(document: Record<string, unknown>): string {
    const manifests = document.manifests;
    if (!Array.isArray(manifests)) throw new AdminManagementError("invalid_oci_manifest", 422);
    const selected = manifests.find((candidate) => {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
      const descriptor = candidate as { digest?: unknown; platform?: { architecture?: unknown; os?: unknown } };
      return (
        typeof descriptor.digest === "string" &&
        digestPattern.test(descriptor.digest) &&
        descriptor.platform?.architecture === "amd64" &&
        descriptor.platform?.os === "linux"
      );
    }) as { digest: string } | undefined;
    if (!selected) throw new AdminManagementError("oci_platform_manifest_not_found", 422);
    return selected.digest;
  }

  private async fetchManifest(url: string, bearerToken?: string): Promise<RegistryManifest> {
    const fetcher = this.options.fetch ?? globalThis.fetch;
    let token = bearerToken ?? this.options.bearerToken;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let response: Response;
      try {
        response = await fetcher(url, {
          headers: {
            accept: manifestAccept,
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          redirect: "error",
          signal: AbortSignal.timeout(this.options.timeoutMilliseconds ?? 5_000),
        });
      } catch {
        throw new AdminManagementError("oci_registry_unavailable", 503, true);
      }
      if (response.status === 401 && attempt === 0) {
        const challenge = parseBearerChallenge(response.headers.get("www-authenticate"));
        if (!challenge) throw new AdminManagementError("oci_registry_access_denied", 422);
        token = await this.fetchBearerToken(challenge);
        continue;
      }
      if (response.status === 401 || response.status === 403)
        throw new AdminManagementError("oci_registry_access_denied", 422);
      if (response.status === 404) throw new AdminManagementError("oci_image_not_found", 404);
      if (!response.ok) throw new AdminManagementError("oci_registry_unavailable", 503, true);
      const declaredLength = Number(response.headers.get("content-length") ?? 0);
      if (declaredLength > 1024 * 1024) throw new AdminManagementError("oci_manifest_too_large", 422);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > 1024 * 1024)
        throw new AdminManagementError("invalid_oci_manifest", 422);
      const computedDigest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      const digest = response.headers.get("docker-content-digest")?.toLowerCase();
      if (!digest || !digestPattern.test(digest) || digest !== computedDigest) {
        throw new AdminManagementError("oci_manifest_digest_mismatch", 422);
      }
      let document: Record<string, unknown>;
      try {
        document = JSON.parse(Buffer.from(bytes).toString("utf8")) as Record<string, unknown>;
      } catch {
        throw new AdminManagementError("invalid_oci_manifest", 422);
      }
      const mediaType =
        typeof document.mediaType === "string"
          ? document.mediaType
          : response.headers.get("content-type")?.split(";")[0];
      if (!mediaType || (!imageManifestMediaTypes.has(mediaType) && !imageIndexMediaTypes.has(mediaType))) {
        throw new AdminManagementError("invalid_oci_manifest", 422);
      }
      return { bytes, digest, mediaType, document, ...(token ? { bearerToken: token } : {}) };
    }
    throw new AdminManagementError("oci_registry_access_denied", 422);
  }

  private async fetchBearerToken(challenge: BearerChallenge): Promise<string> {
    let realm: URL;
    try {
      realm = new URL(challenge.realm);
    } catch {
      throw new AdminManagementError("oci_registry_access_denied", 422);
    }
    if (!["http:", "https:"].includes(realm.protocol) || realm.username || realm.password) {
      throw new AdminManagementError("oci_registry_access_denied", 422);
    }
    if (realm.protocol === "http:" && !this.options.allowPlainHttp) {
      throw new AdminManagementError("oci_registry_access_denied", 422);
    }
    if (challenge.service) realm.searchParams.set("service", challenge.service);
    if (challenge.scope) realm.searchParams.set("scope", challenge.scope);
    let response: Response;
    try {
      response = await (this.options.fetch ?? globalThis.fetch)(realm, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(this.options.timeoutMilliseconds ?? 5_000),
      });
    } catch {
      throw new AdminManagementError("oci_registry_unavailable", 503, true);
    }
    if (response.status === 401 || response.status === 403)
      throw new AdminManagementError("oci_registry_access_denied", 422);
    if (!response.ok) throw new AdminManagementError("oci_registry_unavailable", 503, true);
    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (declaredLength > 1024 * 1024) throw new AdminManagementError("oci_registry_token_too_large", 422);
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new AdminManagementError("oci_registry_access_denied", 422);
    }
    const token =
      payload && typeof payload === "object"
        ? ((payload as { token?: unknown; access_token?: unknown }).token ??
          (payload as { token?: unknown; access_token?: unknown }).access_token)
        : undefined;
    if (typeof token !== "string" || token.length < 16 || token.length > 64 * 1024) {
      throw new AdminManagementError("oci_registry_access_denied", 422);
    }
    return token;
  }
}
