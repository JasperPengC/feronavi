import "./_env.ts";
/** 真实隔离HTTP/CLI/MCP/助手执行器连接；固定输入和确认夹具不代表真人或模型验收。 */
/* eslint-disable @typescript-eslint/no-explicit-any -- 核对真实JSON业务响应，证据仅保留IDs/计数 */
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {mkdir,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {eq} from "drizzle-orm";
import {db,sql} from "../src/db/index.ts";
import {member,role,roleAssignment,workItem} from "../src/db/schema.ts";
import {loadActor} from "../src/server/auth/actor-loader.ts";
import {hashPassword} from "../src/server/auth/password.ts";
import {buildApp} from "../src/server/app.ts";
import {closeCache} from "../src/server/auth/cache.ts";
import {ensureInitialized} from "./_test-helpers.ts";
import {assertIsolatedTestEnvironment} from "./test-environment.mjs";
import * as roles from "../src/server/services/role.service.ts";
import * as tokens from "../src/server/services/token.service.ts";
import * as wiki from "../src/server/services/wiki.service.ts";
import {reindexPublishedPage,searchKnowledge} from "../src/server/services/knowledge.service.ts";
import {assistantRegistry,executeAssistantTool,proposeAssistantAction} from "../src/server/services/assistant-tools.ts";
import {assertAssistantReplyReadable} from "../src/server/services/assistant-access.ts";
import * as conversations from "../src/server/repos/rag-conversation.repo.ts";
import {confirmedTestArgs} from "./lib/mcp-test-confirmation.ts";
import type {RagChatResult} from "../src/shared/rag.ts";

assertIsolatedTestEnvironment();
const runId=randomUUID();
const evidence={scope:'real isolated DB/socket HTTP/local CLI; fixed assistant proposals and MCP confirmation fixture; no real model or user trial',success:false,checks:[] as string[],objects:{} as Record<string,string>,failureCode:null as string|null};
function check(name:string,value:unknown){assert.ok(value,name);evidence.checks.push(name);console.log(`PASS ${name}`);}
const app=await buildApp({logger:false});let base='',bearer='',cookie='',csrf='',rpcId=0;
async function http(path:string,method='GET',body?:unknown,token=bearer,session=!path.startsWith('/api/v1/mcp')&&!path.startsWith('/api/v1/rag')){
  const response=await fetch(base+path,{method,headers:{...(session?{cookie,'x-csrf-token':csrf}:{authorization:`Bearer ${token}`}),accept:'application/json, text/event-stream',...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const result=await response.json() as any;assert.ok(response.ok,`${method} ${path}: ${response.status}/${result.code??''}`);return result;
}
async function mcp(name:string,args:Record<string,unknown>,expectedError?:string){
  const result=await http('/api/v1/mcp','POST',{jsonrpc:'2.0',id:++rpcId,method:'tools/call',params:{name,arguments:confirmedTestArgs(name,args)}});
  assert.equal(result.error,undefined);const value=result.result.structuredContent??JSON.parse(result.result.content[0].text);
  if(expectedError){assert.equal(result.result.isError,true);assert.equal(value.code,expectedError);return value;}
  assert.notEqual(result.result.isError,true,`${name}/${value.code??''}`);return value.replayed!==undefined?value.result:value;
}
async function cli(args:string[]){
  const child=spawn(process.execPath,[resolve('packages/feronavi-cli/bin/feronavi.mjs'),...args,'--json'],{env:{...process.env,FERONAVI_URL:base,FERONAVI_TOKEN:bearer,FERONAVI_CONFIG:join(process.env.FERONAVI_TEST_DIRECTORY!, 'journey-cli.json')},stdio:['ignore','pipe','pipe']});
  let output='';child.stdout.on('data',part=>output+=part);child.stderr.resume();const timer=setTimeout(()=>child.kill('SIGTERM'),60000);
  const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});clearTimeout(timer);assert.equal(code,0,'CLI必须实际成功');return JSON.parse(output);
}
try {
  await ensureInitialized();base=await app.listen({port:0,host:'127.0.0.1'});
  const allRoles=await db.select().from(role);const adminRole=allRoles.find(row=>row.key==='ADMIN')!,pmRole=allRoles.find(row=>row.key==='PM')!,readerRole=allRoles.find(row=>row.key==='MEMBER')!;
  const password='isolated-first-use-password-12345',passwordHash=await hashPassword(password);
  const [bootstrap,personal,reader]=await db.insert(member).values(['bootstrap','personal','reader'].map(username=>({username:`first-use-${username}`,name:`隔离路线 ${username}`,status:'ACTIVE',passwordHash,locale:'zh-CN'}))).returning();
  await db.insert(roleAssignment).values({memberId:bootstrap!.id,roleId:adminRole.id,scopeType:'ORG'});
  const [initial]=await db.insert(roleAssignment).values({memberId:personal!.id,roleId:pmRole.id,scopeType:'ORG'}).returning();
  const admin=(await loadActor(bootstrap!.id))!,owner=(await loadActor(personal!.id))!;
  bearer=(await tokens.createToken(owner,{name:'首次使用隔离路线',tier:'READ_WRITE'})).token;
  const login=await fetch(base+'/api/v1/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:personal!.username,password})});assert.equal(login.status,200);
  cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');csrf=decodeURIComponent((await login.json() as any).csrfToken);
  const created=await http('/api/v1/projects/from-template','POST',{key:'FIRSTUSE',name:'示例首次任务',templateId:'05000000-0000-4000-8000-000000000001'},bearer,true);
  const pid=created.project.id;evidence.objects.projectId=pid;evidence.objects.ownerId=personal!.id;evidence.objects.readerId=reader!.id;
  check('个人PM身份经HTTP创建有限示例并实际回读3工作项',created.applied.workItems===3&&created.failures.length===0&&(await db.select().from(workItem).where(eq(workItem.projectId,pid))).length===3);
  await roles.deleteRoleAssignment(admin,initial!.id);
  await roles.createRoleAssignment(admin,{memberId:personal!.id,roleId:pmRole.id,scopeType:'PROJECT',scopeId:pid});
  await roles.createRoleAssignment(admin,{memberId:reader!.id,roleId:readerRole.id,scopeType:'PROJECT',scopeId:pid});
  const actor=(await loadActor(personal!.id))!,readerActor=(await loadActor(reader!.id))!;
  check('路线身份仅有项目PM/成员角色，业务阶段无管理员权限',actor.grants.length===1&&actor.grants[0]!.roleKey==='PM'&&readerActor.grants[0]!.roleKey==='MEMBER');
  const csv='External,Title,Description,Type,Priority,Severity,Assignee,Due,Points\nSOURCE-1,示例文件任务,原始任务依据,任务,高,,本人,2027-01-15,3.5\nSOURCE-2,示例文件缺陷,复测问题,缺陷,中,严重,本人,2027-01-16,0\n';
  const form=new FormData();form.append('source','CSV');form.append('file',new Blob([csv],{type:'text/csv'}),'first-use.csv');
  const upload=await fetch(`${base}/api/v1/projects/${pid}/imports`,{method:'POST',headers:{cookie,'x-csrf-token':csrf},body:form});assert.equal(upload.status,201);const batch=await upload.json() as any;evidence.objects.batchId=batch.batchId;
  const mapping=await http(`/api/v1/imports/${batch.batchId}/mapping`,'PUT',{fieldMap:{Title:'title',Description:'description',Type:'type',Priority:'priority',Severity:'severity',Assignee:'assignee',Due:'due_date',Points:'estimate_points'},valueMaps:{type:{任务:'TASK',缺陷:'DEFECT'},priority:{高:'HIGH',中:'MEDIUM'},severity:{严重:'S2'}},userMap:{本人:personal!.id},defaultType:'TASK',externalIdColumn:'External'});
  const preview=await http(`/api/v1/imports/${batch.batchId}/dry-run`,'POST',{expectedFingerprint:mapping.inputFingerprint});
  check('完整文件映射预演不写入业务对象',preview.willCreate===2&&preview.failed===0&&(await db.select().from(workItem).where(eq(workItem.projectId,pid))).length===3);
  await mcp('import.dryRun',{projectId:pid,batchId:batch.batchId,expectedFingerprint:'b'.repeat(64)},'CONFLICT');
  const toolPreview=await mcp('import.dryRun',{projectId:pid,batchId:batch.batchId,expectedFingerprint:mapping.inputFingerprint});
  await mcp('import.confirm',{projectId:pid,batchId:batch.batchId,expectedFingerprint:'b'.repeat(64)},'CONFLICT');
  check('MCP预演输出真实指纹，预演/确认拒绝旧输入且无工作项写入',toolPreview.fingerprint===mapping.inputFingerprint&&(await db.select().from(workItem).where(eq(workItem.projectId,pid))).length===3);
  const receipt=await http(`/api/v1/imports/${batch.batchId}/confirm`,'POST',{expectedFingerprint:mapping.inputFingerprint});check('同指纹确认实际创建两条基础文件对象',receipt.created===2&&receipt.status==='SUCCEEDED');
  const rows=await db.select().from(workItem).where(eq(workItem.projectId,pid));const imported=rows.find(row=>row.title==='示例文件任务')!,defect=rows.find(row=>row.title==='示例文件缺陷')!;
  evidence.objects.taskId=imported.id;evidence.objects.defectId=defect.id;
  check('导入人员/类型/优先级/严重程度/日期/故事点实际落库',imported.assigneeId===personal!.id&&imported.type==='TASK'&&imported.priority==='HIGH'&&imported.dueDate==='2027-01-15'&&Number(imported.estimatePoints)===3.5&&defect.severity==='S2');
  const manual=await http(`/api/v1/work-items/${imported.id}`,'PATCH',{version:imported.version,description:'人工更新后的任务依据'});
  const registry=await assistantRegistry(),access={actor,projectIds:[pid],check:async()=>{}};
  const read=await executeAssistantTool(access,registry.find(tool=>tool.name==='workitem.get')!,{workItemId:imported.id});
  check('人工更新后助手读同一任务与真实版本',((read.value as any).workItem).id===manual.id&&((read.value as any).workItem).version===manual.version);
  const action=await proposeAssistantAction(access,registry.find(tool=>tool.name==='workitem.update')!,{workItemId:imported.id,expectedVersion:manual.version,description:'助手确认后继续同一任务'});
  check('助手准备计划不提前写入',(await http(`/api/v1/work-items/${imported.id}`)).description==='人工更新后的任务依据');
  const conversation=await conversations.insertConversation({ownerId:personal!.id,projectId:pid,title:'示例路线确认',titleIsDefault:false}),requestId=randomUUID();
  await conversations.insertMessage({conversationId:conversation.id,requestId,question:'固定输入确认夹具',status:'completed',reply:{ok:true,answer:'固定输入待确认',citations:[],mode:'none',scope:{projectIds:[pid],projectCount:1},actions:[action]}});
  const confirmed=await http(`/api/v1/rag/conversations/${conversation.id}/requests/${requestId}/actions/${action.id}`,'POST',{decision:'confirm'});
  check('真实HTTP确认后保存助手完成回执',confirmed.message.reply.actions[0].status==='confirmed');
  await mcp('workitem.comment',{workItemId:imported.id,body:'MCP固定输入回写',idempotencyKey:'first-use-comment'});
  const terminal=await cli(['work-item','get',imported.id]);check('CLI回读同一人工/助手/MCP任务的结果',terminal.data.workItem.id===imported.id&&terminal.data.workItem.description==='助手确认后继续同一任务');
  const comments=await mcp('workitem.comments',{workItemId:imported.id});check('MCP复读评论回写',JSON.stringify(comments).includes('MCP固定输入回写'));
  const page=await wiki.createPage(actor,pid,{title:'示例交付约束',content:'# 交付约束\n\n首次任务必须回读确认。',visibility:'RESTRICTED'});evidence.objects.pageId=page.id;
  await wiki.setPermissions(actor,page.id,[{principalType:'MEMBER',principalId:personal!.id,canRead:true,canWrite:true},{principalType:'MEMBER',principalId:reader!.id,canRead:true,canWrite:false}]);
  const beforeIndex=await searchKnowledge(readerActor,pid,'交付约束');check('未配置模型时明确关键词模式与原因',beforeIndex.mode==='keyword'&&Boolean(beforeIndex.note));
  await reindexPublishedPage(actor,page.id,page.currentRevisionId!);
  const found=await executeAssistantTool({actor:readerActor,projectIds:[pid],check:async()=>{}},registry.find(tool=>tool.name==='knowledge.search')!,{projectId:pid,q:'交付约束'});const hits=(found.value as any).hits;
  check('发布与索引后助手关键词检索引用实际文档',hits.some((hit:any)=>hit.pageId===page.id)&&(found.value as any).mode==='keyword');
  const opened=await wiki.getPage(readerActor,page.id);check('引用按独立成员权限打开当前原文',opened.currentRevisionId===page.currentRevisionId&&opened.content.includes('首次任务必须回读确认'));
  const reply:RagChatResult={ok:true,answer:'固定引用验收',citations:[],mode:'keyword',scope:{projectIds:[pid],projectCount:1},evidence:[{id:randomUUID(),toolName:'knowledge.search',projectId:pid,observedAt:new Date().toISOString(),summary:'隔离关键词检索引用',resources:[{kind:'page',id:page.id}],verificationReads:[{toolName:'knowledge.search',parameters:{projectId:pid,q:'交付约束'}}]}]};
  await assertAssistantReplyReadable(readerActor,reply,[pid]);
  await wiki.setPermissions(actor,page.id,[{principalType:'MEMBER',principalId:personal!.id,canRead:true,canWrite:true}]);
  await assert.rejects(wiki.getPage(readerActor,page.id));await assert.rejects(assertAssistantReplyReadable(readerActor,reply,[pid]));
  check('撤权立即使历史引用/原文与搜索失效',!(await searchKnowledge(readerActor,pid,'交付约束')).hits.some(hit=>hit.pageId===page.id));
  await mcp('page.get',{pageId:page.id});
  evidence.success=true;console.log(`first-use journeys passed: ${evidence.checks.length} checks`);
} catch(error){evidence.failureCode=(error as {code?:string}).code??(error as Error).name;throw error;}
finally {
  await mkdir('.cache/v0.5.0/journeys',{recursive:true});await writeFile(`.cache/v0.5.0/journeys/first-use-${runId}.json`,JSON.stringify(evidence,null,2),{mode:0o600});
  await app.close();await closeCache();await sql.end({timeout:5});
}
