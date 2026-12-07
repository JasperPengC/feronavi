import { useState } from "react";
import { useLocale } from "../../i18n/index.ts";
import { Icon, type IconName } from "../Icon.tsx";
import { Button } from "../ui/Button.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { AiUsageTrend } from "./AiUsageTrend.tsx";
import { AiUsageMissingTokens } from "./AiUsageMissingTokens.tsx";
import type { AiUsageResult } from "./types.ts";

export function AiUsageOverview({ data }: { data: AiUsageResult }) {
  const locale = useLocale(),
    en = locale === "en-US",
    s = data.summary;
  const n = (v: number | null | undefined) =>
    v == null ? (en ? "Unknown" : "未知") : v.toLocaleString(locale);
  const total = s.modelCalls ?? 0,
    failed = s.failedModelCalls ?? 0,
    running = s.runningModelCalls ?? 0;
  const completed = total - running;
  const success =
    completed > 0
      ? `${((Math.max(0, completed - failed) / completed) * 100).toFixed(1)}%`
      : "—";
  const cards: {
    title: string;
    value: string;
    hint: string;
    icon: IconName;
  }[] = [
    {
      title: en ? "Model requests" : "模型请求数",
      value: n(total),
      hint: en
        ? `Chat ${n(s.chatCalls)} · Embedding ${n(s.embeddingCalls)}`
        : `对话 ${n(s.chatCalls)} · 向量 ${n(s.embeddingCalls)}`,
      icon: "file",
    },
    {
      title: en ? "Known tokens" : "已知 Token",
      value: total === 0 ? "0" : n(s.totalTokens),
      hint: en
        ? `Input ${n(s.inputTokens)} / Output ${n(s.outputTokens)}`
        : `输入 ${n(s.inputTokens)} / 输出 ${n(s.outputTokens)}`,
      icon: "layers",
    },
    {
      title: en ? "Average duration" : "平均耗时",
      value:
        s.averageDurationMs == null
          ? "—"
          : `${(s.averageDurationMs / 1000).toFixed(2)}s`,
      hint: en ? "Finished model requests" : "已结束的模型请求，排除中断",
      icon: "clock",
    },
    {
      title: en ? "Success rate" : "请求成功率",
      value: success,
      hint: en
        ? `Unsuccessful ${n(failed)} · In progress ${n(running)}`
        : `失败或中断 ${n(failed)} · 进行中 ${n(running)}`,
      icon: "activity",
    },
  ];
  return (
    <>
      <dl className="ai-usage-kpis">
        {cards.map((card, i) => (
          <div key={card.title} className={`ai-usage-kpi tone-${i}`}>
            <span className="ai-usage-kpi-icon">
              <Icon name={card.icon} size={21} />
            </span>
            <div>
              <dt>{card.title}</dt>
              <dd>{card.value}</dd>
              <p>{card.hint}</p>
            </div>
          </div>
        ))}
      </dl>
      <div className="ai-usage-meter-note">
        <span>
          {en ? "Cached input" : "缓存输入"}{" "}
          <strong>{n(s.cachedInputTokens)}</strong>{" "}
          {en ? "(included in input)" : "（已包含在输入中）"}
        </span>
        <span>
          {en ? "Unknown total usage" : "总用量未知"}{" "}
          <strong>{n(s.unknownTotalAttempts)}</strong>{" "}
          {en ? "requests" : "次请求"}
        </span>
        <span>
          {en ? "Retrievals" : "检索"} <strong>{n(s.retrievals)}</strong> ·{" "}
          {en ? "External tools" : "外部工具"} <strong>{n(s.toolCalls)}</strong>
        </span>
      </div>
      <AiUsageMissingTokens usage={s} />
    </>
  );
}

