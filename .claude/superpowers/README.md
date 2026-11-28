# Superpowers（项目内安装）

- **来源**：[obra/superpowers](https://github.com/obra/superpowers)
- **版本**：v7.0.2（commit `22f0b46`，2026-11-03）
- **安装日期**：2026-11-28
- **许可证**：MIT，见 [LICENSE](LICENSE)

## 装了什么

15 个 skill，完整复制到 [`.claude/skills/`](../skills/)（含各自的 `references/`、`scripts/` 等附属文件）：

brainstorming、diagnosing-superpowers、dispatching-parallel-agents、
executing-plans、finishing-a-development-branch、receiving-code-review、
requesting-code-review、subagent-driven-development、systematic-debugging、
test-driven-development、using-git-worktrees、using-superpowers、
verification-before-completion、writing-plans、writing-skills。

## 与上游的差异

1. 跨技能引用做了去命名空间处理：`superpowers:brainstorming` → `brainstorming`。
   上游以插件形式安装时技能带 `superpowers:` 前缀，项目内安装没有该前缀，
   不改会导致引用无法解析。
2. `SessionStart` hook 已接上：项目级 [`.claude/settings.json`](../settings.json) 在
   `startup` / `clear` / `compact` 时调用
   [`.claude/superpowers/hooks/session-start`](hooks/session-start)，
   把 `using-superpowers` 全文注入会话上下文。脚本改写自上游 `hooks/session-start`，
   读取路径指向 `.claude/skills`，只输出 Claude Code 的
   `hookSpecificOutput.additionalContext` 格式。
3. 没有安装 marketplace 元数据、Windows 的 `run-hook.cmd` 包装和 pi / 其他
   harness 的适配层（本机为 macOS/Linux）。

## 更新

```bash
tmp=$(mktemp -d) && git clone --depth 1 https://github.com/obra/superpowers.git "$tmp/repo"
rm -rf .claude/skills && mkdir -p .claude/skills
cp -R "$tmp/repo/skills/." .claude/skills/
find .claude/skills -name '*.md' -exec sed -i '' 's/superpowers://g' {} +
cp "$tmp/repo/LICENSE" .claude/superpowers/LICENSE
```

更新后请同步修改本文件里的版本号与 commit。
