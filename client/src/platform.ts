export const MOBILE_MAX_WIDTH = 767;

/** 只按宽度判定；一次加载内结果不再变化。 */
export function resolvePlatform(width: number): "mobile" | "desktop" {
  return width <= MOBILE_MAX_WIDTH ? "mobile" : "desktop";
}

export function currentPlatform(): "mobile" | "desktop" {
  return resolvePlatform(window.innerWidth);
}
