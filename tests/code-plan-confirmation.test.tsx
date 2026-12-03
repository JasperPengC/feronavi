import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CodePlanConfirmation } from "../src/client/components/assistant/CodePlanConfirmation.tsx";
import type { CodePlanState, CodePlanReference } from "../src/shared/code-mode.ts";
import { setLocale } from "../src/client/i18n/index.ts";
let plan: CodePlanState, writes: unknown[], client: QueryClient;
const reference: CodePlanReference = {planId:"plan",version:1,hash:"a".repeat(64),expiresAt:"2099-01-01T00:00:00Z",uri:"feronavi://code/plans/plan",preview:[]};
beforeEach(()=>{
  setLocale("zh-CN");writes=[];
  plan={version:1,hash:reference.hash,status:"prepared",steps:[],document:{formatVersion:1,id:"plan",version:1,generation:"generation",memberId:"owner",origin:"assistant",credentialScope:"cookie",projectIds:["project"],expiresAt:reference.expiresAt,sourceHash:"hash",steps:[{stepId:"parent",toolName:"workitem.create",title:"创建父任务",parameters:{title:"<img src=x onerror=alert(1)>",description:"完整说明".repeat(100)},preparation:null,policyVersion:"v"},{stepId:"child",toolName:"workitem.create",title:"创建子任务",parameters:{parentId:{$codeRef:{stepId:"parent",path:["id"]}},title:"子任务"},preparation:null,policyVersion:"v"}]}};
  client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  vi.stubGlobal("fetch",async (_url,init?:RequestInit)=>{if(init?.method==="POST"){writes.push(JSON.parse(String(init.body)));plan={...plan,status:"succeeded"};}return new Response(JSON.stringify(plan),{headers:{"content-type":"application/json"}});});
});
afterEach(()=>{cleanup();client.clear();vi.unstubAllGlobals();});
function mount(){render(<QueryClientProvider client={client}><CodePlanConfirmation reference={reference} conversationId="conversation" messageRequestId="message" accountId="owner" canAct projects={[]} /></QueryClientProvider>);}
it("完整计划展示全部步骤、参数和依赖，业务文本不能执行HTML",async()=>{mount();await screen.findByText("创建父任务");expect(screen.getByText("创建子任务")).toBeTruthy();expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeTruthy();expect(screen.getByText("完整说明".repeat(100))).toBeTruthy();expect(screen.getByText(/第 1 步.*id/)).toBeTruthy();expect(document.querySelector("img")).toBeNull();expect(writes).toEqual([]);});
it("基础操作使用本地化业务标题，不暴露工具实现说明",async()=>{plan.document!.steps[0]!.title="workitem.create";mount();await screen.findByText("创建工作项");expect(screen.queryByText("workitem.create")).toBeNull();expect(writes).toEqual([]);});
it("核对完整计划后才允许一次确认，提交服务端版本和哈希",async()=>{mount();const button=await screen.findByRole("button",{name:"确认整个计划"});expect((button as HTMLButtonElement).disabled).toBe(true);fireEvent.click(screen.getByRole("checkbox"));fireEvent.click(button);await waitFor(()=>expect(writes).toHaveLength(1));expect(writes[0]).toMatchObject({decision:"confirm",hash:reference.hash,version:1,requestId:expect.any(String)});await screen.findByText("全部步骤已核验");expect(screen.queryByRole("button",{name:"确认整个计划"})).toBeNull();});
it.each(["unknown","partially_succeeded","blocked"] as const)("%s不显示完成或允许再次确认",async status=>{plan.status=status;mount();await screen.findByText("创建父任务");expect(screen.queryByRole("button",{name:"确认整个计划"})).toBeNull();expect(screen.queryByText("全部步骤已核验")).toBeNull();});
it("过期计划不能确认",async()=>{plan.document!.expiresAt="2000-01-01T00:00:00Z";mount();await screen.findByText("计划已过期，请重新生成");expect(screen.queryByRole("button",{name:"确认整个计划"})).toBeNull();});
