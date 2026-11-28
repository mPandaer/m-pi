import { describe, expect, it } from "vitest";
import { assertNodeVersion, UnsupportedNodeError } from "../src/server/version.js";

describe("assertNodeVersion", () => {
  it("接受 22.19.0 及更新版本", () => {
    expect(() => assertNodeVersion("22.19.0")).not.toThrow();
    expect(() => assertNodeVersion("22.19.0-rc.1")).not.toThrow();
    expect(() => assertNodeVersion("23.0.0")).not.toThrow();
  });

  it("拒绝 22.19.0 之前的版本", () => {
    expect(() => assertNodeVersion("22.18.9")).toThrow(UnsupportedNodeError);
    expect(() => assertNodeVersion("20.11.0")).toThrow(UnsupportedNodeError);
  });
});
