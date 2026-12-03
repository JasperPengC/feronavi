import { useLocale } from "../../i18n/index.ts";

/** 总 Token 完整不代表输入、输出和缓存分项也完整。 */
export function AiUsageMissingTokens({
  usage,
}: {
  usage: Record<string, string | number | null> | undefined;
}) {
  const en = useLocale() === "en-US";
  const missing = [
    [en ? "Input" : "输入", usage?.unknownInputAttempts],
    [en ? "Output" : "输出", usage?.unknownOutputAttempts],
    [en ? "Cache" : "缓存", usage?.unknownCachedAttempts],
  ].filter(([, count]) => Number(count) > 0);
  if (!missing.length) return null;
  return (
    <p className="ai-usage-chart-note">
      {en ? "Missing token breakdown: " : "分项用量缺失："}
      {missing
        .map(([label, count]) => `${label} ${count}${en ? " requests" : " 次"}`)
        .join(" / ")}
      {en
        ? ". Breakdown totals include known values only."
        : "；分项仅累计已知值。"}
    </p>
  );
}
