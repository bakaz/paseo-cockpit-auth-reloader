// Log fixed categories only. SDK exceptions can contain prompts, tokens or host paths.
const causes = {
  "scope-expired": "临时接口已失效",
  "permission-denied": "权限不足",
  "connection-lost": "连接已断开",
  "timeout": "调用超时",
  "unsupported": "接口不兼容",
  "pagination": "分页异常",
  "not-acknowledged": "服务未确认",
  "invalid-result": "返回的会话状态异常",
  "unknown": "其他错误",
} as const;

function reason(error: unknown): keyof typeof causes {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (/caller-scoped context\.paseo|handler returned/i.test(message)) return "scope-expired";
  if (/permission[_ ]denied|forbidden|not authorized/i.test(message)) return "permission-denied";
  if (/connection[_ ](?:lost|closed)|transport closed|disconnected|client (?:closed|disposed)/i.test(message)) return "connection-lost";
  if (/timed?[_ ]?out|deadline exceeded/i.test(message)) return "timeout";
  if (/update the host|not a function|unsupported/i.test(message)) return "unsupported";
  if (message === "Invalid pagination") return "pagination";
  if (message === "not acknowledged") return "not-acknowledged";
  if (message === "invalid result") return "invalid-result";
  return "unknown";
}

const stages = {
  refresh: "刷新服务",
  list: "读取会话列表",
  snapshot: "核对会话",
  timeline: "读取最后一轮",
  reload: "重载会话",
  queue: "排队续跑",
  notify: "发送通知",
} as const;
export type Stage = keyof typeof stages;

export function report(stage: Stage, error: unknown, language: "en" | "zh-CN" = "en") {
  const code = reason(error);
  console.warn("[Cockpit] stage=" + stage + " reason=" + code);
  return language === "en" ? stage + " failed (" + code + ")" : stages[stage] + "失败（" + causes[code] + "）";
}
