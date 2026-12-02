import { useEffect } from "react";

export const APP_HEIGHT_VAR = "--mpi-app-height";
export const APP_TOP_VAR = "--mpi-app-top";

/**
 * 把可视视口的高度与顶部偏移写进根元素的 CSS 变量，
 * 让固定壳跟随浏览器工具栏与软键盘收缩，而不是按 100vh 溢出。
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
        root.style.setProperty(APP_HEIGHT_VAR, `${Math.round(current.height)}px`);
        root.style.setProperty(APP_TOP_VAR, `${Math.round(current.offsetTop)}px`);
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
