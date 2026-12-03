import "../../styles/embedding-change.css";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiPost, ApiError } from "../../lib/api.ts";
import type {
  EmbeddingChangePreview,
  EmbeddingChangeView,
} from "../../../shared/ai-provider-change.ts";
import { Modal } from "../ui/Modal.tsx";
import { Button } from "../ui/Button.tsx";
import { TextInput } from "../ui/TextInput.tsx";
import { SettingsSection } from "./SettingsSection.tsx";
import { useLocale } from "../../i18n/index.ts";

export function EmbeddingChangeDialog({
  preview,
  onClose,
  onConfirmed,
}: {
  preview: EmbeddingChangePreview;
  onClose: () => void;
  onConfirmed: () => void;
}) {
  const en = useLocale() === "en-US";
  const [step, setStep] = useState(1),
    [model, setModel] = useState(""),
    [ack, setAck] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const close = () => {
    if (!busy) onClose();
  };
  const submit = async () => {
    if (busy || !ack || model !== preview.targetModel) return;
    setBusy(true);
    setError("");
    try {
      await apiPost(`/api/v1/ai/embedding-changes/${preview.id}/confirm`, {
        token: preview.token,
        acknowledged: true,
        modelName: model,
      });
      onConfirmed();
    } catch (e) {
      setError(
        e instanceof ApiError
          ? e.message
          : en
            ? "Unable to start rebuilding."
            : "无法启动重建，请重试。",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      title={
        en
          ? `Embedding model change · Step ${step} of 2`
          : `向量模型变更 · 第 ${step}/2 步`
      }
      onClose={close}
      footer={
        <>
          <Button onClick={close} disabled={busy}>
            {en ? "Cancel" : "取消"}
          </Button>
          {step === 1 ? (
            <Button variant="primary" onClick={() => setStep(2)}>
              {en ? "Continue" : "继续确认"}
            </Button>
          ) : (
            <>
              <Button disabled={busy} onClick={() => setStep(1)}>
                {en ? "Back" : "返回预览"}
              </Button>
              <Button
                variant="primary"
                loading={busy}
                disabled={busy || !ack || model !== preview.targetModel}
                onClick={() => void submit()}
              >
                {en ? "Confirm and rebuild" : "确认并开始重建"}
              </Button>
            </>
          )}
        </>
      }
    >
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
      <dl className="embedding-change-facts">
        <dt>{en ? "Current model" : "当前模型"}</dt>
        <dd>{preview.sourceModel ?? "—"}</dd>
        <dt>{en ? "Target model" : "目标模型"}</dt>
        <dd>{preview.targetModel}</dd>
        <dt>{en ? "Endpoint" : "服务地址"}</dt>
        <dd>{preview.targetHost ?? "—"}</dd>
        <dt>{en ? "Scope" : "影响范围"}</dt>
        <dd>
          {en
            ? `${preview.documents} documents · ${preview.chunks} existing chunks`
            : `${preview.documents} 篇文档 · 现有 ${preview.chunks} 个切片`}
        </dd>
        <dt>{en ? "Dimensions" : "向量维度"}</dt>
        <dd>{preview.dimensions ?? "—"}</dd>
      </dl>
      <p>
        {preview.rebuildRequired
          ? en
            ? "Rebuilding calls the target model and may incur charges. The current index remains available; the new model takes effect only after every document passes validation."
            : "重建会调用目标模型并可能产生费用。重建期间继续使用旧索引，所有文档验证成功后才会切换。"
          : en
            ? "Vector search will be disabled after confirmation; keyword search remains available."
            : "确认后将停用向量检索，关键词检索仍可用。"}
      </p>
      <p className="muted">
        {en
          ? "A provider may update a model without changing its name. Rebuild explicitly after such updates."
          : "供应商可能在不改模型名称的情况下更新模型；这种情况也应主动重新生成向量。"}
      </p>
      {step === 2 && (
        <div className="settings-form-fields">
          <label className="embedding-change-ack">
            <input
              type="checkbox"
              checked={ack}
              disabled={busy}
              onChange={(e) => setAck(e.target.checked)}
            />
            {en
              ? "I understand the scope and possible model charges."
              : "我已了解影响范围和可能产生的模型调用费用。"}
          </label>
          <TextInput
            label={en ? "Enter the target model name" : "输入目标模型名称"}
            value={model}
            disabled={busy}
            onChange={(e) => setModel(e.target.value)}
            autoComplete="off"
          />
        </div>
      )}
    </Modal>
  );
}

const statusNames: Record<string, string> = {
  PENDING: "等待重建",
  RUNNING: "重建中",
  SUCCEEDED: "已生效",
  FAILED: "失败，保留旧索引",
  CANCELLED: "已取消",
};
export function EmbeddingChangeHistory() {
  const en = useLocale() === "en-US",
    qc = useQueryClient();
  const [preview, setPreview] = useState<EmbeddingChangePreview | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ["ai-embedding-changes"],
    queryFn: () =>
      apiGet<{ changes: EmbeddingChangeView[] }>(
        "/api/v1/ai/embedding-changes",
      ),
    refetchInterval: (q) =>
      q.state.data?.changes.some(
        (c) => c.status === "PENDING" || c.status === "RUNNING",
      )
        ? 3000
        : false,
    retry: false,
  });
  const signature = query.data?.changes
      .map((c) => `${c.id}:${c.status}`)
      .join("|"),
    previous = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (previous.current !== undefined && previous.current !== signature) {
      void qc.invalidateQueries({ queryKey: ["ai-providers"] });
      void qc.invalidateQueries({ queryKey: ["ai-status"] });
    }
    previous.current = signature;
  }, [signature, qc]);
  const action = async (row: EmbeddingChangeView, retry: boolean) => {
    setBusy(row.id);
    setError("");
    try {
      if (retry)
        setPreview(
          await apiPost<EmbeddingChangePreview>(
            `/api/v1/ai/embedding-changes/${row.id}/retry-preview`,
            {},
          ),
        );
      else await apiPost(`/api/v1/ai/embedding-changes/${row.id}/cancel`, {});
      await query.refetch();
    } catch (e) {
      setError(
        e instanceof ApiError ? e.message : en ? "Request failed" : "请求失败",
      );
    } finally {
      setBusy(null);
    }
  };
  if (query.isLoading) return null;
  if (!query.isError && !error && !query.data?.changes.length) return (
    <div className="embedding-history-empty">
      <strong>{en ? "Index change history" : "向量索引变更"}</strong>
      <span>{en ? "No changes yet. Changes require confirmation and rebuild before taking effect." : "暂无变更。更换向量模型需确认并完成索引重建后才会生效。"}</span>
    </div>
  );
  return (
    <SettingsSection
      className="embedding-change-history"
      title={en ? "Embedding index changes" : "向量索引变更"}
      description={
        en
          ? "Each change keeps its own progress and result."
          : "每次变更保留独立进度和结果。失败后可重新预览确认，复用同版本已完成的页面。"
      }
    >
      {(error || query.isError) && (
        <p className="field-error" role="alert">
          {error || (en ? "Unable to load changes" : "无法读取变更记录")}
          <Button size="sm" onClick={() => void query.refetch()}>
            {en ? "Reload" : "重新加载"}
          </Button>
        </p>
      )}
      {!query.data?.changes.length && !query.isError && (
        <p className="muted">
          {en ? "No index changes yet." : "暂无向量索引变更。"}
        </p>
      )}
      <ul className="ai-provider-list">
        {query.data?.changes.map((row) => (
          <li key={row.id} className="ai-provider-row">
            <div className="ai-provider-row-main">
              <strong>
                {row.sourceModel ?? "—"} → {row.targetModel}
              </strong>
              <p>
                {en ? row.status : (statusNames[row.status] ?? row.status)} ·{" "}
                {row.processed}/{row.total} {en ? "documents" : "篇文档"}
              </p>
              {row.errorCode && (
                <p className="field-error" title={row.errorCode}>
                  {en
                    ? "The change was not applied. Check the model connection and preview a retry."
                    : ((
                        {
                          MODEL_VALIDATION_FAILED:
                            "目标模型验证失败，请检查连接和向量维度。",
                          PAGE_EMBEDDING_FAILED:
                            "部分文档向量生成失败，修复后可预览重试。",
                          CONFIGURATION_CHANGED:
                            "配置已经变化，请重新选择目标模型。",
                          DOCUMENTS_CHANGED:
                            "文档持续更新，本次未切换，请稍后重试。",
                          PROCESS_INTERRUPTED:
                            "任务中断，本次未切换，可预览重试。",
                          JOB_INTERRUPTED: "任务已中断，请确认后重新预览。",
                        } as Record<string, string>
                      )[row.errorCode] ??
                      "变更未生效，请检查模型连接后预览重试。")}
                </p>
              )}
            </div>
            <div className="ai-provider-row-actions">
              {["PENDING", "RUNNING"].includes(row.status) && (
                <Button
                  size="sm"
                  disabled={busy === row.id}
                  onClick={() => void action(row, false)}
                >
                  {en ? "Cancel" : "取消任务"}
                </Button>
              )}
              {["FAILED", "CANCELLED"].includes(row.status) && (
                <Button
                  size="sm"
                  disabled={busy === row.id}
                  onClick={() => void action(row, true)}
                >
                  {en ? "Preview retry" : "预览重试"}
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {preview && (
        <EmbeddingChangeDialog
          key={preview.id}
          preview={preview}
          onClose={() => setPreview(null)}
          onConfirmed={() => {
            setPreview(null);
            void query.refetch();
          }}
        />
      )}
    </SettingsSection>
  );
}
