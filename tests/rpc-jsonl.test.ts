import { expect, it } from "vitest";
import { createJsonlDecoder, encodeJsonl } from "../src/server/rpc/jsonl.js";

it("只在 LF 处分帧，CRLF 去掉尾部 CR", () => {
  const lines: string[] = [];
  const decode = createJsonlDecoder((line) => lines.push(line));
  decode(Buffer.from('{"a":1}\r\n{"b":2}\n'));
  expect(lines).toEqual(['{"a":1}', '{"b":2}']);
});

it("U+2028 / U+2029 不切帧，即便 chunk 落在字符中间", () => {
  const lines: string[] = [];
  const decode = createJsonlDecoder((line) => lines.push(line));
  const payload = `${JSON.stringify({ text: "A B C" })}\n`;
  const bytes = Buffer.from(payload);
  decode(bytes.subarray(0, 12));
  decode(bytes.subarray(12));
  expect(lines).toEqual([JSON.stringify({ text: "A B C" })]);
});

it("CRLF 跨 chunk 时不提前提交", () => {
  const lines: string[] = [];
  const decode = createJsonlDecoder((line) => lines.push(line));
  const bytes = Buffer.from('{"a":1}\r\n{"b":2}\n');
  decode(bytes.subarray(0, 8));
  expect(lines).toEqual([]);
  decode(bytes.subarray(8));
  expect(lines).toEqual(['{"a":1}', '{"b":2}']);
});

it("不完整帧保留到下一次 decode", () => {
  const lines: string[] = [];
  const decode = createJsonlDecoder((line) => lines.push(line));
  decode('{"a":');
  expect(lines).toEqual([]);
  decode('1}\n{"b":2}');
  expect(lines).toEqual(['{"a":1}']);
  decode("\n");
  expect(lines).toEqual(['{"a":1}', '{"b":2}']);
});

it("encodeJsonl 输出单行 JSON 并以 LF 结尾", () => {
  expect(encodeJsonl({ a: 1, b: "x" })).toBe('{"a":1,"b":"x"}\n');
  expect(encodeJsonl([1, 2])).toBe("[1,2]\n");
});
