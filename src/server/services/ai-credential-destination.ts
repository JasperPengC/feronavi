import { DomainError } from "../../shared/errors.ts";

/** 保存的凭据只用于保存时绑定的服务地址；编辑地址不隐式迁移旧密钥。 */
export function assertAiCredentialDestination(saved: { baseUrl: string; apiKeyEncrypted: string | null }, nextBaseUrl: string | undefined, newApiKey?: string | null) {
  if (!saved.apiKeyEncrypted || nextBaseUrl === undefined || newApiKey !== undefined) return;
  const normalize = (value: string) => new URL(value).toString().replace(/\/+$/u, "");
  try {
    if (normalize(saved.baseUrl) === normalize(nextBaseUrl)) return;
  } catch {
    throw new DomainError("VALIDATION", "模型服务地址不合法", null);
  }
  throw new DomainError("VALIDATION", "更换模型服务地址时请重新提供对应的 API Key；已保存密钥不能用于其他地址", null);
}
