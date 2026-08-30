import { createHash } from "node:crypto";

export type Fl2vaInput = Readonly<{
  prompt: string;
  width: number;
  height: number;
  length: number;
  seed: number;
  filenamePrefix: string;
}>;
export type Ref2vaInput = Fl2vaInput & Readonly<{
  audioMode: "native" | "reference" | "lock_source" | "remix_source";
  inputs: readonly Readonly<{ name: string; role: string; type: "image" | "video" | "audio" }>[];
}>;

const allowedKeys = new Set(["prompt", "width", "height", "length", "seed", "filenamePrefix"]);
const validLength = (length: number): boolean => length >= 5 && (length - 5) % 17 === 0;

/** Convert requested seconds to the nearest legal H3 frame length at the fixed output FPS. */
export const h3FrameLengthForDuration = (durationSeconds: number, fps = 24): number => {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || !Number.isFinite(fps) || fps <= 0) {
    throw new Error("invalid_duration");
  }
  const requestedFrames = Math.max(5, Math.round(durationSeconds * fps));
  return Math.max(5, Math.ceil((requestedFrames - 5) / 17) * 17 + 5);
};

export const buildFl2vaTurbo4Workflow = (input: Fl2vaInput): Record<string, Record<string, unknown>> => {
  if (!input.prompt.trim() || input.prompt.length > 8000) throw new Error("invalid_prompt");
  if (!Number.isInteger(input.width) || !Number.isInteger(input.height) || input.width < 256 || input.height < 256)
    throw new Error("invalid_dimensions");
  if (!validLength(input.length)) throw new Error("invalid_h3_length");
  if (!Number.isSafeInteger(input.seed) || input.seed < 0) throw new Error("invalid_seed");
  if (!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){0,3}$/.test(input.filenamePrefix) || input.filenamePrefix.length > 96)
    throw new Error("invalid_filename_prefix");
  return {
    "1": { class_type: "UNETLoader", inputs: { unet_name: "minimax_h3_fl2va_pruned_int8_convrot.safetensors", weight_dtype: "default" } },
    "2": { class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors", strength_model: 1 } },
    "3": { class_type: "CLIPLoader", inputs: { clip_name: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors", type: "minimax" } },
    "4": { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_video_vae_fp16.safetensors" } },
    "5": { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_audio_vae_fp32.safetensors" } },
    "6": { class_type: "MiniMaxH3ImageToVideo", inputs: { clip: ["3", 0], prompt: input.prompt, width: input.width, height: input.height, length: input.length, vae: ["4", 0] } },
    "7": { class_type: "MiniMaxH3SigmaShift", inputs: { model: ["2", 0], shift_video: 12, shift_audio: 3 } },
    "9": { class_type: "RandomNoise", inputs: { noise_seed: input.seed } },
    "10": { class_type: "BasicGuider", inputs: { model: ["7", 0], conditioning: ["6", 0] } },
    "11": { class_type: "KSamplerSelect", inputs: { sampler_name: "euler" } },
    "12": { class_type: "BasicScheduler", inputs: { model: ["7", 0], scheduler: "simple", steps: 4, denoise: 1 } },
    "13": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["9", 0], guider: ["10", 0], sampler: ["11", 0], sigmas: ["12", 0], latent_image: ["6", 1] } },
    "14": { class_type: "VAEDecode", inputs: { samples: ["13", 0], vae: ["4", 0] } },
    "15": { class_type: "VAEDecodeAudio", inputs: { samples: ["13", 0], vae: ["5", 0] } },
    "16": { class_type: "CreateVideo", inputs: { images: ["14", 0], audio: ["15", 0], fps: 24 } },
    "17": { class_type: "SaveVideo", inputs: { video: ["16", 0], filename_prefix: input.filenamePrefix, format: "auto", codec: "auto" } },
  };
};

export const workflowHash = (workflow: unknown): string =>
  createHash("sha256").update(JSON.stringify(workflow, Object.keys(workflow as object).sort())).digest("hex");

export const assertOverrideKeys = (value: Record<string, unknown>): void => {
  for (const key of Object.keys(value)) if (!allowedKeys.has(key)) throw new Error(`workflow_override_forbidden:${key}`);
};

/** Build the fixed Ref2VA graph. Only media loader links and declared scalar fields are mutable. */
export const buildRef2vaWorkflow = async (input: Ref2vaInput): Promise<Record<string, Record<string, unknown>>> => {
  if (!input.prompt.trim() || input.prompt.length > 8000) throw new Error("invalid_prompt");
  if (!Number.isInteger(input.width) || !Number.isInteger(input.height) || input.width < 256 || input.height < 256) throw new Error("invalid_dimensions");
  if (!validLength(input.length)) throw new Error("invalid_h3_length");
  if (!Number.isSafeInteger(input.seed) || input.seed < 0) throw new Error("invalid_seed");
  // The external H3 image ships the official ReferenceToVideo node. Keep this
  // graph independent from the older Work-Fisher Ref2VA template because the
  // latter relies on custom nodes that are absent from the public image.
  const template: Record<string, Record<string, unknown>> = {
    "1": { class_type: "UNETLoader", inputs: { unet_name: "minimax_h3_fl2va_pruned_int8_convrot.safetensors", weight_dtype: "default" } },
    "2": { class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors", strength_model: 1 } },
    "3": { class_type: "CLIPLoader", inputs: { clip_name: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors", type: "minimax" } },
    "4": { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_video_vae_fp16.safetensors" } },
    "5": { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_audio_vae_fp32.safetensors" } },
    "6": { class_type: "MiniMaxH3ReferenceToVideo", inputs: {
      clip: ["3", 0], vae: ["4", 0], audio_vae: ["5", 0], prompt: input.prompt,
      width: input.width, height: input.height, length: input.length, ref_image_size: "match",
    } },
    "7": { class_type: "MiniMaxH3SigmaShift", inputs: { model: ["2", 0], shift_video: 12, shift_audio: 3 } },
    "8": { class_type: "RandomNoise", inputs: { noise_seed: input.seed } },
    "9": { class_type: "BasicGuider", inputs: { model: ["7", 0], conditioning: ["6", 0] } },
    "10": { class_type: "KSamplerSelect", inputs: { sampler_name: "euler" } },
    "11": { class_type: "BasicScheduler", inputs: { model: ["7", 0], scheduler: "simple", steps: 4, denoise: 1 } },
    "12": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["8", 0], guider: ["9", 0], sampler: ["10", 0], sigmas: ["11", 0], latent_image: ["6", 1] } },
    "13": { class_type: "VAEDecode", inputs: { samples: ["12", 0], vae: ["4", 0] } },
    "14": { class_type: "VAEDecodeAudio", inputs: { samples: ["12", 0], vae: ["5", 0] } },
    "15": { class_type: "CreateVideo", inputs: { images: ["13", 0], audio: ["14", 0], fps: 24 } },
    "16": { class_type: "SaveVideo", inputs: { video: ["15", 0], filename_prefix: input.filenamePrefix, format: "auto", codec: "auto" } },
  };
  const conditioning = template["6"]?.inputs as Record<string, unknown>;
  if (!conditioning) throw new Error("workflow_invalid");
  let imageIndex = 0;
  let videoIndex = 0;
  let audioIndex = 0;
  let nextNodeId = 100;
  for (const item of input.inputs) {
    const nodeId = String(nextNodeId++);
    const node = item.type === "image"
      ? { class_type: "LoadImage", inputs: { image: item.name }, _meta: { title: `Reference image ${imageIndex + 1}` } }
      : item.type === "video"
        ? { class_type: "LoadVideo", inputs: { file: item.name }, _meta: { title: `Reference video ${videoIndex + 1}` } }
        : { class_type: "LoadAudio", inputs: { audio: item.name }, _meta: { title: `Reference audio ${audioIndex + 1}` } };
    template[nodeId] = node;
    const link: [string, number] = [nodeId, 0];
    if (item.type === "image") {
      if (item.role === "first_frame") conditioning.first_frame = link;
      else if (item.role === "last_frame") conditioning.last_frame = link;
      else { if (imageIndex >= 9) throw new Error("too_many_reference_images"); conditioning[`ref_images.ref_image_${imageIndex}`] = link; imageIndex += 1; }
    } else if (item.type === "video") {
      if (videoIndex >= 3) throw new Error("too_many_reference_videos");
      const componentId = String(nextNodeId++);
      template[componentId] = { class_type: "GetVideoComponents", inputs: { video: link }, _meta: { title: `Reference video components ${videoIndex + 1}` } };
      conditioning[`ref_videos.ref_video_${videoIndex}`] = [componentId, 0];
      conditioning[`ref_video_audios.ref_video_audio_${videoIndex}`] = [componentId, 1];
      if (item.role === "source_video") conditioning.add_source_as_reference = true;
      videoIndex += 1;
    } else {
      if (audioIndex >= 3) throw new Error("too_many_reference_audio");
      if (item.role === "source_audio") { conditioning.drive_audio = link; conditioning.final_audio = link; }
      else if (item.role === "reference_video_audio") conditioning[`ref_video_audios.ref_video_audio_${audioIndex}`] = link;
      else conditioning[`ref_audios.ref_audio_${audioIndex}`] = link;
      audioIndex += 1;
    }
  }
  return template;
};
