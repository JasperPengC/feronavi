/** 仅从管理员保存的实例访问地址产生认证邮件链接，不读取请求头。 */
export function configuredInstanceOrigin(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.origin;
  } catch { /* 无效配置与未配置均关闭依赖可信地址的能力。 */ }
  return null;
}
