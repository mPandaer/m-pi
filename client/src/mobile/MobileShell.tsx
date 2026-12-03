import { AppShell } from "../desktop/AppShell.js";

/** 临时实现：复用桌面壳，只为平台判定提供入口；手机壳在后续任务里替换。 */
export function MobileShell() {
  return (
    <div data-testid="mobile-shell" className="fixed inset-0">
      <AppShell />
    </div>
  );
}
