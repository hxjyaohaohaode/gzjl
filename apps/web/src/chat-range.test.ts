import { afterEach, it, expect } from "vitest";
import { setOrganizationTimezone } from "./timezone.js";
import { chatRange } from "./chat-range.js";
afterEach(()=>setOrganizationTimezone(null));
it("distinguishes a calendar month from rolling months at year boundaries",()=>{
  setOrganizationTimezone("Asia/Shanghai");
  const now=new Date("2026-12-31T16:15:00Z");
  expect(chatRange("上个月的工时",undefined,now)).toEqual({from:"2026-11-30T16:00:00.000Z",to:"2026-12-31T16:00:00.000Z"});
  expect(chatRange("最近三个月",undefined,now).from).toBe("2026-10-01T16:00:00.000Z");
  expect(chatRange("昨天",undefined,now).from).toBe("2026-12-30T16:00:00.000Z");
  expect(chatRange("昨天对比今天",undefined,now).to).toBe("2027-01-01T16:00:00.000Z");
  expect(chatRange("上个月和本月对比",undefined,now).to).toBe("2027-01-01T16:00:00.000Z");
  expect(chatRange("过去半年",undefined,now).from).toBe("2026-07-01T16:00:00.000Z");
  expect(chatRange("今天",7,now).from).toBe("2026-12-25T16:00:00.000Z");
});
it("uses true local midnight across daylight saving changes",()=>{
  setOrganizationTimezone("America/Los_Angeles");
  const yesterday=chatRange("那昨天呢？",undefined,new Date("2026-03-09T19:30:00Z"));
  expect(Date.parse(yesterday.to)-Date.parse(yesterday.from)).toBe(23*3600000);
});
