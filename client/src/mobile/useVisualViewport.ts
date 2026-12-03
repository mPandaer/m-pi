import { useEffect, useState } from "react";

export interface VisualViewportBox {
  /** 取整后的可视视口高度：软键盘弹起时收缩。 */
  height: number;
  /** 可视视口相对布局视口的顶部偏移：软键盘把页面推上去时非零。 */
  offsetTop: number;
}

function readBox(): VisualViewportBox {
  const viewport = window.visualViewport;
  // 没有 visualViewport 的浏览器按窗口高度算，顶部偏移为 0。
  return {
    height: Math.round(viewport?.height ?? window.innerHeight),
    offsetTop: Math.round(viewport?.offsetTop ?? 0),
  };
}

/**
 * 可视视口的尺寸与偏移。底部浮层用它把自己钉在软键盘上方：
 * 只靠 `100dvh` 在键盘弹起时会把操作区顶到屏幕外。
 */
export function useVisualViewport(): VisualViewportBox {
  const [box, setBox] = useState(readBox);

  useEffect(() => {
    // 监听注册时的视口对象在卸载时用于摘除监听；同步时重新读取全局，
    // 这样测试替换 visualViewport 后不会读到旧值。
    const viewport = window.visualViewport;

    function sync(): void {
      const next = readBox();
      setBox((current) => current.height === next.height && current.offsetTop === next.offsetTop
        ? current
        : next);
    }

    sync();
    viewport?.addEventListener("resize", sync);
    viewport?.addEventListener("scroll", sync);
    window.addEventListener("resize", sync);

    return () => {
      viewport?.removeEventListener("resize", sync);
      viewport?.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
    };
  }, []);

  return box;
}
