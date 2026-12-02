/** pi 内置供应商支持的凭据种类。空数组表示只能靠 pi 自己的登录或云端凭据。 */
export type BuiltinAuth = "apiKey" | "subscription";

export interface BuiltinMeta {
  name: string;
  auth: BuiltinAuth[];
  /** 主 Key 的环境变量名。 */
  env?: string;
  /** 除 Key 外还必须在服务环境里有的变量。 */
  requires?: string[];
  /** 给用户看的补充说明。 */
  note?: string;
}

export type BuiltinForm = "configurable" | "semi-auto" | "read-only";

/**
 * pi 的目录数据只有模型，没有显示名与认证方式，m-pi 自带这张表。
 * id 与 `@earendil-works/pi-ai/dist/providers/data/*.json` 的文件名一一对应。
 */
export const BUILTIN_META: Readonly<Record<string, BuiltinMeta>> = {
  "amazon-bedrock": {
    name: "Amazon Bedrock", auth: ["apiKey"],
    requires: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
  },
  "ant-ling": { name: "Ant Ling", auth: ["apiKey"], env: "ANT_LING_API_KEY" },
  anthropic: { name: "Anthropic", auth: ["apiKey", "subscription"], env: "ANTHROPIC_API_KEY" },
  azure: {
    name: "Azure OpenAI", auth: ["apiKey"], env: "AZURE_OPENAI_API_KEY",
    note: "端点填在 Base URL（https://<resource>.openai.azure.com）",
  },
  baseten: { name: "Baseten", auth: ["apiKey"], env: "BASETEN_API_KEY" },
  cerebras: { name: "Cerebras", auth: ["apiKey"], env: "CEREBRAS_API_KEY" },
  "cloudflare-ai-gateway": {
    name: "Cloudflare AI Gateway", auth: ["apiKey"], env: "CLOUDFLARE_API_KEY",
    requires: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID"],
  },
  "cloudflare-workers-ai": {
    name: "Cloudflare Workers AI", auth: ["apiKey"], env: "CLOUDFLARE_API_KEY",
    requires: ["CLOUDFLARE_ACCOUNT_ID"],
  },
  deepseek: { name: "DeepSeek", auth: ["apiKey"], env: "DEEPSEEK_API_KEY" },
  fireworks: { name: "Fireworks", auth: ["apiKey"], env: "FIREWORKS_API_KEY" },
  "github-copilot": {
    name: "GitHub Copilot", auth: ["subscription"], note: "订阅登录请在 pi 里完成",
  },
  google: { name: "Google", auth: ["apiKey"], env: "GEMINI_API_KEY" },
  "google-vertex": {
    name: "Google Vertex AI", auth: ["apiKey"], env: "GOOGLE_CLOUD_API_KEY",
    requires: ["GOOGLE_CLOUD_PROJECT"],
  },
  groq: { name: "Groq", auth: ["apiKey"], env: "GROQ_API_KEY" },
  huggingface: { name: "Hugging Face", auth: ["apiKey"], env: "HF_TOKEN" },
  "kimi-coding": { name: "Kimi For Coding", auth: ["apiKey", "subscription"], env: "KIMI_API_KEY" },
  meta: { name: "Meta", auth: ["apiKey", "subscription"], env: "META_API_KEY" },
  minimax: { name: "MiniMax", auth: ["apiKey"], env: "MINIMAX_API_KEY" },
  "minimax-cn": { name: "MiniMax CN", auth: ["apiKey"], env: "MINIMAX_CN_API_KEY" },
  mistral: { name: "Mistral", auth: ["apiKey"], env: "MISTRAL_API_KEY" },
  moonshotai: { name: "Moonshot AI", auth: ["apiKey"], env: "MOONSHOT_API_KEY" },
  "moonshotai-cn": { name: "Moonshot AI CN", auth: ["apiKey"], env: "MOONSHOT_API_KEY" },
  nvidia: { name: "NVIDIA", auth: ["apiKey"], env: "NVIDIA_API_KEY" },
  openai: { name: "OpenAI", auth: ["apiKey", "subscription"], env: "OPENAI_API_KEY" },
  "openai-codex": { name: "OpenAI Codex", auth: ["subscription"] },
  opencode: { name: "OpenCode Zen", auth: ["apiKey"], env: "OPENCODE_API_KEY" },
  "opencode-go": { name: "OpenCode Go", auth: ["apiKey"], env: "OPENCODE_API_KEY" },
  openrouter: { name: "OpenRouter", auth: ["apiKey", "subscription"], env: "OPENROUTER_API_KEY" },
  "qwen-token-plan": { name: "Qwen Token Plan Team", auth: ["apiKey"], env: "QWEN_TOKEN_PLAN_TEAM_API_KEY" },
  "qwen-token-plan-cn": {
    name: "Qwen Token Plan Team CN", auth: ["apiKey"], env: "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY",
  },
  "qwen-token-plan-individual": {
    name: "Qwen Token Plan Individual", auth: ["apiKey"], env: "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY",
  },
  "qwen-token-plan-individual-cn": {
    name: "Qwen Token Plan Individual CN", auth: ["apiKey"], env: "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY",
  },
  radius: { name: "Radius", auth: ["apiKey", "subscription"], env: "RADIUS_API_KEY" },
  together: { name: "Together", auth: ["apiKey"], env: "TOGETHER_API_KEY" },
  typesafe: { name: "TypeSafe", auth: ["apiKey"], env: "TYPESAFE_API_KEY" },
  "vercel-ai-gateway": { name: "Vercel AI Gateway", auth: ["apiKey"], env: "AI_GATEWAY_API_KEY" },
  xai: { name: "xAI", auth: ["apiKey", "subscription"], env: "XAI_API_KEY" },
  xiaomi: { name: "Xiaomi", auth: ["apiKey"], env: "XIAOMI_API_KEY" },
  "xiaomi-token-plan-ams": {
    name: "Xiaomi Token Plan AMS", auth: ["apiKey"], env: "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  },
  "xiaomi-token-plan-cn": {
    name: "Xiaomi Token Plan CN", auth: ["apiKey"], env: "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  },
  "xiaomi-token-plan-sgp": {
    name: "Xiaomi Token Plan SGP", auth: ["apiKey"], env: "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
  },
  zai: { name: "Z.AI", auth: ["apiKey"], env: "ZAI_API_KEY" },
  "zai-coding-cn": { name: "Z.AI Coding CN", auth: ["apiKey"], env: "ZAI_CODING_CN_API_KEY" },
};

/** 表里没有的 id 按只读兜底：宁可不给配，也不给配错。 */
export function builtinMeta(id: string): BuiltinMeta {
  const meta = Object.hasOwn(BUILTIN_META, id) ? BUILTIN_META[id] : undefined;
  return meta ?? { name: id, auth: [] };
}

export function builtinForm(meta: BuiltinMeta): BuiltinForm {
  if (!meta.auth.includes("apiKey")) return "read-only";
  return meta.requires === undefined || meta.requires.length === 0 ? "configurable" : "semi-auto";
}
