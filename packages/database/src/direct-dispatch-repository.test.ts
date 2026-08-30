import { describe, expect, test } from "bun:test";
import { DirectDispatchRepository } from "./direct-dispatch-repository.ts";

describe("DirectDispatchRepository.requestHash", () => {
  test("hashes media bytes by digest instead of expanding every byte", () => {
    const bytes = new Uint8Array(40 * 1024 * 1024);
    bytes[0] = 1;
    bytes[bytes.length - 1] = 2;
    const started = performance.now();
    const hash = DirectDispatchRepository.requestHash({
      attemptId: "attempt_test",
      references: [{ filename: "reference.png", bytes, type: "image" }],
    });
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("is stable for equal media and changes when media changes", () => {
    const first = DirectDispatchRepository.requestHash({ bytes: new Uint8Array([1, 2, 3]) });
    const equal = DirectDispatchRepository.requestHash({ bytes: new Uint8Array([1, 2, 3]) });
    const different = DirectDispatchRepository.requestHash({ bytes: new Uint8Array([1, 2, 4]) });
    expect(equal).toBe(first);
    expect(different).not.toBe(first);
  });
});
