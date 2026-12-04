import type { ReactNode } from "react";
import type { CommandInfo } from "@shared/session.js";
import {
  BarChart3,
  Brain,
  Copy,
  Cpu,
  Download,
  FileText,
  HelpCircle,
  History,
  ICON_PROPS,
  Minimize2,
  Pencil,
  Plus,
  Puzzle,
  RotateCw,
  Sparkles,
  Terminal,
} from "./icons.js";

/** 应用命令按动作给图标；其余命令按来源给图标（扩展 / 模板 / 技能）。 */
const APP_ICONS: Readonly<Record<string, ReactNode>> = {
  new: <Plus {...ICON_PROPS} data-icon="command-new" />,
  resume: <History {...ICON_PROPS} data-icon="command-resume" />,
  name: <Pencil {...ICON_PROPS} data-icon="command-name" />,
  model: <Cpu {...ICON_PROPS} data-icon="command-model" />,
  thinking: <Brain {...ICON_PROPS} data-icon="command-thinking" />,
  compact: <Minimize2 {...ICON_PROPS} data-icon="command-compact" />,
  session: <BarChart3 {...ICON_PROPS} data-icon="command-session" />,
  export: <Download {...ICON_PROPS} data-icon="command-export" />,
  copy: <Copy {...ICON_PROPS} data-icon="command-copy" />,
  reload: <RotateCw {...ICON_PROPS} data-icon="command-reload" />,
  help: <HelpCircle {...ICON_PROPS} data-icon="command-help" />,
};

const SOURCE_ICONS: Readonly<Record<CommandInfo["source"], ReactNode>> = {
  app: <Terminal {...ICON_PROPS} data-icon="command-app" />,
  extension: <Puzzle {...ICON_PROPS} data-icon="command-extension" />,
  prompt: <FileText {...ICON_PROPS} data-icon="command-prompt" />,
  skill: <Sparkles {...ICON_PROPS} data-icon="command-skill" />,
};

export function commandIcon(command: CommandInfo): ReactNode {
  const app = command.action === undefined ? undefined : APP_ICONS[command.action];
  return app ?? SOURCE_ICONS[command.source];
}
