export type ComfyOutput = Readonly<{ filename: string; subfolder: string; type: string }>;

export class ComfyUiClient {
  private readonly baseUrl: string;
  constructor(baseUrl: string, private readonly fetcher: typeof fetch = fetch, private readonly timeoutMs = 30_000) {
    const parsed = new URL(baseUrl);
    if (!/[a-z]+:/.test(parsed.protocol) || parsed.username || parsed.password) throw new Error("invalid_endpoint");
    this.baseUrl = parsed.toString().replace(/\/$/, "");
  }
  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetcher(`${this.baseUrl}${path}`, { ...init, signal: controller.signal });
      if (!response.ok) throw new Error(`comfy_http_${response.status}`);
      return response;
    } finally {
      clearTimeout(timer);
    }
  }
  async probe(): Promise<Readonly<{ systemStats: unknown; objectInfo: unknown }>> {
    const [stats, info] = await Promise.all([this.request("/system_stats"), this.request("/object_info")]);
    return { systemStats: await stats.json(), objectInfo: await info.json() };
  }
  async upload(
    filename: string,
    bytes: Uint8Array,
    contentType = "application/octet-stream",
    kind: "image" | "video" | "audio" = "image",
  ): Promise<unknown> {
    const form = new FormData();
    form.append("image", new Blob([bytes.slice().buffer as ArrayBuffer], { type: contentType }), filename);
    form.append("overwrite", "true");
    // ComfyUI exposes one multipart input endpoint. The media kind is used by
    // the workflow loader node, not as a URL path (video/audio paths return 405).
    return this.request("/upload/image", { method: "POST", body: form }).then((response) => response.json());
  }
  async prompt(workflow: Record<string, unknown>, clientId: string): Promise<string> {
    const response = await this.request("/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: workflow, client_id: clientId }),
    });
    const body = (await response.json()) as { prompt_id?: unknown };
    if (typeof body.prompt_id !== "string" || !body.prompt_id) throw new Error("comfy_prompt_rejected");
    return body.prompt_id;
  }
  async history(promptId: string): Promise<Record<string, unknown> | undefined> {
    const response = await this.request(`/history/${encodeURIComponent(promptId)}`);
    const body = (await response.json()) as Record<string, unknown>;
    const item = body[promptId];
    return item && typeof item === "object" ? (item as Record<string, unknown>) : undefined;
  }
  async view(output: ComfyOutput): Promise<Uint8Array> {
    const query = new URLSearchParams({ filename: output.filename, subfolder: output.subfolder, type: output.type });
    return new Uint8Array(await (await this.request(`/view?${query}`)).arrayBuffer());
  }
  async interrupt(): Promise<void> {
    try {
      await this.request("/interrupt", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    } catch {
      // Interrupt is best effort; history remains the source for reconciliation.
    }
  }
}
