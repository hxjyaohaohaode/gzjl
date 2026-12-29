import { expect, it, vi } from "vitest";
import { readBranchHistory, historySummary, linkBranchHistory } from "./branch-history.js";
import { resolveNamedCommits, type CommitIndex } from "./github-activity.js";
import { gitMarker, submittedGitMarkers } from "./submitted-references.js";

const repo = "team/tasks";
const actor = { login:"alice", id:14 };
const work = { startAt:new Date("2026-12-27T12:00:00Z"), endAt:new Date("2026-12-27T16:49:04Z"),
  membershipId:"person", organizationId:"tenant" };
const a = "a".repeat(40), b = "b".repeat(40);
const first = { id:11, actor:{ ...actor, type:"User" }, ref:"refs/heads/course", activity_type:"branch_creation",
  timestamp:"2026-12-27T12:00:00Z", after:a };
const second = { ...first, id:12, after:b, activity_type:"push", timestamp:"2026-12-27T23:56:58+08:00" };

it("pins the original push sequence across midnight and excludes newer incarnations, foreign actors and merges", async () => {
  const markers = submittedGitMarkers("已推送course分支");
  expect(markers.map(gitMarker)).toEqual(["/tree/course"]);
  const get = vi.fn(async () => [
    { ...first,id:80,timestamp:work.endAt.toISOString() }, { ...first,id:81,timestamp:"2026-12-29T04:00:00Z" },
    { ...first,id:82,timestamp:"2026-12-27T11:59:59Z" }, { ...second,id:83,actor:{...first.actor,id:21} },
    { ...second,id:84,actor:{...first.actor,login:"elsewhere"} }, { ...first,id:85,activity_type:"pr_merge" },
    { ...first,id:86,activity_type:"branch_deletion" }, { ...first,id:87,after:"0".repeat(40) },
    { ...first,id:88,ref:"refs/heads/course-backup" }, { ...first,id:89,actor:{...first.actor,type:"Bot"} },
    { ...first,id:90,after:"truncated" }, { ...second,message:"untrusted repo text" },first,second,
  ]);
  const history = await readBranchHistory(get,repo,"course",actor,work);
  expect(get).toHaveBeenCalledWith("activity?ref=refs%2Fheads%2Fcourse&actor=alice&per_page=100&direction=desc");
  expect(history?.events.map(e => e.sha)).toEqual([a,b]);
  expect(history?.events[1]?.at).toBe("2026-12-27T15:56:58.000Z");
  expect(JSON.stringify(historySummary(history!))).not.toMatch(/alice|untrusted|eventId/);
  expect(await readBranchHistory(get,repo,"other",actor,work)).toBeUndefined();
  await expect(readBranchHistory(get,repo,"../course",actor,work)).rejects.toThrow();
  await expect(readBranchHistory(async () => [first,{...first,after:b}],repo,"course",actor,work)).rejects.toThrow();
});

it("reconciles only newly discovered push heads using the normal commit author and clock checks", async () => {
  const h = (await readBranchHistory(async () => [first,second],repo,"course",actor,work))!;
  for (const [author,time,matched] of [[actor,first.timestamp,2],[{...actor,id:13},first.timestamp,1],
    [actor,"2026-12-27T11:00:00Z",1]] as const) {
    const index:CommitIndex = { branchCount:1,headsRead:1,complete:true,commits:[
      { sha:b,title:"notes",committed:second.timestamp,authored:second.timestamp,branches:["main"],committedInWindow:true },
    ] };
    const get = vi.fn(async () => ({ sha:a, author, commit:{message:"title",author:{date:time},committer:{date:time}},files:[] }));
    const resolve = (refs:string[]) => resolveNamedCommits(get,actor,work,index,refs,"说明");
    expect(await linkBranchHistory([h],"other/repo",index,resolve)).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    expect(await linkBranchHistory([h],repo,index,resolve)).toEqual({pushes:2,matched,partial:false});
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith("commits/"+a);
    expect(index.commits.find(c => c.sha===b)?.branches).toEqual(["main","course"]);
    expect(index.commits).toHaveLength(matched);
  }
});

it("preserves partial coverage and never equates push frequency to delivered commit count", async () => {
  const rows = Array.from({ length:100 },(_,i) => ({...first,id:i+1}));
  const h = (await readBranchHistory(async () => rows,repo,"course",actor,work))!;
  expect(historySummary(h)).toMatchObject({observed:100,partial:true});
  expect(historySummary(h).events).toHaveLength(12);
  const resolve=vi.fn(async () => ({omitted:0,rows:[{status:"unresolved"}]}));
  expect(await linkBranchHistory([h],repo,{commits:[]},resolve)).toEqual({pushes:100,matched:0,partial:true});
  expect(resolve).toHaveBeenCalledWith([a]);
});
