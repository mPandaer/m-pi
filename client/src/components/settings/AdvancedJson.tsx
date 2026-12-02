import { type ReactNode, useId, useState } from "react";

export interface AdvancedJsonProps {
  value: Record<string, unknown>;
  onChange(value: Record<string, unknown>): void;
  forbidden: readonly string[];
  label?: string;
  badge?: ReactNode;
  /** 文本是否能解析为对象；父表单据此阻止提交，避免保存上一次的有效值。 */
  onValidityChange?(valid: boolean): void;
}

function serialize(value: Record<string, unknown>): string {
  return Object.keys(value).length === 0 ? "" : JSON.stringify(value, null, 2);
}

/**
 * 高级 JSON 文本域：实时解析、语法错误提示、禁止覆盖表单键的冲突提示。
 * 目录等非表单键原样交给 `onChange`，保存时由服务端再次校验。
 */
export function AdvancedJson({
  value,
  onChange,
  forbidden,
  label = "高级 JSON",
  badge,
  onValidityChange,
}: AdvancedJsonProps) {
  const id = useId();
  const [text, setText] = useState(() => serialize(value));
  const [error, setError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<string[]>([]);

  function handleChange(next: string): void {
    setText(next);
    if (next.trim() === "") {
      setError(null);
      setConflicts([]);
      onChange({});
      onValidityChange?.(true);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(next);
    } catch {
      setError("JSON 语法错误");
      setConflicts([]);
      onValidityChange?.(false);
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      setError("高级 JSON 必须是对象");
      setConflicts([]);
      onValidityChange?.(false);
      return;
    }

    const record = parsed as Record<string, unknown>;
    setError(null);
    setConflicts(forbidden.filter((key) => Object.hasOwn(record, key)));
    onChange(record);
    onValidityChange?.(true);
  }

  return (
    <div className="mt-2">
      <label htmlFor={id} className="text-xs text-neutral-400">
        {label}
      </label>
      {badge}
      <textarea
        id={id}
        value={text}
        onChange={(event) => handleChange(event.target.value)}
        rows={4}
        spellCheck={false}
        placeholder="{}"
        className="mt-1 w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 font-mono text-xs text-neutral-200 outline-none focus:border-neutral-500"
      />
      {error === null ? null : (
        <p role="alert" className="mt-1 text-xs text-red-300">
          {error}
        </p>
      )}
      {conflicts.length === 0 ? null : (
        <p role="alert" className="mt-1 text-xs text-red-300">
          高级 JSON 不能覆盖表单字段：{conflicts.join("、")}
        </p>
      )}
    </div>
  );
}
