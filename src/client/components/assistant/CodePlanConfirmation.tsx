import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { CodeJson, CodePlanReference, CodePlanState } from "../../../shared/code-mode.ts";
import type { RagProject, RagActionProposal } from "../../../shared/rag.ts";
import { apiGet, apiPost, ApiError } from "../../lib/api.ts";
import { invalidateWorkItemQueries } from "../../lib/query-keys.ts";
import { t } from "../../i18n/index.ts";
import { Button } from "../ui/Button.tsx";
import { assistantStepTitle } from "./AssistantExecution.tsx";

const labels: Record<string,string> = { title:"title",name:"name",description:"description",body:"body",content:"content",type:"type",priority:"priority",parentId:"parentId",assigneeId:"assigneeId",startDate:"startDate",dueDate:"dueDate",endDate:"endDate",releaseDate:"releaseDate",toStateKey:"toStateKey" };
function Value({value,stepIds,projects,field}: {value:CodeJson;stepIds:string[];projects:RagProject[];field:string}) {
  if (value && typeof value === "object" && !Array.isArray(value) && "$codeRef" in value) {
    const reference=value.$codeRef as {stepId:string;path:string[]};
    return <>{t("assistant.code.dependency",{index:stepIds.indexOf(reference.stepId)+1,path:reference.path.join(".")})}</>;
  }
  if (field === "projectId" && typeof value === "string") {
    const project=projects.find(project=>project.id===value);
    if(project)return <>{project.name} · {project.key}</>;
  }
  if (value === null) return <>{t("assistant.value.empty")}</>;
  if (typeof value === "object") return <pre>{JSON.stringify(value,null,2)}</pre>;
  if (typeof value === "boolean") return <>{t(value ? "assistant.closure.value.yes":"assistant.closure.value.no")}</>;
  return <span>{String(value)}</span>;
}
/** Fetch the whole immutable plan before consent; render business data as text only. */
export function CodePlanConfirmation({reference,conversationId,messageRequestId,accountId,canAct,projects,onChanged}: {
  reference:CodePlanReference;conversationId:string;messageRequestId:string;accountId:string;canAct:boolean;projects:RagProject[];onChanged?:()=>Promise<void>;
}) {
  const client=useQueryClient();
  const queryKey=["assistant-code-plan",accountId,conversationId,messageRequestId,reference.planId];
  const url=`/api/v1/rag/conversations/${encodeURIComponent(conversationId)}/requests/${encodeURIComponent(messageRequestId)}/plans/${encodeURIComponent(reference.planId)}`;
  const query=useQuery({queryKey,queryFn:()=>apiGet<CodePlanState>(url),retry:false,refetchInterval:q=>q.state.data?.status==="committing"?5000:false});
  const [reviewed,setReviewed]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState<string>(),[needsRead,setNeedsRead]=useState(false),[,tick]=useState(0);
  const lock=useRef(false),requestId=useRef<string | undefined>(undefined);
  const state=query.data,document=state?.document;
  const expiry=document?Date.parse(document.expiresAt):NaN;
  const expired=!!document&&(!Number.isFinite(expiry)||expiry<=Date.now());
  const matches=!!document&&state?.hash===reference.hash&&document.version===reference.version;
  const pending=state?.status==="prepared"&&!expired&&matches;
  useEffect(()=>{if(!pending)return;const timer=window.setTimeout(()=>tick(n=>n+1),Math.min(expiry-Date.now()+1,2147483647));return()=>window.clearTimeout(timer);},[pending,expiry]);
  async function refresh(){try{await query.refetch({throwOnError:true});setNeedsRead(false);}catch{setError(t("assistant.code.readFailed"));}}
  async function decide(decision:"confirm"|"reject") {
    if(lock.current||!canAct||!pending||needsRead||decision==="confirm"&&!reviewed)return;
    lock.current=true;setBusy(true);setError(undefined);requestId.current??=crypto.randomUUID();
    try {
      const current=await apiPost<CodePlanState>(url+"/decision",{decision,requestId:requestId.current,hash:state!.hash,version:document!.version});
      client.setQueryData(queryKey,current);setReviewed(false);
      await invalidateWorkItemQueries(client);
      await onChanged?.();
    } catch(cause) {setNeedsRead(true);setError(cause instanceof ApiError?cause.message:t("assistant.code.ambiguous"));}
    finally{lock.current=false;setBusy(false);}
  }
  async function cancel() {
    if(lock.current||!canAct||state?.status!=="committing")return;
    lock.current=true;setBusy(true);
    try{client.setQueryData(queryKey,await apiPost<CodePlanState>(url+"/cancel",{}));}
    catch{setError(t("assistant.code.ambiguous"));}
    finally{lock.current=false;setBusy(false);}
  }
  return <section className="assistant-action assistant-code-plan" aria-label={t("assistant.code.title")}>
    <div className="assistant-action-heading"><h3>{t("assistant.code.title")}</h3>{state&&<span role="status">{t(`assistant.code.status.${expired&&state.status==="prepared"?"expired":state.status}`)}</span>}</div>
    {query.isPending&&<p role="status">{t("assistant.code.loading")}</p>}
    {query.isError&&<p role="alert">{t("assistant.code.readFailed")}</p>}
    {document&&<>
      <p className="assistant-action-project">{t("assistant.code.scope",{count:document.steps.length})}</p>
      <ol className="assistant-code-steps">{document.steps.map(step=>{
        const record=state?.steps.find(record=>record.stepId===step.stepId);
        const action=(step.preparation as unknown as {action?:RagActionProposal}|null)?.action;
        return <li key={step.stepId}>
          <h4>{assistantStepTitle(step.toolName, step.title)}</h4>
          {record&&<p className="assistant-action-expiry">{t(`assistant.code.step.${record.status}`)}</p>}
          {action?.target?.preview&&<details><summary>{t("assistant.code.baseline")}</summary><pre>{JSON.stringify(action.target.preview,null,2)}</pre></details>}
          <dl className="assistant-action-changes">{Object.entries(step.parameters).map(([field,value])=><div key={field}><dt>{field==="projectId"?t("assistant.project"):labels[field]?t(`assistant.field.${labels[field]}`):field}</dt><dd><Value value={value} field={field} projects={projects} stepIds={document.steps.map(step=>step.stepId)} /></dd></div>)}</dl>
          {record?.error&&<p role="alert">{record.error.message} ({record.error.code})</p>}
          {record?.result&&<details><summary>{t("assistant.code.receipt")}</summary><pre>{JSON.stringify(record.result,null,2)}</pre></details>}
        </li>;
      })}</ol>
      {expired&&state?.status==="prepared"&&<p role="status">{t("assistant.code.expired")}</p>}
      {!matches&&<p role="alert">{t("assistant.code.changed")}</p>}
      {pending&&<>
        <p>{t("assistant.code.confirmHint")}</p>
        <label className="assistant-code-consent"><input type="checkbox" checked={reviewed} disabled={!canAct||busy||needsRead} onChange={event=>setReviewed(event.target.checked)} />{t("assistant.code.reviewed")}</label>
        <div className="assistant-action-controls"><Button size="sm" loading={busy} disabled={!canAct||!reviewed||needsRead} onClick={()=>void decide("confirm")}>{t("assistant.code.confirm")}</Button><Button size="sm" variant="ghost" disabled={!canAct||busy||needsRead} onClick={()=>void decide("reject")}>{t("assistant.code.reject")}</Button></div>
      </>}
    </>}
    {state&&!document&&<p>{t("assistant.code.pruned")}</p>}
    {error&&<p role="alert">{error}</p>}
    {state?.status==="committing"&&<Button size="sm" variant="ghost" disabled={!canAct||busy} onClick={()=>void cancel()}>{t("assistant.code.cancel")}</Button>}
    {(needsRead||query.isError||state&&state.status!=="prepared")&&<Button variant="ghost" size="sm" disabled={busy||query.isFetching} onClick={()=>void refresh()}>{t("assistant.run.refresh")}</Button>}
  </section>;
}
