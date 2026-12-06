export type GuideMode = "personal" | "team";
export type GuideState = "done" | "pending" | "unknown" | "unavailable";

/** 完成事实只由可读且成功的接口响应确认；隐藏/点击不参与计算。 */
export function projectStartState(input: { readable: boolean; loaded: boolean; failed: boolean; workItemCount?: number }): GuideState {
  if (!input.readable) return "unavailable";
  if (!input.loaded || input.failed || input.workItemCount === undefined || !Number.isFinite(input.workItemCount)) return "unknown";
  return input.workItemCount > 0 ? "done" : "pending";
}
