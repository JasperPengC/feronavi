import { TableScroll } from "../components/ui/TableScroll.tsx";
/**
 * 导入向导（第九期 W7，四步：上传 → 映射 → 试运行 → 确认）
 *
 * 三处刻意的设计：
 *   1 映射步骤把「用户映射」单独列出并要求逐个确认 —— 规范明确人名到 ID 不许自动猜（重名/离职/外部人员）
 *   2 试运行结果用「将创建 / 将跳过（已导入过）/ 失败」三栏，**先看统计再决定**
 *   3 回滚按钮旁写明「仅删除仍处于导入版本的工作项；已修改或版本未知的工作项保留」
 */
import { useEffect, useRef, useState } from "react";
import { PageTabs, TabPanel } from "../components/ui/PageTabs.tsx";
import { useActor } from "../lib/actor.ts";
import { readUnverifiedImportWrites, saveUnverifiedImportWrites, type UnverifiedImportWrites } from "../lib/import-write-state.ts";
import { useParams } from "@tanstack/react-router";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiPost, apiPut, apiUpload, ApiError } from "../lib/api.ts";
import { PageHead } from "../components/Page.tsx";
import { toast } from "../components/ui/Toast.tsx";
import { t, useLocale } from "../i18n/index.ts";
import { Select } from "../components/Select.tsx";
import { confirmDialog } from "../components/Dialog.tsx";
import { Icon } from "../components/Icon.tsx";
import { Button } from "../components/ui/Button.tsx";
import { Checkbox } from "../components/Checkbox.tsx";
import { ImportMappingEditor, IMPORT_TARGETS as TARGETS } from "../components/import/ImportMappingEditor.tsx";
import { ImportLossSummary } from "../components/import/ImportLossSummary.tsx";
import { importMappingSignature, normalizeImportMapping, type ImportMapping } from "../../shared/import-mapping.ts";
import "../styles/import-mapping.css";
import { StateBlock } from "../components/ui/StateBlock.tsx";

interface Batch {
  id: string; status: string; filename: string | null; totalRows: number;
  createdCount: number; failedCount: number; header?: string[]; encoding?: string | null;
}
interface DryResult { fingerprint?: string; totalRows: number; willCreate: number; willSkip: number; failed: number; errorReport: { index: number; reason?: string; externalId?: string }[] }
interface BatchDetail extends Batch {
  preview?: DryResult | null;
  header: string[];
  fieldMap: Record<string, string>;
  rows?: Record<string, string>[];
  source?: string;
  mappingConfig?: Partial<ImportMapping>;
  rollbackResult?: RollbackResult | null;
  inputFingerprint?: string;
}
interface ImportResult { created: number; skipped: number; failed: number; status: string }
interface RollbackResult { removed: number; retainedModified: number; retainedUnknown: number; skippedDeleted: number }
interface Suggestions { source: string; fieldMap: Record<string, string>; valueMaps: Record<string, Record<string, string>>; externalIdColumn: string | null; notes: string[] }
type ImportStep = 0 | 1 | 2 | 3;

const STATUS_KEYS: Record<string, string> = {
  DRY_RUN: "im.sPending", PENDING_CONFIRM: "im.sConfirm", RUNNING: "im.sWriting",
  SUCCEEDED: "im.sDone", PARTIAL: "im.sPartial", FAILED: "im.sFailed", ROLLED_BACK: "im.sRolledBack",
};

function statusLabel(status: string) { return STATUS_KEYS[status] ? t(STATUS_KEYS[status]!) : status; }
function ImportSteps({ step }: { step: ImportStep }) {
  return <ol className="import-flow-steps" aria-label={t("im.wizardLabel")}>
    {["im.progressPick", "im.progressMap", "im.progressValidate", "im.progressConfirm"].map((key, index) => (
      <li key={key} aria-current={step === index ? "step" : undefined} data-complete={index < step || undefined}>
        <span className="import-step-number" aria-hidden="true">{index + 1}</span><span>{t(key)}</span>
      </li>
    ))}
  </ol>;
}

export function ImportPage() {
  useLocale();
  const { projectId } = useParams({ from: "/_app/projects/$projectId/import" });
  const actor = useActor();
  return <ImportWorkspace key={`${actor.memberId}:${projectId}`} projectId={projectId} accountId={actor.memberId} />;
}

