import { expect, it } from "vitest";
import { resolvePlatform } from "../../client/src/platform.js";

it("767 及以下归手机，768 及以上归桌面", () => {
  expect(resolvePlatform(767)).toBe("mobile");
  expect(resolvePlatform(768)).toBe("desktop");
  expect(resolvePlatform(390)).toBe("mobile");
});
