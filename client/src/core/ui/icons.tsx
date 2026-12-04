import type { LucideProps } from "lucide-react";

/**
 * 图标词汇表：所有界面图标都从这里取，不写字形字符（☰ ⋯ ↑ 这类）。
 * 用 lucide-react 的扁平描边图标，统一 16px、1.7 描边，
 * 与早期手写 SVG（复制、回形针等）的视觉重量一致。
 */
export {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  CircleX,
  Clock,
  Copy,
  Info,
  LoaderCircle,
  Menu,
  MoreHorizontal,
  Paperclip,
  Plus,
  RefreshCw,
  RotateCw,
  Settings,
  Square,
  Star,
  X,
} from "lucide-react";

/** 统一图标属性：对读屏隐藏，尺寸与描边默认 16px / 1.7。 */
export const ICON_PROPS = {
  "aria-hidden": true,
  focusable: "false",
  size: 16,
  strokeWidth: 1.7,
} as const satisfies Partial<LucideProps>;
