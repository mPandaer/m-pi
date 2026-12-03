import { useEffect } from "react";

export const APP_HEIGHT_VAR = "--mpi-app-height";
export const APP_TOP_VAR = "--mpi-app-top";

/**
 * 可视视口被压小的幅度超过这个值才当成软键盘。
 * 浏览器自己的地址栏 / 工具栏也有几十像素，不能一律跟着 offsetTop 走：
 * 有的手机浏览器在页面并没有滚动时也报一个非零 offsetTop，壳跟着下移，
 * 顶上就露出不属于 App 的一段页面底色。
 */
export const KEYBOARD_MIN_COVERED = 80;

/**
 * 把可视视口的高度与顶部偏移写进根元素的 CSS 变量，
 * 让固定壳跟随浏览器工具栏与软键盘收缩，而不是按 100vh 溢出。
 *
 * 只有软键盘这种“底部被盖住”的情况才让壳下移并收缩到可视区域；
 * 其余情况壳照布局视口铺满、贴住页面顶部，offsetTop 不参与定位。
 */
export function useAppHeight(): void {
  useEffect(() => {
    const root = document.documentElement;
    // 监听注册时的视口对象在卸载时用于摘除监听；同步时仍每次重新读取全局，
    // 这样测试替换 visualViewport 后不会读到旧值。
    const viewport = window.visualViewport;

    function sync(): void {
      const current = window.visualViewport;
      if (current) {
        // 布局视口：浏览器工具栏收放时会变，软键盘不会把它压小（iOS 尤其明显）。
        // jsdom 没有布局，clientHeight 为 0，用 innerHeight 兜底。
        const layoutHeight = root.clientHeight || window.innerHeight;
        const viewportHeight = Math.round(current.height);
        const offsetTop = Math.round(current.offsetTop);
        if (layoutHeight - viewportHeight > KEYBOARD_MIN_COVERED) {
          // 软键盘：整壳收缩到可视区域，并让开可视视口相对布局视口的顶部偏移。
          root.style.setProperty(APP_HEIGHT_VAR, `${viewportHeight}px`);
          root.style.setProperty(APP_TOP_VAR, `${offsetTop}px`);
          return;
        }
        // 没有软键盘：壳贴住页面顶部。可视视口自报的顶部偏移在这里不可信，
        // 但它的底边仍是我们知道的最低边界，补回高度让壳一直铺到页面底部。
        root.style.setProperty(
          APP_HEIGHT_VAR,
          `${Math.min(layoutHeight, viewportHeight + offsetTop)}px`,
        );
        root.style.setProperty(APP_TOP_VAR, "0px");
        return;
      }
      // 没有 visualViewport 时不留高度变量，让 CSS 的 100dvh 回退生效。
      root.style.removeProperty(APP_HEIGHT_VAR);
      root.style.setProperty(APP_TOP_VAR, "0px");
    }

    sync();
    viewport?.addEventListener("resize", sync);
    viewport?.addEventListener("scroll", sync);
    window.addEventListener("resize", sync);

    return () => {
      viewport?.removeEventListener("resize", sync);
      viewport?.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
      root.style.removeProperty(APP_HEIGHT_VAR);
      root.style.removeProperty(APP_TOP_VAR);
    };
  }, []);
}
