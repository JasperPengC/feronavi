import type { projectTemplate } from "../../db/schema.ts";

/** 只读虚拟示例，不写入种子，不给示例承诺真实完成或分配成员。 */
export const builtinProjectTemplates: readonly (typeof projectTemplate.$inferSelect)[] = [
  {
    id: "05000000-0000-4000-8000-000000000001", name: "示例：个人研发起步", isBuiltin: true, createdAt: new Date(0),
    payload: {
      workItems: [
        { type: "REQUIREMENT", title: "示例：明确本次改动的验收条件" },
        { type: "TASK", title: "示例：拆分并推进第一个任务" },
        { type: "DEFECT", title: "示例：记录复测发现的问题" },
      ], milestones: [{ name: "示例：首次可核验交付" }],
    },
  },
  {
    id: "05000000-0000-4000-8000-000000000002", name: "示例：团队研发交接", isBuiltin: true, createdAt: new Date(0),
    payload: {
      workItems: [
        { type: "REQUIREMENT", title: "示例：讨论并确认需求变更" },
        { type: "TASK", title: "示例：由团队成员确认分工" },
        { type: "TASK", title: "示例：记录实现与交接依据" },
        { type: "DEFECT", title: "示例：提交缺陷并安排复测" },
      ], milestones: [{ name: "示例：团队验收检查点" }],
    },
  },
];

export function getBuiltinProjectTemplate(id: string) {
  const template = builtinProjectTemplates.find(item => item.id === id);
  return template ? structuredClone(template) : undefined;
}
