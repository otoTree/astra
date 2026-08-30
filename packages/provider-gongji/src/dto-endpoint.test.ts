import { describe, expect, test } from "bun:test";
import { parseGongjiRemotePorts } from "./dto.ts";

describe("Gongji remote port normalization", () => {
  test("extracts host, service port and scheme without retaining credentials", () => {
    expect(parseGongjiRemotePorts([{ url: "http://203.0.113.4:30001/", service_port: 8188 }])).toEqual([
      { scheme: "http", host: "203.0.113.4", port: 8188, baseUrl: "http://203.0.113.4:30001", source: "provider_remote_port" },
    ]);
  });
  test("ignores malformed or credential-bearing URLs", () => {
    expect(parseGongjiRemotePorts([{ url: "https://user:secret@example.invalid/", service_port: 8188 }, { url: "bad", service_port: 8188 }])).toEqual([]);
  });
});
