import { useLocale } from "../../i18n/index.ts";
import { Icon } from "../Icon.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";

/** 总 Token 完整不代表输入、输出和缓存分项也完整。 */
export function AiUsageMissingTokens({
  usage,
  inline = false,
}: {
  usage: Record<string, string | number | null> | undefined;
  inline?: boolean;
}) {
  const en = useLocale() === "en-US";
  const missing = [
    [en ? "Input" : "输入", usage?.unknownInputAttempts],
    [en ? "Output" : "输出", usage?.unknownOutputAttempts],
    [en ? "Cache" : "缓存", usage?.unknownCachedAttempts],
  ].filter(([, count]) => Number(count) > 0);
  if (!missing.length) return null;
  const details = (
    <div className="ai-usage-missing-details">
      <p>{en ? "Token details were not returned: " : "未返回的 Token 明细："}
      {missing
        .map(([label, count]) => `${label} ${count}${en ? " requests" : " 次"}`)
        .join(" / ")}
      {en
        ? ". Breakdown totals include known values only."
        : "；分项仅累计已知值。"}</p>
      {[
        [en ? "Failed or interrupted" : "失败或中断", usage?.incompleteUsageFailedCalls],
        [en ? "In progress" : "处理中", usage?.incompleteUsageRunningCalls],
        [en ? "Successful requests without complete details" : "成功但服务未提供完整明细", usage?.incompleteUsageSucceededCalls],
      ].filter(([, count]) => Number(count) > 0).map(([label, count]) => <p key={label}>{label}：{count}{en ? " requests" : " 次"}</p>)}
      <p>{en ? "Unknown values remain unknown. Failed requests can lack usage; this does not mean the current model is unavailable." : "未知值不会补为零。失败请求可能没有用量回执，这不表示当前模型不可用。"}</p>
    </div>
  );
  return inline ? details : <Tooltip content={details} className="ai-usage-tooltip">{trigger =>
    <button {...trigger} type="button" className="ai-usage-missing-trigger" aria-label={en ? "Token detail explanation" : "Token 明细说明"}>
      <Icon name="info" size={13} />{en ? "Some token details are unknown" : "部分 Token 明细未知"}
    </button>
  }</Tooltip>;
}
