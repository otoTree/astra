import { describe, expect, test } from "bun:test";
import { assertOverrideKeys, buildFl2vaTurbo4Workflow, buildRef2vaWorkflow } from "./workflow.ts";

describe("H3 FL2VA turbo workflow", () => {
  test("keeps the fixed 4-step graph and applies only supported values", () => {
    const graph = buildFl2vaTurbo4Workflow({ prompt: "A test", width: 768, height: 768, length: 124, seed: 42, filenamePrefix: "astra/test" });
    expect(graph["12"]?.inputs).toMatchObject({ steps: 4, scheduler: "simple" });
    expect(graph["11"]?.inputs).toMatchObject({ sampler_name: "euler" });
    expect(graph["6"]?.inputs).toMatchObject({ width: 768, height: 768, length: 124 });
  });
  test("rejects illegal H3 frame lengths and arbitrary overrides", () => {
    expect(() => buildFl2vaTurbo4Workflow({ prompt: "x", width: 768, height: 768, length: 120, seed: 1, filenamePrefix: "x" })).toThrow("invalid_h3_length");
    expect(() => assertOverrideKeys({ steps: 8 })).toThrow("workflow_override_forbidden:steps");
  });
  test("builds fixed Ref2VA loader links for multiple references", async () => {
    const graph = await buildRef2vaWorkflow({ prompt: "x", width: 768, height: 432, length: 124, seed: 1, filenamePrefix: "x", audioMode: "reference", inputs: [
      { name: "a.png", role: "reference_image", type: "image" },
      { name: "b.png", role: "reference_image", type: "image" },
      { name: "c.mp4", role: "reference_video", type: "video" },
      { name: "d.wav", role: "reference_audio", type: "audio" },
    ] });
    expect(graph["6"]?.inputs).toMatchObject({ "ref_images.ref_image_0": ["100", 0], "ref_images.ref_image_1": ["101", 0], "ref_videos.ref_video_0": ["103", 0] });
    expect(graph["6"]?.inputs).toMatchObject({ "ref_video_audios.ref_video_audio_0": ["103", 1], "ref_audios.ref_audio_0": ["104", 0] });
    expect(graph["6"]?.class_type).toBe("MiniMaxH3ReferenceToVideo");
  });
});
