import { expect, it } from "vitest";
import { LoginRateLimiter } from "../src/server/rate-limit.js";

it("5 次失败后拒绝，窗口过期后恢复，成功可重置", () => {
  let t = 0;
  const limiter = new LoginRateLimiter({ now: () => t });
  for (let i = 0; i < 5; i++) {
    expect(limiter.allow("1.2.3.4")).toBe(true);
    limiter.recordFailure("1.2.3.4");
  }
  expect(limiter.allow("1.2.3.4")).toBe(false);
  expect(limiter.allow("5.6.7.8")).toBe(true);
  t += 5 * 60 * 1000;
  expect(limiter.allow("1.2.3.4")).toBe(true);
});

it("reset 清空失败计数", () => {
  let t = 0;
  const limiter = new LoginRateLimiter({ now: () => t });
  for (let i = 0; i < 5; i++) limiter.recordFailure("a");
  expect(limiter.allow("a")).toBe(false);
  limiter.reset("a");
  expect(limiter.allow("a")).toBe(true);
});

it("自定义窗口与失败上限生效，IP 之间互相隔离", () => {
  let t = 1_000;
  const limiter = new LoginRateLimiter({ now: () => t, windowMs: 1_000, maxFailures: 2 });
  limiter.recordFailure("a");
  expect(limiter.allow("a")).toBe(true);
  limiter.recordFailure("a");
  expect(limiter.allow("a")).toBe(false);
  expect(limiter.allow("b")).toBe(true);
  t += 1_000;
  expect(limiter.allow("a")).toBe(true);
});

it("默认选项为 5 分钟 5 次失败", () => {
  const limiter = new LoginRateLimiter();
  for (let i = 0; i < 5; i++) {
    expect(limiter.allow("x")).toBe(true);
    limiter.recordFailure("x");
  }
  expect(limiter.allow("x")).toBe(false);
});
