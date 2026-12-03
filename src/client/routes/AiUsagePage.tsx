import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PageHead } from "../components/Page.tsx";
import { Icon } from "../components/Icon.tsx";
import { Button } from "../components/ui/Button.tsx";
import { TextInput } from "../components/ui/TextInput.tsx";
import { Select } from "../components/Select.tsx";
import { useActor } from "../lib/actor.ts";
import { api, apiGet, ApiError } from "../lib/api.ts";
import { useLocale } from "../i18n/index.ts";
import type { AiUsageResult } from "../components/ai-usage/types.ts";
import {
  AiUsageOverview,
  AiUsageCharts,
} from "../components/ai-usage/AiUsageOverview.tsx";
import "../styles/ai-usage.css";
export function AiUsagePage() {
  const locale = useLocale(),
    actor = useActor();
  const queryClient = useQueryClient();
  const label = (zh: string, en: string) => (locale === "en-US" ? en : zh);
  const allowed =
    actor.permissions.includes("ai:configure") &&
    actor.dataScopes.some((s) => s.scopeType === "ORG");
  const today = new Date().toISOString().slice(0, 10);
  const initialFilters = {
    from: new Date(Date.parse(today) - 29 * 86400000)
      .toISOString()
      .slice(0, 10),
    to: today,
    model: "",
    revision: "",
    kind: "",
    source: "",
    mode: "",
    status: "",
  };
  const [draft, setDraft] = useState(initialFilters);
  const [advanced, setAdvanced] = useState(false);
  const [granularity, setGranularity] = useState<"hour" | "day">("day");
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const [view, setView] = useState<"calls" | "models" | "legacy">("calls");
  const [filters, setFilters] = useState(draft),
    [page, setPage] = useState(1);
  const query = new URLSearchParams({
    ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v)),
    page: String(page),
    granularity,
  });
  const result = useQuery({
    queryKey: ["ai-calls", actor.memberId, filters, page, granularity],
    queryFn: async ({ signal }) => {
      try {
        return await api<AiUsageResult>(`/api/v1/ai/calls?${query}`, {
          signal,
        });
      } catch (error) {
        if (error instanceof ApiError && [401, 403].includes(error.status))
          queryClient.setQueriesData<AiUsageResult | null>(
            { queryKey: ["ai-calls", actor.memberId] },
            null,
          );
        throw error;
      }
    },
    enabled: allowed,
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    refetchInterval: 5000,
  });
  const apply = (next: typeof draft) => {
    setDraft(next);
    if (page === 1 && JSON.stringify(next) === JSON.stringify(filters))
      void result.refetch();
    else {
      setFilters({ ...next });
      setPage(1);
    }
  };
  const number = (value: number | null | undefined) =>
    value === null || value === undefined
      ? label("未知", "Unknown")
      : value.toLocaleString(locale);
  const statuses: Record<string, string> = {
    RUNNING: label("进行中", "Running"),
    SUCCEEDED: label("成功", "Succeeded"),
    FAILED: label("失败", "Failed"),
    CANCELLED: label("已取消", "Cancelled"),
    INTERRUPTED: label("已中断", "Interrupted"),
  };
  const sources: Record<string, string> = {
    ASSISTANT: label("内置助手", "Assistant"),
    KNOWLEDGE: label("知识检索", "Knowledge"),
    INDEX: label("索引重建", "Indexing"),
    MODEL_TEST: label("模型测试", "Model test"),
    MCP: label("外部 MCP", "External MCP"),
  };
  const kinds: Record<string, string> = {
    CHAT: label("对话", "Chat"),
    EMBEDDING: label("向量", "Embedding"),
    RETRIEVAL: label("检索", "Retrieval"),
    TOOL: label("工具", "Tool"),
  };
  const update = (key: keyof typeof draft, value: string) =>
    setDraft((current) => ({ ...current, [key]: value }));
  if (!allowed)
    return (
      <div className="page">
        <PageHead title={label("AI 调用与统计", "AI calls and usage")} />
        <p role="alert">
          {label("无权查看 AI 调用统计", "You do not have access to AI usage.")}
        </p>
      </div>
    );
  const data = result.isError ? undefined : result.data;
  const advancedCount = [
    filters.revision,
    filters.kind,
    filters.source,
    filters.mode,
    filters.status,
  ].filter(Boolean).length;
  return (
    <div className="page ai-usage-page">
      <PageHead
        title={label("AI 调用与统计", "AI calls and usage")}
        sub={label(
          "按调用时的模型和版本留存，切换模型不影响历史。",
          "Recorded by model and version at the time of each call.",
        )}
        actions={
          <Button
            loading={result.isFetching}
            onClick={() => void result.refetch()}
          >
            <Icon name="refresh" size={14} />
            {label("刷新", "Refresh")}
          </Button>
        }
      />
      {data && view !== "legacy" && <AiUsageOverview data={data} />}
      <form
        className="ai-usage-filters"
        onSubmit={(event) => {
          event.preventDefault();
          apply(draft);
        }}
      >
        <div className="ai-usage-filter-main">
          <TextInput
            type="date"
            label={label("开始日期（UTC）", "From (UTC)")}
            value={draft.from}
            onChange={(e) => update("from", e.target.value)}
            required
            max={draft.to}
          />
          <TextInput
            type="date"
            label={label("结束日期（UTC）", "To (UTC)")}
            value={draft.to}
            onChange={(e) => update("to", e.target.value)}
            required
            min={draft.from}
          />
          <TextInput
            label={label("模型名称", "Model")}
            value={draft.model}
            onChange={(e) => update("model", e.target.value)}
            placeholder={label("全部模型", "All models")}
          />
          <div className="ai-usage-filter-actions">
            <Button type="submit" variant="primary" loading={result.isFetching}>
              {label("查询", "Apply")}
            </Button>
            <Button
              onClick={() => setAdvanced(!advanced)}
              aria-expanded={advanced}
              aria-controls="ai-usage-advanced"
            >
              <Icon name="filter" size={14} />
              {label("更多筛选", "More filters")}
              {advancedCount > 0 ? ` (${advancedCount})` : ""}
            </Button>
          </div>
        </div>
        <div
          id="ai-usage-advanced"
          className="ai-usage-filter-advanced"
          hidden={!advanced}
        >
          <TextInput
            label={label("配置版本", "Configuration version")}
            value={draft.revision}
            onChange={(e) => update("revision", e.target.value)}
          />
          <Select
            label={label("类型", "Kind")}
            ariaLabel={label("类型", "Kind")}
            value={draft.kind}
            onChange={(v) => update("kind", v)}
            options={[
              { value: "", label: label("全部类型", "All kinds") },
              ...Object.entries(kinds).map(([value, label]) => ({
                value,
                label,
              })),
            ]}
          />
          <Select
            label={label("入口", "Source")}
            ariaLabel={label("入口", "Source")}
            value={draft.source}
            onChange={(v) => update("source", v)}
            options={[
              { value: "", label: label("全部入口", "All sources") },
              ...Object.entries(sources).map(([value, label]) => ({
                value,
                label,
              })),
            ]}
          />
          <Select
            label={label("模式", "Mode")}
            ariaLabel={label("模式", "Mode")}
            value={draft.mode}
            onChange={(v) => update("mode", v)}
            options={[
              { value: "", label: label("全部模式", "All modes") },
              { value: "tools", label: "Tools" },
              { value: "code", label: "Code" },
            ]}
          />
          <Select
            label={label("结果", "Result")}
            ariaLabel={label("结果", "Result")}
            value={draft.status}
            onChange={(v) => update("status", v)}
            options={[
              { value: "", label: label("全部结果", "All results") },
              ...Object.entries(statuses).map(([value, label]) => ({
                value,
                label,
              })),
            ]}
          />
        </div>
        <div className="ai-usage-filter-footer">
          <div className="ai-usage-presets">
            <span>{label("快捷范围", "Quick range")}</span>
            {[1, 7, 30].map((days) => (
              <Button
                key={days}
                size="sm"
                variant="ghost"
                onClick={() =>
                  apply({
                    ...draft,
                    from: new Date(Date.parse(today) - (days - 1) * 86400000)
                      .toISOString()
                      .slice(0, 10),
                    to: today,
                  })
                }
              >
                {days === 1
                  ? label("今天", "Today")
                  : label(`近 ${days} 天`, `Last ${days} days`)}
              </Button>
            ))}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                apply(initialFilters);
                setView("calls");
              }}
            >
              {label("重置", "Reset")}
            </Button>
          </div>
          <span className="muted">
            {label(
              "日期按 UTC · 每 5 秒更新",
              "Dates in UTC · Updates every 5s",
            )}
          </span>
        </div>
      </form>
      {result.isLoading && (
        <p role="status">{label("正在读取调用记录…", "Loading calls…")}</p>
      )}
      {result.isError && (
        <div role="alert">
          <p>
            {result.error instanceof ApiError &&
            [401, 403].includes(result.error.status)
              ? label(
                  "无权查看 AI 调用统计",
                  "You do not have access to AI usage.",
                )
              : result.error instanceof ApiError
                ? result.error.message
                : label(
                    "无法读取调用记录，请稍后重试。",
                    "Unable to load calls. Please retry.",
                  )}
          </p>
          <Button onClick={() => void result.refetch()}>
            {label("重试", "Retry")}
          </Button>
        </div>
      )}
      {data && (
        <>
          {view !== "legacy" && (
            <AiUsageCharts
              data={data}
              from={data.from ?? filters.from}
              to={data.to ?? filters.to}
              granularity={granularity}
              onGranularityChange={setGranularity}
            />
          )}
          {data.legacySummary && (
            <div className="ai-usage-history-notice">
              <Icon name="clock" size={16} />
              <div>
                <strong>
                  {label("升级前还有历史用量", "Earlier usage is available")}
                </strong>
                <p>
                  {number(data.legacySummary.tokens)} Token ·{" "}
                  {number(data.legacySummary.calls)} {label("次调用", "calls")}{" "}
                  · {data.legacySummary.from} — {data.legacySummary.to}
                </p>
              </div>
              <Button
                size="sm"
                onClick={() => {
                  const history = data.legacySummary!;
                  const from = new Date(
                    Math.max(
                      Date.parse(history.from),
                      Date.parse(history.to) - 366 * 86400000,
                    ),
                  )
                    .toISOString()
                    .slice(0, 10);
                  apply({ ...initialFilters, from, to: history.to });
                  setView("legacy");
                }}
              >
                {label("查看历史汇总", "View earlier usage")}
              </Button>
            </div>
          )}
          <div className="ai-usage-content">
            <div className="ai-usage-section-head">
              <div
                className="ai-usage-views"
                role="group"
                aria-label={label("统计视图", "Usage view")}
              >
                <Button
                  variant="ghost"
                  aria-pressed={view === "calls"}
                  onClick={() => setView("calls")}
                >
                  {label("调用明细", "Call records")}{" "}
                  <span>{number(data.total)}</span>
                </Button>
                <Button
                  variant="ghost"
                  aria-pressed={view === "models"}
                  onClick={() => setView("models")}
                >
                  {label("按模型统计", "By model")}
                </Button>
                {(data.legacySummary || data.legacy.length > 0) && (
                  <Button
                    variant="ghost"
                    aria-pressed={view === "legacy"}
                    onClick={() => setView("legacy")}
                  >
                    {label("旧版未分类汇总", "Earlier usage")}
                  </Button>
                )}
              </div>
              <div className="ai-usage-record-actions">
                {view !== "legacy" && (
                  <Button
                    size="sm"
                    loading={exporting}
                    onClick={async () => {
                      setExporting(true);
                      setExportError("");
                      try {
                        const file = await apiGet<{
                          csv: string;
                          filename: string;
                        }>(`/api/v1/ai/calls/export?${query}`);
                        const url = URL.createObjectURL(
                          new Blob([file.csv], {
                            type: "text/csv;charset=utf-8",
                          }),
                        );
                        const link = document.createElement("a");
                        link.href = url;
                        link.download = file.filename;
                        link.click();
                        setTimeout(() => URL.revokeObjectURL(url), 1000);
                      } catch (error) {
                        setExportError(
                          error instanceof Error
                            ? error.message
                            : label(
                                "导出失败，请重试",
                                "Export failed. Try again.",
                              ),
                        );
                      } finally {
                        setExporting(false);
                      }
                    }}
                  >
                    <Icon name="download" size={14} />
                    {label("导出 CSV", "Export CSV")}
                  </Button>
                )}
                <span className="ai-usage-updated">
                  {label("更新于", "Updated")}{" "}
                  {new Date(result.dataUpdatedAt).toLocaleTimeString(locale)}
                </span>
              </div>
            </div>
            {exportError && (
              <p className="field-error" role="alert">
                {exportError}
              </p>
            )}
            <section
              hidden={view !== "models"}
              aria-label={label("按模型统计", "Usage by model")}
            >
              {data.modelsTruncated && (
                <p className="muted">
                  {label(
                    "展示调用最多的 100 个模型版本，请缩小筛选范围查看其他版本。",
                    "Showing the 100 most used configurations. Narrow the filters to see more.",
                  )}
                </p>
              )}
              {data.models.length === 0 ? (
                <p className="muted">
                  {label(
                    "此范围没有模型调用。",
                    "No model calls in this range.",
                  )}
                </p>
              ) : (
                <div className="ai-usage-table-scroll">
                  <table className="ai-usage-table">
                    <thead>
                      <tr>
                        <th>{label("模型 / 版本", "Model / version")}</th>
                        <th>{label("调用", "Calls")}</th>
                        <th>{label("已知 Token", "Known tokens")}</th>
                        <th>{label("未知请求", "Unknown usage")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.models.map((model, index) => (
                        <tr key={`${model.revision}-${index}`}>
                          <td>
                            <strong>
                              {model.model ||
                                label("未记录模型", "Model unavailable")}
                            </strong>
                            <small>
                              {model.dimensions
                                ? `${model.dimensions} ${label("维向量", "dimensions")}`
                                : label("对话", "Chat")}{" "}
                              · {model.endpointHost ?? "—"}
                            </small>
                            <small>
                              {model.provider ?? "—"} ·{" "}
                              {model.revision ??
                                label(
                                  "旧配置未记录版本",
                                  "Version unavailable",
                                )}
                            </small>
                          </td>
                          <td>{number(model.modelCalls)}</td>
                          <td>{number(model.totalTokens)}</td>
                          <td>{number(model.unknownTotalAttempts)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
            <section
              hidden={view !== "calls"}
              aria-label={label("调用记录", "Call records")}
            >
              {!data.rows.length ? (
                <div className="ai-usage-empty">
                  <Icon name="list" size={24} />
                  <strong>
                    {label("当前范围没有调用记录", "No calls in this range")}
                  </strong>
                  <p>
                    {label(
                      "逐次记录从本次升级后开始。可调整日期，或查看升级前的历史汇总。",
                      "Per-call records start after the upgrade. Adjust dates or view earlier totals.",
                    )}
                  </p>
                  <Button onClick={() => apply(initialFilters)}>
                    {label("查看最近 30 天", "View last 30 days")}
                  </Button>
                </div>
              ) : (
                <div className="ai-usage-table-scroll">
                  <table className="ai-usage-table">
                    <thead>
                      <tr>
                        {[
                          label("时间 / 入口", "Time / source"),
                          label("模型 / 模式", "Model / mode"),
                          label("结果", "Result"),
                          label("输入 / 输出", "Input / output"),
                          label("缓存输入", "Cached input"),
                          label("总 Token", "Total tokens"),
                          label("耗时", "Duration"),
                        ].map((h) => (
                          <th key={h}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {data.rows.map((row) => (
                        <tr key={row.id}>
                          <td>
                            <time dateTime={row.startedAt}>
                              {new Date(row.startedAt).toLocaleString(locale)}
                            </time>
                            <small>
                              {sources[row.source]} · {kinds[row.kind]}
                            </small>
                          </td>
                          <td>
                            <strong>{row.model || "—"}</strong>
                            <small title={row.revision ?? undefined}>
                              {row.mode === "code"
                                ? "Code"
                                : row.mode === "tools"
                                  ? "Tools"
                                  : "—"}{" "}
                              · {row.revision?.slice(0, 12) || "—"}
                            </small>
                            {row.returnedModel &&
                              row.returnedModel !== row.model && (
                                <small>
                                  {label("实际返回：", "Returned: ")}
                                  {row.returnedModel}
                                </small>
                              )}
                          </td>
                          <td>
                            <span
                              className={`ai-call-status is-${row.status.toLowerCase()}`}
                            >
                              {statuses[row.status]}
                            </span>
                            {row.errorCode && <small>{row.errorCode}</small>}
                          </td>
                          <td>
                            {["TOOL", "RETRIEVAL"].includes(row.kind)
                              ? "—"
                              : `${number(row.inputTokens)} / ${row.kind === "EMBEDDING" ? "—" : number(row.outputTokens)}`}
                          </td>
                          <td>
                            {row.kind === "CHAT"
                              ? number(row.cachedInputTokens)
                              : "—"}
                          </td>
                          <td>
                            {["TOOL", "RETRIEVAL"].includes(row.kind)
                              ? "—"
                              : number(row.totalTokens)}
                          </td>
                          <td>
                            {row.durationMs === null
                              ? label("进行中", "Running")
                              : `${(row.durationMs / 1000).toFixed(1)}s`}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {data.total > data.pageSize && (
                <nav
                  className="ai-usage-pagination"
                  aria-label={label("调用记录分页", "Call pagination")}
                >
                  <Button
                    disabled={page <= 1}
                    onClick={() => setPage(page - 1)}
                  >
                    {label("上一页", "Previous")}
                  </Button>
                  <span>
                    {page} /{" "}
                    {Math.max(1, Math.ceil(data.total / data.pageSize))}
                  </span>
                  <Button
                    disabled={page * data.pageSize >= data.total}
                    onClick={() => setPage(page + 1)}
                  >
                    {label("下一页", "Next")}
                  </Button>
                </nav>
              )}
            </section>
            <section
              hidden={view !== "legacy"}
              className="ai-usage-legacy"
              aria-label={label("历史汇总", "Earlier totals")}
            >
              <p className="muted">
                {label(
                  "以下用量来自升级前的每日汇总，未记录模型归属，未与上方逐次账本重复合计。",
                  "These daily totals predate per-call records. Model attribution is unavailable and these values are excluded above.",
                )}
              </p>
              {data.legacy.length === 0 ? (
                <p className="muted">
                  {label(
                    "此范围没有历史汇总，请点击上方“查看历史汇总”。",
                    "No earlier totals in this range. Select View earlier usage above.",
                  )}
                </p>
              ) : (
                <ul>
                  {data.legacy.map((row, index) => (
                    <li key={index}>
                      {row.periodStart} · {number(row.tokens)} Token ·{" "}
                      {row.calls} {label("次调用", "calls")} · {row.queries}{" "}
                      {label("次检索", "retrievals")}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