type Distribution = NonNullable<AiUsageResult["distributions"]>[string];
const colors = [
  "var(--primary)",
  "var(--success)",
  "var(--violet)",
  "var(--amber)",
  "var(--cyan)",
  "var(--text-muted)",
];
function DistributionChart({
  title,
  rows,
  labelFor,
}: {
  title: string;
  rows: Distribution;
  labelFor?: (label: string) => string;
}) {
  const locale = useLocale(),
    en = locale === "en-US";
  const [metric, setMetric] = useState<"totalTokens" | "modelCalls">(
    "totalTokens",
  );
  const sorted = [...rows].sort((a, b) => (b[metric] ?? 0) - (a[metric] ?? 0));
  const groups = sorted.slice(0, 5);
  if (sorted.length > 5)
    groups.push({
      label: en ? "Other" : "其他",
      modelCalls: sorted.slice(5).reduce((s, r) => s + r.modelCalls, 0),
      totalTokens: sorted.slice(5).some((r) => r.totalTokens !== null)
        ? sorted.slice(5).reduce((s, r) => s + (r.totalTokens ?? 0), 0)
        : null,
      unknownTotalAttempts: sorted
        .slice(5)
        .reduce((s, r) => s + r.unknownTotalAttempts, 0),
    });
  const sum = groups.reduce((s, r) => s + (r[metric] ?? 0), 0);
  let offset = 0;
  const n = (v: number | null) =>
    v === null
      ? en
        ? "Unknown"
        : "未知"
      : v.toLocaleString(locale, {
          notation: v >= 1000000 ? "compact" : "standard",
          maximumFractionDigits: 2,
        });
  return (
    <section className="ai-usage-chart" aria-label={title}>
      <header>
        <h2>{title}</h2>
        <div
          className="ai-usage-chart-switch"
          role="group"
          aria-label={en ? `${title} metric` : `${title}口径`}
        >
          <Button
            size="sm"
            variant="ghost"
            aria-pressed={metric === "totalTokens"}
            onClick={() => setMetric("totalTokens")}
          >
            Token
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-pressed={metric === "modelCalls"}
            onClick={() => setMetric("modelCalls")}
          >
            {en ? "Requests" : "请求数"}
          </Button>
        </div>
      </header>
      {rows.length === 0 ? (
        <div className="ai-usage-chart-empty">
          {en ? "No model requests in this range" : "当前范围没有模型请求"}
        </div>
      ) : (
        <div className="ai-usage-distribution">
          <svg
            viewBox="0 0 180 180"
            role="img"
            aria-label={`${title} · ${metric === "totalTokens" ? "Token" : en ? "Requests" : "请求数"} ${n(sum)}`}
          >
            <circle
              cx="90"
              cy="90"
              r="65"
              fill="none"
              stroke="var(--surface-raised)"
              strokeWidth="26"
            />
            {sum > 0 &&
              groups.map((row, i) => {
                const fraction = (row[metric] ?? 0) / sum;
                const start = offset;
                offset += fraction;
                return fraction > 0 ? (
                  <Tooltip key={row.label ?? i} followPointer className="chart-hover-tip" content={<>
                    <strong>{row.label ? (labelFor?.(row.label) ?? row.label) : en ? "Unrecorded" : "未记录"}</strong>
                    <span>{en ? "Requests" : "请求数"} {n(row.modelCalls)}</span>
                    <span>Token {n(row.totalTokens)}</span>
                    {row.unknownTotalAttempts > 0 && <span>{row.unknownTotalAttempts} {en ? "requests have unknown usage; known values only" : "次请求用量未知；仅累计已知值"}</span>}
                  </>}>{trigger => <circle
                    {...trigger}
                    className="chart-tip-host"
                    tabIndex={0}
                    aria-label={`${row.label ?? (en ? "Unrecorded" : "未记录")}: ${n(row[metric])}`}
                    cx="90"
                    cy="90"
                    r="65"
                    fill="none"
                    stroke={colors[i]}
                    strokeWidth="26"
                    pathLength="1"
                    strokeDasharray={`${fraction} ${1 - fraction}`}
                    strokeDashoffset={-start}
                    transform="rotate(-90 90 90)"
                  />}</Tooltip>
                ) : null;
              })}
            <text
              x="90"
              y="86"
              textAnchor="middle"
              className="ai-usage-donut-value"
            >
              {sum > 0 ? n(sum) : "—"}
            </text>
            <text
              x="90"
              y="107"
              textAnchor="middle"
              className="ai-usage-donut-label"
            >
              {metric === "totalTokens" ? "Token" : en ? "requests" : "次请求"}
            </text>
          </svg>
          <div className="ai-usage-distribution-table">
            <table>
              <thead>
                <tr>
                  <th>{en ? "Name" : "名称"}</th>
                  <th>{en ? "Requests" : "请求"}</th>
                  <th>Token</th>
                </tr>
              </thead>
              <tbody>
                {groups.map((row, i) => (
                  <tr key={row.label ?? i}>
                    <td>
                      <span
                        className="ai-usage-dot"
                        style={{ background: colors[i] }}
                      />
                      <Tooltip content={row.label ? (labelFor?.(row.label) ?? row.label) : en ? "Unrecorded" : "未记录"}>{trigger => <span {...trigger} className="chart-tip-host" tabIndex={0}>
                        {row.label
                          ? (labelFor?.(row.label) ?? row.label)
                          : en
                            ? "Unrecorded"
                            : "未记录"}
                      </span>}</Tooltip>
                    </td>
                    <td>{n(row.modelCalls)}</td>
                    <td>
                      <Tooltip content={row.unknownTotalAttempts ? `${row.unknownTotalAttempts} ${en ? "requests have unknown usage; only known values are counted" : "次请求用量未知；仅累计已知值"}` : (en ? "Reported token usage" : "服务已返回的 Token 用量")}>{trigger => <span {...trigger} className="chart-tip-host" tabIndex={0}>
                      {n(row.totalTokens)}
                      {row.unknownTotalAttempts > 0 ? " *" : ""}
                      </span>}</Tooltip>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {metric === "totalTokens" &&
        rows.some((r) => r.unknownTotalAttempts > 0) && (
          <p className="ai-usage-chart-note">
            {en
              ? "* Known usage only; unknown requests are excluded from the chart."
              : "* 仅展示已知用量，未知请求未作为零用量计入占比。"}
          </p>
        )}
    </section>
  );
}

export function AiUsageCharts({
  data,
  from,
  to,
  granularity,
  onGranularityChange,
}: {
  data: AiUsageResult;
  from: string;
  to: string;
  granularity: "hour" | "day";
  onGranularityChange: (value: "hour" | "day") => void;
}) {
  const en = useLocale() === "en-US";
  const sources: Record<string, string> = {
    ASSISTANT: en ? "Assistant" : "内置助手",
    KNOWLEDGE: en ? "Knowledge" : "知识检索",
    INDEX: en ? "Indexing" : "索引重建",
    MODEL_TEST: en ? "Model test" : "模型测试",
    MCP: en ? "External MCP" : "外部 MCP",
  };
  return (
    <div className="ai-usage-chart-grid">
      <DistributionChart
        title={en ? "Model distribution" : "模型使用分布"}
        rows={data.distributions?.model ?? []}
      />
      <DistributionChart
        title={en ? "Source distribution" : "调用入口分布"}
        rows={data.distributions?.source ?? []}
        labelFor={(name) => sources[name] ?? name}
      />
      <DistributionChart
        title={en ? "Endpoint distribution" : "服务端点分布"}
        rows={data.distributions?.endpoint ?? []}
      />
      <AiUsageTrend
        data={data}
        from={from}
        to={to}
        granularity={granularity}
        onGranularityChange={onGranularityChange}
      />
    </div>
  );
}
