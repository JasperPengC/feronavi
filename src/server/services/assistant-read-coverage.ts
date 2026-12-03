/** Literal coverage of current-question IDs by original successful read inputs.
 * This is model feedback, not resource verification or an authorization boundary. */
export class AssistantReadCoverage {
  private readonly ids: string[];
  private readonly used = new Set<string>();
  private readonly omittedCount: number;
  constructor(question: string, projectIds: readonly string[]) {
    const projects = new Set(projectIds.map(id => id.toLowerCase()));
    const ids = [...new Set(Array.from(question.matchAll(/(?<![a-z0-9])[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![a-z0-9])/giu), match => match[0].toLowerCase()))].filter(id => !projects.has(id));
    this.ids = ids.slice(0, 32);
    this.omittedCount = ids.length - this.ids.length;
  }
  /** Call only after the original business read succeeds, never for ACL replay. */
  observe(parameters: Record<string, unknown>) {
    for (const [key, value] of Object.entries(parameters)) {
      if (key === "projectId" || !/^(?:id|[a-zA-Z][a-zA-Z0-9]*Id)$/u.test(key) || typeof value !== "string") continue;
      const id = value.toLowerCase();
      if (this.ids.includes(id)) this.used.add(id);
    }
  }
  state() {
    if (!this.ids.length) return undefined;
    return {
      basis: "successful_read_identifier_parameters" as const,
      usedIds: this.ids.filter(id => this.used.has(id)),
      unusedIds: this.ids.filter(id => !this.used.has(id)),
      omittedCount: this.omittedCount,
    };
  }
  correction() {
    const state = this.state();
    if (!state?.unusedIds.length) return undefined;
    return `服务端读取参数覆盖事实：本轮原问题中的这些引用尚未作为资源标识用于成功业务读取：${JSON.stringify(state.unusedIds)}。这不表示每个ID都必须读取，也不证明已使用的ID完成了所需详情核验。请核对原请求：用户要求读取或比较的对象须用对应能力补齐，不能用其它对象的汇总数字或响应中出现的ID代替；仅用于赋值或写计划参数的引用无需额外读取。继续使用原有轮次和调用预算，无法补齐须按用户格式如实说明不足。`;
  }
}
