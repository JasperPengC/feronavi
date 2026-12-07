import { useState } from "react";
import { useLocale } from "../../i18n/index.ts";
import { Select } from "../Select.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { AiUsageMissingTokens } from "./AiUsageMissingTokens.tsx";
import type { AiUsageResult } from "./types.ts";

export function AiUsageTrend({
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
  const locale = useLocale(),
    en = locale === "en-US",
    [active, setActive] = useState<number | null>(null);
  const unit = data.granularity ?? granularity,
    step = unit === "hour" ? 3600000 : 86400000;
  const map = new Map(
    (data.trend ?? []).map((row) => [Date.parse(row.at), row]),
  );
  const points: {
    at: number;
    row: NonNullable<AiUsageResult["trend"]>[number] | undefined;
  }[] = [];
  const start = Date.parse(from),
    end = Math.min(Date.parse(to) + 86400000 - step, Date.now());
  for (let at = start; at <= end && points.length < 744; at += step)
    points.push({ at, row: map.get(at) });
  const series = [
    {
      key: "inputTokens",
      label: en ? "Input" : "输入",
      color: "var(--primary)",
    },
    {
      key: "outputTokens",
      label: en ? "Output" : "输出",
      color: "var(--success)",
    },
    {
      key: "cachedInputTokens",
      label: en ? "Cached input" : "缓存输入",
      color: "var(--violet)",
    },
  ];
  const value = (index: number, key: string): number | null => {
    const row = points[index]?.row;
    if (!row) return 0;
    return typeof row[key] === "number" ? (row[key] as number) : null;
  };
  const maximum = Math.max(
    1,
    ...points.flatMap((_, i) => series.map((s) => value(i, s.key) ?? 0)),
  );
  const x = (i: number) => 48 + (i / Math.max(1, points.length - 1)) * 480,
    y = (v: number) => 178 - (v / maximum) * 144;
  const selected = Math.min(
    Math.max(active ?? points.length - 1, 0),
    Math.max(0, points.length - 1),
  );
  const date = (at: number) =>
    new Date(at)
      .toISOString()
      .slice(5, unit === "hour" ? 16 : 10)
      .replace("T", " ");
  const n = (v: number | null) =>
    v === null
      ? en
        ? "Unknown"
        : "未知"
      : v.toLocaleString(locale, {
          maximumFractionDigits: 1,
          notation: v >= 10000 ? "compact" : "standard",
        });
  const selectPoint = (clientX: number, element: SVGSVGElement) => {
    const rect = element.getBoundingClientRect();
    if (!rect.width) return;
    setActive(Math.round(Math.max(0, Math.min(1,
      (((clientX - rect.left) / rect.width) * 550 - 48) / 480,
    )) * (points.length - 1)));
  };
  return (
    <section
      className="ai-usage-chart ai-usage-trend"
      aria-label={en ? "Token usage trend" : "Token 使用趋势"}
    >
      <header>
        <h2>{en ? "Token usage trend" : "Token 使用趋势"}</h2>
        <Select
          size="sm"
          ariaLabel={en ? "Trend granularity" : "趋势粒度"}
          value={unit}
          options={[
            { value: "day", label: en ? "Daily" : "按天" },
            ...(Date.parse(to) - Date.parse(from) <= 30 * 86400000
              ? [{ value: "hour", label: en ? "Hourly" : "按小时" }]
              : []),
          ]}
          onChange={(v) => onGranularityChange(v as "hour" | "day")}
        />
      </header>
      <div className="ai-usage-chart-legend">
        {series.map((s) => (
          <Tooltip key={s.key} content={s.key === "cachedInputTokens" ? (en ? "Cached tokens are included in input, not added again." : "缓存 Token 已包含在输入中，不重复相加。") : s.label}>{trigger => <span {...trigger} className="chart-tip-host" tabIndex={0}>
            <i style={{ background: s.color }} />
            {s.label}
          </span>}</Tooltip>
        ))}
      </div>
      {(data.summary.modelCalls ?? 0) === 0 ? (
        <div className="ai-usage-chart-empty">
          {en ? "No model requests in this range" : "当前范围没有模型请求"}
        </div>
      ) : (
        <Tooltip followPointer className="chart-hover-tip ai-usage-tooltip" content={<div aria-live="polite">
          <strong>{points[selected] ? date(points[selected]!.at) : "—"} UTC</strong>
          {series.map(s => <span key={s.key}>{s.label} <strong>{n(value(selected, s.key))}</strong></span>)}
          <AiUsageMissingTokens usage={points[selected]?.row} inline />
        </div>}>{trigger => (
          <svg
            {...trigger}
            className="chart-tip-host"
            viewBox="0 0 550 218"
            role="img"
            tabIndex={0}
            aria-label={
              en
                ? "Token trend. Use left and right arrows to inspect values."
                : "Token 趋势，左右方向键查看各时段数值"
            }
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                setActive(
                  Math.max(
                    0,
                    Math.min(
                      points.length - 1,
                      selected + (event.key === "ArrowLeft" ? -1 : 1),
                    ),
                  ),
                );
              }
            }}
            onPointerMove={(event) => {
              trigger.onPointerMove?.(event);
              selectPoint(event.clientX, event.currentTarget);
            }}
            onPointerDown={(event) => {
              trigger.onPointerDown?.(event);
              selectPoint(event.clientX, event.currentTarget);
            }}
            onClick={(event) => {
              if (event.detail > 0) selectPoint(event.clientX, event.currentTarget);
              trigger.onClick?.(event);
            }}
          >
            {[0, 0.25, 0.5, 0.75, 1].map((r) => (
              <g key={r}>
                <line
                  x1="48"
                  x2="528"
                  y1={y(maximum * r)}
                  y2={y(maximum * r)}
                  stroke="var(--border)"
                />
                <text
                  x="40"
                  y={y(maximum * r) + 4}
                  textAnchor="end"
                  className="ai-usage-axis"
                >
                  {n(maximum * r)}
                </text>
              </g>
            ))}
            {series.map((s) => {
              let pen = false;
              const d = points
                .map((_, i) => {
                  const v = value(i, s.key);
                  if (v === null) {
                    pen = false;
                    return "";
                  }
                  const cmd = `${pen ? "L" : "M"}${x(i)},${y(v)}`;
                  pen = true;
                  return cmd;
                })
                .join(" ");
              return (
                <path
                  key={s.key}
                  d={d}
                  fill="none"
                  stroke={s.color}
                  strokeWidth="2"
                />
              );
            })}
            {[
              ...new Set([
                0,
                Math.floor((points.length - 1) / 3),
                Math.floor(((points.length - 1) * 2) / 3),
                points.length - 1,
              ]),
            ]
              .filter((i) => points[i])
              .map((i) => (
                <text
                  key={i}
                  x={x(i)}
                  y="201"
                  textAnchor={
                    i === 0
                      ? "start"
                      : i === points.length - 1
                        ? "end"
                        : "middle"
                  }
                  className="ai-usage-axis"
                >
                  {date(points[i]!.at)}
                </text>
              ))}
            {points[selected] && (
              <>
                <line
                  className="chart-active-marker"
                  x1={x(selected)}
                  x2={x(selected)}
                  y1="26"
                  y2="178"
                  stroke="var(--text-muted)"
                  strokeDasharray="3 4"
                />
                {series.map((s) => {
                  const v = value(selected, s.key);
                  return v === null ? null : (
                    <circle
                      key={s.key}
                      cx={x(selected)}
                      cy={y(v)}
                      r="3.5"
                      fill={s.color}
                    />
                  );
                })}
              </>
            )}
          </svg>
        )}</Tooltip>
      )}
      <p className="ai-usage-chart-note">
        {en
          ? "Cached tokens are included in input. Missing usage remains unknown."
          : "缓存包含在输入中，不重复相加；缺失用量保留未知。"}
      </p>
    </section>
  );
}
