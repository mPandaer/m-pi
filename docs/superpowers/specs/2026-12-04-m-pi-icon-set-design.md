# 界面图标改用 lucide-react（2026-12-04）

## 现象

手机与桌面界面的图标一直是字形字符：`☰ ⋯ × ⚙ ↑ ■ ▸ ▾ ⓘ ◔ ✓ ✕ ＋ ★ ›`。
同一个字符在不同系统/浏览器里字体不同，粗细、基线、字面大小都对不齐：抽屉的 `⚙` 比文字高，`■` 比 `↑` 粗，`⋯` 在安卓浏览器里偏小。手机端改造后这类字符一下子多了十几个，风格已经压不住。

## 决策

引入 **lucide-react**（MIT，1.87.0，按需 tree-shake），并把图标收口到一个词汇表。

| 方案 | 结论 |
| --- | --- |
| **lucide-react** | 选它：1600+ 个图标，统一 24 网格描边风格，命名直观（`Menu`/`Square`/`ArrowUp`/`LoaderCircle`），`size` + `strokeWidth` 就能统一风格，只打包用到的图标 |
| @heroicons/react | 图标偏少，outline/solid 两套让尺寸选择变多 |
| react-icons | 一个包里塞几十套风格，容易混用 |
| 继续手写 SVG | 每个图标十几行，风格全靠自觉，图标一多就走样 |

**词汇表**：`client/src/core/ui/icons.tsx` 只 re-export 用到的图标，并给出统一的 `ICON_PROPS`
（`aria-hidden`、`focusable="false"`、`size: 16`、`strokeWidth: 1.7`）。
1.7 描边是为了和早期手写 SVG（复制、回形针，1.4–1.8）以及 13–20px 的字面大小对齐；lucide 默认 24px/2 在 16px 下会偏细。

**约定**：

- 图标一律从词汇表取，界面里不再出现图标字形字符。
- 纯图标按钮必须有 `aria-label`（沿用原有文案），图标本身对读屏隐藏。
- 每个图标带稳定的 `data-icon="..."`，测试与截图定位都用它，不依赖类名。
- 触控区不变：按钮继续保持 44px（手机）或原有尺寸，只换里面的图形。
- 带文字的按钮保留文字：「发送」「停止」「排队」「添加项目」「设置」「上一级」——图标只是附加，不改成纯图标。

**替换范围**（手机壳 + 共用叶子 + 桌面，一次做完，不留两套风格）：

| 位置 | 图标 |
| --- | --- |
| 会话头 ☰ / ⋯ | `Menu` / `MoreHorizontal` |
| 抽屉关闭 ×、折叠、行尾、浮动新建、添加项目、设置 | `X` / `ChevronRight`·`ChevronDown` / `MoreHorizontal` / `Plus` / `Settings` |
| 输入区：移除图片、排队、停止、发送、附件 | `X` / `Clock` / `Square`（实心）/ `ArrowUp` / `Paperclip` |
| 执行过程卡：运行中 / 完成 / 失败 / 展开 | `LoaderCircle`（转动）/ `Check` / `X` / `ChevronRight`（展开旋转 90°） |
| 子代理提示行 | `LoaderCircle`（转动） |
| 设置页与 magpie 页返回、信息 | `ArrowLeft` / `Info` |
| 模型列表当前项、默认项 | `Check` / `Star`（实心） |
| 图片预览关闭、排队气泡撤回 | `X` |
| 复制按钮（复制/成功/失败） | `Copy` / `Check` / `X`，保留 `data-icon` 与 `text-emerald-400`/`text-red-300` |
| 桌面：添加项目、新建会话、会话操作、目录、发送/停止/附件、刷新/重载 | `Plus` / `MoreHorizontal` / `ChevronRight` / `ArrowUp`·`Square`·`Paperclip` / `RotateCw`·`RefreshCw` |

**动作表与命令面板（同日追加）**

- `ActionSheetItem` 增加可选 `icon`，条目变成「图标 + 文字」两栏；会话动作表用 `Pencil` / `Power` / `Download` / `Trash2`，项目动作表用 `Plus` / `Settings` / `Trash2`。
- 命令面板每条命令前加图标：应用命令按 `action` 取（`Plus` 新建、`History` 恢复、`Pencil` 重命名、`Cpu` 模型、`Brain` 思考级别、`Minimize2` 压缩、`BarChart3` 统计、`Download` 导出、`Copy` 复制、`RotateCw` 重载、`HelpCircle` 帮助），其余按来源取（`Puzzle` 扩展、`FileText` 模板、`Sparkles` 技能、`Terminal` 兜底）。映射集中在 `client/src/core/ui/command-icons.tsx`，手机与桌面两个面板共用。
- 桌面会话菜单与项目菜单同样加图标，和手机的底部动作表保持一致。

## 非目标

- 不改按钮文案、触控区尺寸与布局。
- 不引入图标主题或双色/多粗细风格。

## 验收

- 单元测试：停止键同时有文字与 `svg[data-icon="stop"]`；排队键有 `queue`；当前模型打勾是 `svg[data-icon="current"]`；子代理提示行的运行标记是带 `animate-spin` 的 `svg[data-icon="running"]`；复制按钮的 `data-icon="copy"/"check"/"x"` 与颜色类不变。
- 返回按钮的可访问名从「← 设置 / ← 会话」变成「设置 / 会话」，相关单测与 e2e 选择器已同步。
- 全量 e2e 75 条通过；截图核对抽屉、运行中输入区与桌面三处。

## 已知限制

- 依赖 +1（`lucide-react`）。图标在构建期打进前端 bundle，运行时没有额外请求。
- lucide 是 24 网格，缩到 12–14px 时描边比旧手写 16 网格略细；目前靠 `strokeWidth: 1.7` 拉齐，个别小图标（12px 的步骤标记）仍比原来淡一点。
