import { HttpError } from "./http-errors.js";

const MAX_DISPLAY_NAME_LENGTH = 100;

export function validateDisplayName(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid-body", "名称不合法");
  }
  const name = value.trim();
  if (
    name.length === 0 ||
    name.length > MAX_DISPLAY_NAME_LENGTH ||
    name.includes("\n") ||
    name.includes("\r")
  ) {
    throw new HttpError(400, "invalid-body", "名称不合法");
  }
  return name;
}