function ImportWorkspace({ projectId, accountId }: { projectId: string; accountId: string }) {
  const [section, setSection] = useState("import");
  const qc = useQueryClient();
  const writePending = useIsMutating({ mutationKey: ["import-write", projectId] }) > 0;
  const [batchId, setBatchId] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [source, setSource] = useState("CSV");
  const [rollbackResult, setRollbackResult] = useState<RollbackResult | null>(null);
  const unverifiedKey = `feronavi:import-unverified:${accountId}:${projectId}`;
  const [unverified, setUnverified] = useState(() => readUnverifiedImportWrites(unverifiedKey));
  const unverifiedRef = useRef(unverified);
  const markUnverified = (kind: keyof UnverifiedImportWrites, id: string, value: boolean) => {
    const current = unverifiedRef.current;
    const next = { ...current, [kind]: value ? [...new Set([...current[kind], id])] : current[kind].filter(item => item !== id) };
    unverifiedRef.current = next;
    saveUnverifiedImportWrites(unverifiedKey, next);
    setUnverified(next);
  };
  const unknownRollback = unverified.rollback[0] ?? null;
  const [rollbackVerifiedWithoutCounts, setRollbackVerifiedWithoutCounts] = useState(false);
  const [readingRollback, setReadingRollback] = useState(false);
  const rollbackLock = useRef(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const batches = useQuery({
    queryKey: ["imports", projectId],
    queryFn: () => apiGet<{ batches: Batch[] }>(`/api/v1/projects/${projectId}/imports`),
  });
  const upload = useMutation({
    mutationFn: async ({ selectedFile, selectedSource }: { selectedFile: File; selectedSource: string }) => {
      const fd = new FormData();
      fd.append("source", selectedSource);
      fd.append("file", selectedFile);
      return apiUpload<{ batchId: string }>(`/api/v1/projects/${projectId}/imports`, fd);
    },
    onSuccess: async (result) => {
      setUploadError(null); setFile(null); setBatchId(result.batchId);
      await qc.invalidateQueries({ queryKey: ["imports", projectId] });
    },
    onError: (error) => setUploadError(error instanceof Error && error.message ? error.message : t("im.uploadFailed")),
  });
  const readRollback = async (id: string) => {
    setReadingRollback(true);
    try {
      const batch = await apiGet<BatchDetail>(`/api/v1/imports/${id}`);
      qc.setQueryData(["import", id], batch);
      await qc.invalidateQueries();
      if (batch.status === "ROLLED_BACK") {
        setRollbackResult(batch.rollbackResult ?? null);
        setRollbackVerifiedWithoutCounts(!batch.rollbackResult);
        markUnverified("rollback", id, false);
      }
    } catch { /* 未能读回终态，继续保持未知状态和防重提。 */ }
    finally { setReadingRollback(false); }
  };
  const rollback = useMutation({
    mutationKey: ["import-write", projectId],
    mutationFn: (id: string) => apiPost<RollbackResult>(`/api/v1/imports/${id}/rollback`, {}),
    onSuccess: async (data, id) => {
      setRollbackResult(data);
      setRollbackVerifiedWithoutCounts(false);
      toast.success(t("im.rolledBack"));
      if (id === batchId) setBatchId(null);
      await qc.invalidateQueries({ queryKey: ["imports", projectId] });
      await qc.invalidateQueries({ queryKey: ["import", id] });
    },
    onError: (error, id) => {
      toast.error(error instanceof ApiError ? error.message : t("im.rollbackFailed"));
      if (!(error instanceof ApiError) || error.status >= 500 || error.status === 408) {
        setRollbackResult(null); setRollbackVerifiedWithoutCounts(false); markUnverified("rollback", id, true);
        void readRollback(id);
      } else { void qc.invalidateQueries(); }
    },
    onSettled: () => { rollbackLock.current = false; },
  });
  const newBatch = () => { setBatchId(null); setFile(null); setSource("CSV"); setUploadError(null); };
  const items = batches.data?.batches ?? [];

  return <div className={`page project-refinement import-page import-workspace${section === "history" ? " data-page" : ""}`}>
    <PageHead title={t("im.title")} actions={batchId ? <Button disabled={writePending} onClick={() => { newBatch(); setSection("import"); }}>{t("im.newBatch")}</Button> : undefined} />
    {rollbackResult && <p className="import-result" role="status">{t("im.rollbackResult", { removed: String(rollbackResult.removed), modified: String(rollbackResult.retainedModified), unknown: String(rollbackResult.retainedUnknown), deleted: String(rollbackResult.skippedDeleted) })}</p>}
    {rollbackVerifiedWithoutCounts && <p role="status">{t("im.rollbackVerifiedWithoutCounts")}</p>}
    {unknownRollback && <div role="status"><p>{t("im.rollbackUnknown")}</p>
      <Button disabled={readingRollback} onClick={() => void readRollback(unknownRollback)}>{t("im.readRollback")}</Button></div>}
    <PageTabs id="import" label={t("im.title")} value={section} onChange={setSection} tabs={[
      { value: "import", label: t("sections.import") }, { value: "history", label: t("im.historyTitle") },
    ]} />
    <TabPanel tabsId="import" value="import" activeValue={section}>
      <div className="import-flow">
        {batchId ? <ImportBatch key={batchId} batchId={batchId} projectId={projectId}
          unknownWrite={unverified.confirm.includes(batchId)} markUnknown={value => markUnverified("confirm", batchId, value)} /> : <>
          <ImportSteps step={0} />
          <section className="import-flow-panel" aria-labelledby="import-upload-title">
            <h2 id="import-upload-title">{t("im.step1")}</h2>
            <p className="import-description">{t("im.fileHint")}</p>
            <Select label={t("im.source")} ariaLabel={t("im.source")} value={source} onChange={setSource} disabled={upload.isPending}
              options={[{ value: "CSV", label: t("im.sourceGeneric") }, { value: "JIRA_API", label: t("im.sourceJiraCsv") }, { value: "ZENTAO_API", label: t("im.sourceZentaoCsv") }]} />
            <p className="import-description">{t("im.sourceFileHint")}</p>
            <label className="import-file-picker" data-has-file={!!file}>
              <input type="file" accept=".csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" aria-label={t("imp.chooseFile")} disabled={upload.isPending}
                onChange={(event) => {
                  const selectedFile = event.target.files?.[0] ?? null;
                  const invalid = selectedFile && (!/\.(csv|xlsx)$/iu.test(selectedFile.name) ? "im.fileUnsupported" : selectedFile.size > 20 * 1024 * 1024 ? "im.fileTooLarge" : null);
                  setFile(invalid ? null : selectedFile); setUploadError(invalid ? t(invalid) : null);
                  if (invalid) event.target.value = "";
                }} />
              <Icon name="file" size={24} />
              <span>{file ? t("im.fileReady", { name: file.name }) : t("imp.chooseFile")}</span>
              <small>CSV / XLSX</small>
            </label>
            {uploadError && <p className="field-error" role="alert">{uploadError}</p>}
            <div className="import-flow-actions">
              <Button variant="primary" loading={upload.isPending} disabled={!file}
                onClick={() => { if (file && !upload.isPending) upload.mutate({ selectedFile: file, selectedSource: source }); }}><Icon name="upload" size={14} />{t("im.upload")}</Button>
            </div>
          </section>
        </>}
      </div>

    </TabPanel>
    <TabPanel tabsId="import" value="history" activeValue={section}>
      <section className="import-history data-fill" aria-labelledby="import-history-title">
        <div className="import-section-heading">
          <h2 id="import-history-title">{t("im.historyTitle")}</h2><p>{t("im.historyHint")}</p>
        </div>
        {batches.isLoading ? <StateBlock kind="loading" title={t("common.loading")} />
          : batches.isError ? <StateBlock kind="error" title={t("im.historyLoadFailed")} action={() => void batches.refetch()} actionLabel={t("common.reload")} />
            : items.length === 0 ? <p className="import-history-empty">{t("im.noBatches")}</p>
              : <TableScroll label={t("im.historyTitle")} resetKey={projectId}>
        <table className="import-history-table">
                <thead><tr><th>{t("im.colFile")}</th><th>{t("im.colStatus")}</th><th>{t("im.colResult")}</th><th className="table-actions">{t("im.actions")}</th></tr></thead>
                <tbody>{items.map((batch) => <tr key={batch.id} data-selected={batchId === batch.id || undefined}>
                  <td data-label={t("im.colFile")}><div className="row-title">
                    <span className="row-avatar" aria-hidden="true"><Icon name="file" size={14} /></span>
                    <span className="row-name">{batch.filename ?? t("im.untitled")}</span>
                  </div></td>
                  <td data-label={t("im.colStatus")}><span className={`status-pill ${batch.status === "SUCCEEDED" ? "dot-green" : batch.status === "FAILED" ? "dot-red" : "dot-amber"}`}>{statusLabel(batch.status)}</span></td>
                  <td data-label={t("im.colResult")} className="import-batch-summary">{t("im.batchSummary", { created: String(batch.createdCount), failed: String(batch.failedCount), total: String(batch.totalRows) })}</td>
                  <td data-label={t("im.actions")}><div className="import-batch-actions">
                    <Button size="sm" disabled={upload.isPending || rollback.isPending || writePending} onClick={() => { setBatchId(batch.id); setUploadError(null); setSection("import"); }}>{t("im.view")}</Button>
                    {["SUCCEEDED", "PARTIAL", "FAILED"].includes(batch.status) && <Button size="sm" variant="danger" disabled={rollback.isPending || writePending || !!unknownRollback} title={t("imp.rollbackWarn")}
                      onClick={async () => {
                        if (rollbackLock.current || unknownRollback) return;
                        rollbackLock.current = true;
                        if (await confirmDialog(t("im.rollbackConfirm"), { danger: true })) rollback.mutate(batch.id);
                        else rollbackLock.current = false;
                      }}>{t("im.rollback")}</Button>}
                  </div></td>
                </tr>)}</tbody>
              </table>
        </TableScroll>}
      </section>
    </TabPanel>
  </div>;
}

function ImportBatch({ batchId, projectId, unknownWrite, markUnknown }: { batchId: string; projectId: string; unknownWrite: boolean; markUnknown: (value: boolean) => void }) {
  const detail = useQuery({ queryKey: ["import", batchId], queryFn: () => apiGet<BatchDetail>(`/api/v1/imports/${batchId}`) });
  if (detail.isLoading) return <><ImportSteps step={1} /><StateBlock kind="loading" title={t("common.loading")} /></>;
  if (detail.isError || !detail.data) return <StateBlock kind="error" title={t("im.batchLoadFailed")} action={() => void detail.refetch()} actionLabel={t("common.reload")} />;
  // The keyed workspace owns drafts and previews; responses from a previous batch cannot enter this one.
  return <ImportBatchSession key={batchId} batch={detail.data} projectId={projectId} unknownWrite={unknownWrite} markUnknown={markUnknown} />;
}

function ImportBatchSession({ batch, projectId, unknownWrite, markUnknown }: { batch: BatchDetail; projectId: string; unknownWrite: boolean; markUnknown: (value: boolean) => void }) {
  const qc = useQueryClient();
  const serverMapping = normalizeImportMapping({ ...batch.mappingConfig, fieldMap: batch.fieldMap });
  const [mapping, setMapping] = useState<ImportMapping>(() => serverMapping);
  const { fieldMap } = mapping;
  const [lossAcknowledged, setLossAcknowledged] = useState(false);
  const members = useQuery({ queryKey: ["project-members", projectId], queryFn: () => apiGet<{ members: { id: string; name: string; username?: string }[] }>(`/api/v1/projects/${projectId}/members`).then(reply => reply.members), retry: false });
  const suggestions = useQuery({ queryKey: ["import-suggestions", batch.id], queryFn: () => apiGet<Suggestions>(`/api/v1/imports/${batch.id}/suggestions`), retry: false });
  const [savedSignature, setSavedSignature] = useState(() => importMappingSignature(serverMapping));
  const [savedFingerprint, setSavedFingerprint] = useState(() => batch.inputFingerprint);
  const [preview, setPreview] = useState<{ signature: string; result: DryResult } | null>(() => batch.preview && batch.status === "PENDING_CONFIRM" ? { signature: importMappingSignature(serverMapping), result: batch.preview } : null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<ImportStep>(() => batch.preview || ["SUCCEEDED", "PARTIAL", "FAILED", "ROLLED_BACK", "RUNNING"].includes(batch.status) ? 3 : Object.values(batch.fieldMap).includes("title") ? 2 : 1);
  const confirmLock = useRef(false);
  const signature = importMappingSignature(mapping);
  const latestSignature = useRef(signature);
  latestSignature.current = signature;
  const serverSignature = importMappingSignature(serverMapping);
  const serverState = JSON.stringify([serverSignature, batch.inputFingerprint, batch.preview, batch.status, batch.createdCount, batch.failedCount]);
  const lastServerState = useRef(serverState);
  useEffect(() => {
    if (lastServerState.current === serverState) return;
    lastServerState.current = serverState;
    const terminal = ["SUCCEEDED", "PARTIAL", "FAILED", "ROLLED_BACK", "RUNNING"].includes(batch.status);
    const clean = signature === savedSignature || signature === serverSignature;
    if (clean) {
      setMapping(normalizeImportMapping({ ...batch.mappingConfig, fieldMap: batch.fieldMap }));
    }
    setLossAcknowledged(false);
    setSavedSignature(serverSignature);
    setSavedFingerprint(batch.inputFingerprint);
    setPreview(clean && !terminal && batch.preview ? { signature: serverSignature, result: batch.preview } : null);
    setResult(null);
    if (terminal || (clean && batch.preview)) setStep(3);
    else if (clean) setStep(Object.values(batch.fieldMap).includes("title") ? 2 : 1);
  }, [serverState, serverSignature, batch, signature, savedSignature]);
  useEffect(() => {
    if (unknownWrite && ["SUCCEEDED", "PARTIAL", "FAILED", "ROLLED_BACK"].includes(batch.status)) markUnknown(false);
  }, [unknownWrite, batch.status, markUnknown]);
  const targets = Object.values(fieldMap).filter(Boolean);
  const missingTitle = !targets.includes("title");
  const duplicateTargets = new Set(targets).size !== targets.length;
  const mappingChanged = signature !== savedSignature;
  const readOnly = !!result || ["SUCCEEDED", "ROLLED_BACK", "RUNNING"].includes(batch.status);
  const unknownActive = unknownWrite && !["SUCCEEDED", "PARTIAL", "FAILED", "ROLLED_BACK"].includes(batch.status);
  const validPreview = !unknownActive && preview?.result.fingerprint && preview.result.fingerprint === savedFingerprint && preview.signature === signature && !mappingChanged ? preview.result : null;
  const refresh = () => qc.invalidateQueries({ queryKey: ["imports", projectId] });
  const onError = (cause: unknown, key: string) => setError(cause instanceof ApiError ? cause.message : t(key));

  const saveMapping = useMutation({
    mutationKey: ["import-write", projectId],
    mutationFn: (snapshot: { mapping: ImportMapping; signature: string }) => apiPut<{ inputFingerprint: string }>(`/api/v1/imports/${batch.id}/mapping`, snapshot.mapping),
    onSuccess: (data, snapshot) => {
      qc.setQueryData<BatchDetail>(["import", batch.id], (current) => current ? {
        ...current, status: "PENDING_CONFIRM", preview: null, fieldMap: snapshot.mapping.fieldMap,
        mappingConfig: { ...current.mappingConfig, ...snapshot.mapping },
        inputFingerprint: data.inputFingerprint,
      } : current);
      setSavedSignature(snapshot.signature); setPreview(null); setLossAcknowledged(false); setError(null);
      setSavedFingerprint(data.inputFingerprint);
      if (latestSignature.current === snapshot.signature) setStep(2);
      toast.success(t("im.mappingSaved")); void refresh();
    },
    onError: (cause) => onError(cause, "im.saveMappingFailed"),
  });
  const runDry = useMutation({
    mutationFn: (snapshot: { signature: string; fingerprint: string }) => apiPost<DryResult>(`/api/v1/imports/${batch.id}/dry-run`, { expectedFingerprint: snapshot.fingerprint }),
    onSuccess: (data, snapshot) => { if (latestSignature.current !== snapshot.signature || data.fingerprint !== snapshot.fingerprint) return; setPreview({ signature: snapshot.signature, result: data }); setLossAcknowledged(false); setStep(3); setError(null); void refresh(); },
    onError: (cause) => { onError(cause, "im.dryRunFailed"); void qc.invalidateQueries({ queryKey: ["import", batch.id] }); },
  });
  const confirm = useMutation({
    mutationKey: ["import-write", projectId],
    mutationFn: (expectedFingerprint: string) => apiPost<ImportResult>(`/api/v1/imports/${batch.id}/confirm`, { expectedFingerprint }),
    onSuccess: (data) => {
      setResult(data); setPreview(null); markUnknown(false); setError(null);
      qc.setQueryData<BatchDetail>(["import", batch.id], (current) => current ? { ...current, status: data.status, createdCount: data.created, failedCount: data.failed } : current);
      toast.success(t("im.importComplete")); void refresh();
    },
    onError: (cause) => { setPreview(null); setLossAcknowledged(false); markUnknown(!(cause instanceof ApiError) || cause.status >= 500 || cause.status === 408); setStep(2); onError(cause, "im.writeFailed"); void qc.invalidateQueries({ queryKey: ["import", batch.id] }); void refresh(); },
    onSettled: () => { confirmLock.current = false; },
  });
  const busy = saveMapping.isPending || runDry.isPending || confirm.isPending;
  const canValidate = !busy && !readOnly && !missingTitle && !duplicateTargets && !mappingChanged && !unknownActive && !!savedFingerprint;
  const editMapping = () => { if (!busy && !readOnly) { setStep(1); setError(null); } };
  const changeMapping = (next: ImportMapping) => { setMapping(normalizeImportMapping(next)); setPreview(null); setLossAcknowledged(false); setError(null); };
  const validate = () => { if (canValidate && savedFingerprint) { setPreview(null); setStep(2); setError(null); runDry.mutate({ signature, fingerprint: savedFingerprint }); } };
  const confirmImport = () => {
    if (confirmLock.current || busy || readOnly || unknownActive || !lossAcknowledged || !validPreview?.fingerprint || validPreview.willCreate <= 0) return;
    confirmLock.current = true;
    confirm.mutate(validPreview.fingerprint);
  };

  return <>
    <ImportSteps step={step} />
    <section className="import-flow-panel" aria-busy={busy || undefined}>
      <div className="import-current-file"><Icon name="file" size={18} /><strong>{batch.filename ?? t("im.untitled")}</strong>
        <span>{t("im.batchRows", { count: String(batch.totalRows) })}</span>
        {batch.source && <span>{t("im.fixedSource", { source: t(batch.source === "JIRA_API" ? "im.sourceJiraCsv" : batch.source === "ZENTAO_API" ? "im.sourceZentaoCsv" : "im.sourceGeneric") })}</span>}
        {batch.encoding && <span>{t("im.encoding", { encoding: batch.encoding })}</span>}
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
      {unknownActive && <div role="status"><p>{t("im.writeUnknown")}</p><Button onClick={() => void qc.invalidateQueries({ queryKey: ["import", batch.id] })}>{t("im.checkBatch")}</Button></div>}
      {step === 1 && <>
        <h2>{t("im.step2")}</h2><p className="import-description">{t("im.mapHint")}</p>
        {suggestions.isSuccess && <div className="import-suggestions">
          <p>{t("im.suggestionsHint")}</p>
          <Button disabled={readOnly || confirm.isPending} onClick={() => changeMapping(normalizeImportMapping({ ...mapping, fieldMap: suggestions.data.fieldMap, valueMaps: suggestions.data.valueMaps, externalIdColumn: suggestions.data.externalIdColumn }))}>{t("im.applySuggestions")}</Button>
        </div>}
        {suggestions.isError && <p className="import-description">{t("im.suggestionsFailed")}</p>}
        <ImportMappingEditor mapping={mapping} header={batch.header} rows={batch.rows ?? []}
          members={members.data ?? []} membersState={members.isSuccess ? "ready" : members.isError ? "error" : "loading"}
          disabled={readOnly || confirm.isPending} onChange={changeMapping} />
        {missingTitle && <p className="import-validation-message">{t("im.needTitle")}</p>}
        {duplicateTargets && <p className="field-error" role="alert">{t("im.duplicateMapping")}</p>}
        {mappingChanged && !missingTitle && !duplicateTargets && <p className="import-validation-message">{t("im.mappingChanged")}</p>}
        <div className="import-flow-actions"><Button variant="primary" loading={saveMapping.isPending} disabled={busy || readOnly || missingTitle || duplicateTargets}
          onClick={() => saveMapping.mutate({ mapping: normalizeImportMapping(mapping), signature })}>{t("im.saveMapping")}</Button></div>
      </>}
      {step === 2 && <>
        <h2>{t("im.step3")}</h2><p className="import-description">{t("im.validationHint")}</p>
        <dl className="import-mapping-summary">{Object.entries(fieldMap).filter(([, target]) => target).map(([column, target]) =>
          <div key={column}><dt>{column}</dt><dd>{t(TARGETS.find(([value]) => value === target)?.[1] ?? target)}</dd></div>)}</dl>
        <div className="import-flow-actions"><Button disabled={busy || readOnly} onClick={editMapping}>{t("im.editMapping")}</Button>
          <Button variant="primary" loading={runDry.isPending} disabled={!canValidate} onClick={validate}>{t("im.dryRun")}</Button></div>
      </>}
      {step === 3 && <>
        <h2>{result ? t("im.importComplete") : t("im.confirmTitle")}</h2>
        {validPreview ? <>
          <div className="import-validation-summary" role="status">
            <strong>{t("im.willCreate", { count: String(validPreview.willCreate) })}</strong>
            <span>{t("im.willSkip", { count: String(validPreview.willSkip) })}</span>
            <span data-error={validPreview.failed > 0 || undefined}>{t("im.failedRows", { count: String(validPreview.failed) })}</span>
          </div>
          {validPreview.failed > 0 && <p className="import-description">{t("im.validationFailedRows")}</p>}
          {validPreview.errorReport.length > 0 && <>
            <p className="import-error-summary">{t("im.errorSummary", { shown: String(Math.min(20, validPreview.errorReport.length)), total: String(validPreview.failed) })}</p>
            <TableScroll className="import-errors-scroll" label={t("im.colResult")}><table className="import-error-table">
              <thead><tr><th>{t("im.colRow")}</th><th>{t("im.colExternalId")}</th><th>{t("im.colReason")}</th></tr></thead>
              <tbody>{validPreview.errorReport.slice(0, 20).map((row, index) => <tr key={`${row.index}-${index}`}><td data-label={t("im.colRow")}>{row.index}</td><td data-label={t("im.colExternalId")}>{row.externalId ?? "—"}</td><td data-label={t("im.colReason")}>{row.reason ?? "—"}</td></tr>)}</tbody>
            </table></TableScroll>
          </>}
          <ImportLossSummary header={batch.header} mapping={mapping} />
          <Checkbox checked={lossAcknowledged} label={t("im.lossAcknowledge")} disabled={busy || readOnly} onChange={setLossAcknowledged} />
          {validPreview.willCreate === 0 && <p className="import-validation-message">{t("im.nothingToImport")}</p>}
          <div className="import-flow-actions"><Button disabled={busy} onClick={editMapping}>{t("im.editMapping")}</Button>
            <Button disabled={!canValidate} onClick={validate}>{t("im.revalidate")}</Button>
            {validPreview.willCreate > 0 && <Button variant="primary" loading={confirm.isPending} disabled={busy || readOnly || !lossAcknowledged || unknownActive} onClick={confirmImport}>{t("im.confirmCount", { count: String(validPreview.willCreate) })}</Button>}
          </div>
        </> : result ? <p className="import-result" role="status">{t("im.resultSummary", { created: String(result.created), skipped: String(result.skipped), failed: String(result.failed) })}</p>
          : <div className="import-result"><span className="status-pill">{statusLabel(batch.status)}</span><p>{t("im.batchSummary", { created: String(batch.createdCount), failed: String(batch.failedCount), total: String(batch.totalRows) })}</p>
            {readOnly ? <p className="import-description">{t("im.batchReadOnly")}</p> : <Button onClick={editMapping}>{t("im.editMapping")}</Button>}
          </div>}
      </>}
    </section>
  </>;
}
