import type { ConnectionStatus } from "../core/socket.js";

export interface TakeoverBannerProps {
  connection: ConnectionStatus;
}

/**
 * 单连接被其它页面接管后显示提示；不提供自动重连。
 * 重新打开本页需要用户显式刷新或重新登录。
 */
export function TakeoverBanner({ connection }: TakeoverBannerProps) {
  if (connection !== "taken-over") return null;
  return (
    <div role="status" className="bg-amber-950/70 px-4 py-2 text-sm text-amber-200">
      已在另一处打开，本页已停止接收更新
    </div>
  );
}
