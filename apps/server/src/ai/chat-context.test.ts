import { expect, it } from "vitest";
import { acknowledgement } from "./acknowledgement.js";
import { chatHistory, selectChatFacts } from "./chat-context.js";

it("never converts an instruction, question or qualified OK into an acknowledgement",()=>{
  for (const q of ["好","ok","ＯＫ！","收到。","谢谢啦","明白了","👌","OKay","Thanks!"]) expect(acknowledgement(q),q).toBeTruthy();
  for (const q of ["OK？","OK，继续","好，重新算一下","同意通过","OKR","请确认","没有问题吗","?","OK 重审","不，谢谢","批了"]) expect(acknowledgement(q),q).toBeNull();
});
it("retrieves older relevant questions, preserves order, and avoids resending a whole transcript",()=>{
  const turns = Array.from({length:128},(_,i)=>({question:i===119?"订单导出接口返修":"杂项工时"+i,answer:"说明".repeat(1600)}));
  const selected=chatHistory(turns,"那订单导出接口还要继续返修吗","regular");
  expect(selected[0]?.question).toBe("订单导出接口返修");
  expect(selected.at(-1)?.question).toBe("杂项工时0");
  expect(selected.length).toBeLessThanOrEqual(3);
  expect(JSON.stringify(selected).length).toBeLessThan(3300);
  expect(chatHistory(turns,"回顾整段对话","extended")).toHaveLength(128);
});
it("keeps all calculated hours and dated references without attaching all 47 records and 93 project entries",()=>{
  const rows=Array.from({length:47},(_,i)=>({
    id:"work"+i, version:1,memberId:"member",displayName:"测试成员",startAt:new Date(Date.UTC(2026,11,27)-i*36e6),
    endAt:new Date(Date.UTC(2026,11,27)-i*36e6+36e5),netSeconds:3600,content:"校对验收材料".repeat(40),result:"已完成",
    nodeTitle:null,projectName:null,approvalStatus:"approved",nodeId:null,projectId:null,blockers:"",nextStep:"",
  }));
  const projects=Array.from({length:3},(_,i)=>({id:"project"+i,name:"项目"+i,nodes:Array.from({length:30},(_,j)=>({
    id:"node"+i+"_"+j,title:"节点"+j,assignedNow:[{name:"测试成员"}]}))}));
  const sources=[...rows.map(r=>({entityId:r.id,entityType:"work_session"})),...projects.flatMap(p=>[{entityId:p.id,entityType:"project"},...p.nodes.map(n=>({entityId:n.id,entityType:"project_node"}))])];
  const bundle = {recentRecords:rows,projects,sources,totals:{sessionCount:47,totalSeconds:169200},workload:{checked:47}};
  const options={question:"我这个时间合理吗？",mode:"analysis",focus:"work29",hours:true,payroll:false,team:false,zone:"Asia/Shanghai"} as const;
  const packet=selectChatFacts(bundle,options);
  expect(packet.totals).toEqual(bundle.totals);
  expect(packet.workload.checked).toEqual(47);
  expect(packet.recentRecords.map(r=>r.id)).toContain("work29");
  expect(packet.recentRecords.length).toBeLessThanOrEqual(8);
  expect(packet.sources.map(x=>x.entityId)).toEqual(packet.recentRecords.map(r=>r.id));
  expect(Buffer.byteLength(JSON.stringify(packet))).toBeLessThan(Buffer.byteLength(JSON.stringify(bundle))*.3);
  expect(selectChatFacts(bundle,{...options,mode:"extended"})).toBe(bundle);
});
