import { DirectDispatchRepository, type DirectOutput } from "@astra/database";
import { buildFl2vaTurbo4Workflow, buildRef2vaWorkflow, type Fl2vaInput } from "./workflow.ts";
import { ComfyUiClient, type ComfyOutput } from "./comfyui-client.ts";

export type DispatchInput = Fl2vaInput & Readonly<{ attemptId: string; endpointId: string; inputHash?: string; audioMode?: "native" | "reference" | "lock_source" | "remix_source"; references?: readonly Readonly<{ bytes: Uint8Array; filename: string; contentType: string; type: "image" | "video" | "audio"; role: string }>[] }>;
export type DispatchResult = Readonly<{ promptId: string; outputs: readonly Uint8Array[] }>;
export type OutputValidator = (bytes: Uint8Array, index: number) => Promise<void> | void;
export type OutputUploader = (bytes: Uint8Array, index: number, output: ComfyOutput) => Promise<DirectOutput>;

/** Active outbound dispatcher for experimental direct-comfyui Pools. */
export class DirectComfyuiDispatcher {
  constructor(
    private readonly repository: DirectDispatchRepository,
    private readonly sleep: (milliseconds: number) => Promise<void> = Bun.sleep,
  ) {}

  async execute(
    input: DispatchInput,
    options: Readonly<{ pollIntervalMs?: number; timeoutMs?: number; validateOutput?: OutputValidator; uploadOutput?: OutputUploader }> = {},
  ): Promise<DispatchResult> {
    const claim = await this.repository.claimReserved(
      input.attemptId,
      input.endpointId,
      input.inputHash ?? DirectDispatchRepository.requestHash(input),
    );
    if (!claim) throw new Error("dispatch_claim_conflict");
    const client = new ComfyUiClient(claim.endpoint.base_url);
    const uploadedInputs: Array<{ name: string; role: string; type: "image" | "video" | "audio" }> = [];
    if (input.references?.length) {
      for (const reference of input.references) {
        const uploaded = await client.upload(reference.filename, reference.bytes, reference.contentType, reference.type) as { name?: unknown; subfolder?: unknown };
        const name = typeof uploaded.name === "string" ? uploaded.name : reference.filename;
        uploadedInputs.push({ name: typeof uploaded.subfolder === "string" && uploaded.subfolder ? `${uploaded.subfolder}/${name}` : name, role: reference.role, type: reference.type });
      }
    }
    const workflow = uploadedInputs.length
      ? await buildRef2vaWorkflow({ ...input, audioMode: input.audioMode ?? "native", inputs: uploadedInputs })
      : buildFl2vaTurbo4Workflow(input);
    const clientId = `astra-${input.attemptId}`;
    await this.repository.updateDispatch(input.attemptId, { status: "submitted" });
    let promptId: string;
    try {
      promptId = await client.prompt(workflow, clientId);
      await this.repository.updateDispatch(input.attemptId, { status: "polling", remotePromptId: promptId, submittedAt: new Date() });
    } catch (error) {
      await this.repository.updateDispatch(input.attemptId, { status: "unknown", incrementRetry: true, error: { code: "prompt_submit_failed", message: error instanceof Error ? error.message : "unknown" } });
      await this.repository.failDirect(input.attemptId, {
        code: error instanceof Error ? error.message : "prompt_submit_failed",
        message: error instanceof Error ? error.message : "prompt_submit_failed",
      });
      throw error;
    }
    const deadline = Date.now() + (options.timeoutMs ?? 30 * 60_000);
    let history: Record<string, unknown> | undefined;
    while (Date.now() < deadline) {
      try {
        history = await client.history(promptId);
      } catch {
        history = undefined;
      }
      await this.repository.updateDispatch(input.attemptId, { status: "polling", lastPolledAt: new Date() });
      if (history) break;
      await this.sleep(options.pollIntervalMs ?? 1_000);
    }
    if (!history) {
      await this.repository.updateDispatch(input.attemptId, { status: "unknown", incrementRetry: true, error: { code: "history_timeout" } });
      throw new Error("history_timeout");
    }
    const outputs = extractOutputs(history);
    if (outputs.length === 0) {
      await this.repository.updateDispatch(input.attemptId, { status: "failed", error: { code: "comfy_output_missing" } });
      throw new Error("comfy_output_missing");
    }
    await this.repository.updateDispatch(input.attemptId, { status: "downloading" });
    const bytes = await Promise.all(outputs.map((output) => client.view(output)));
    const uploaded: DirectOutput[] = [];
    for (const [index, value] of bytes.entries()) {
      await options.validateOutput?.(value, index);
      const output = outputs[index];
      if (!output) throw new Error("comfy_output_missing");
      const result = await options.uploadOutput?.(value, index, output);
      if (result) uploaded.push(result);
    }
    if (uploaded.length > 0) await this.repository.completeDirect(input.attemptId, uploaded);
    await this.repository.updateDispatch(input.attemptId, { status: "completed", completedAt: new Date() });
    return { promptId, outputs: bytes };
  }

  async cancel(endpointBaseUrl: string, attemptId: string): Promise<void> {
    await new ComfyUiClient(endpointBaseUrl).interrupt();
    await this.repository.updateDispatch(attemptId, { status: "canceling" });
  }
}

const extractOutputs = (history: Record<string, unknown>): ComfyOutput[] => {
  const outputs = history.outputs;
  if (!outputs || typeof outputs !== "object") return [];
  const result: ComfyOutput[] = [];
  for (const node of Object.values(outputs as Record<string, unknown>)) {
    if (!node || typeof node !== "object") continue;
    for (const key of ["videos", "gifs", "images", "audio"]) {
      const values = (node as Record<string, unknown>)[key];
      if (!Array.isArray(values)) continue;
      for (const value of values) {
        if (!value || typeof value !== "object") continue;
        const item = value as Record<string, unknown>;
        if (typeof item.filename === "string") result.push({ filename: item.filename, subfolder: typeof item.subfolder === "string" ? item.subfolder : "", type: typeof item.type === "string" ? item.type : "output" });
      }
    }
  }
  return result;
};
