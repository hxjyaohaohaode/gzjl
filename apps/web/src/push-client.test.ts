/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./api.js";
import type * as ApiModule from "./api.js";
import { currentBrowserPushSubscription, detachCurrentBrowserPushBeforeLogout, deviceGuidance, enableCurrentBrowserPush, pushFailure } from "./push-client.js";

vi.mock("./api.js", async (importOriginal) => ({ ...await importOriginal<typeof ApiModule>(), api: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
function browser(serviceWorker: Record<string, unknown>) {
  vi.stubGlobal("navigator", { serviceWorker });
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", class {});
}

describe("optional browser push recovery", () => {
  it("bounds a service worker that never becomes ready", async () => {
    vi.useFakeTimers();
    browser({ register: vi.fn(async () => ({})), ready: new Promise(() => undefined) });
    const rejected = expect(currentBrowserPushSubscription()).rejects.toThrow("启动超时");
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not install a service worker just to log out", async () => {
    const register = vi.fn();
    browser({ register, getRegistration: vi.fn(async () => undefined) });
    await detachCurrentBrowserPushBeforeLogout();
    expect(register).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalled();
  });

  it("bounds cleanup and ignores a late browser lookup after logout continues", async () => {
    vi.useFakeTimers();
    let release!: (value: unknown) => void;
    const getSubscription = vi.fn();
    browser({ getRegistration: () => new Promise((resolve) => { release = resolve; }) });
    const cleanup = detachCurrentBrowserPushBeforeLogout();
    await vi.advanceTimersByTimeAsync(3_000);
    await cleanup;
    release({ pushManager: { getSubscription } });
    await vi.runAllTimersAsync();
    expect(getSubscription).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalled();
  });

  it("unsubscribes locally even when the API cleanup stalls, and aborts that cleanup", async () => {
    vi.useFakeTimers();
    const unsubscribe = vi.fn(async () => true);
    browser({ getRegistration: async () => ({ pushManager: { getSubscription: async () => ({ endpoint: "https://push.example.test/old", unsubscribe }) } }) });
    vi.mocked(api).mockImplementationOnce((_path, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
    }));
    const cleanup = detachCurrentBrowserPushBeforeLogout();
    await vi.advanceTimersByTimeAsync(3_000);
    await cleanup;
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(vi.mocked(api).mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("device activation and subscription recovery", () => {
  const key = new Uint8Array([4, ...Array(64).fill(2)]);
  const config = {available:true,publicKey:btoa(String.fromCharCode(...key)),activeSubscriptions:[]};
  function pushManager() {
    const fresh = {
      endpoint:"https://example.test/current",
      toJSON:()=>({endpoint:"https://example.test/current",keys:{auth:"example",p256dh:"public"}}),
    };
    const manager = {
      getSubscription:vi.fn<() => Promise<unknown>>(async()=>null),
      subscribe:vi.fn(async()=>fresh),
    };
    const registration = {pushManager:manager,active:new EventTarget() as EventTarget & {state?:string}};
    registration.active.state="activated";
    browser({ getRegistration:async()=>registration, ready:Promise.resolve(registration) });
    const requestPermission=vi.fn(async()=>"granted");
    vi.stubGlobal("Notification",{permission:"granted",requestPermission});
    return {manager,registration,requestPermission,fresh};
  }

  it("does not read a subscription until an activating worker is really activated",async()=>{
    const {manager,registration}=pushManager();
    registration.active.state="activating";
    const add=vi.spyOn(registration.active,"addEventListener");
    const remove=vi.spyOn(registration.active,"removeEventListener");
    const request=currentBrowserPushSubscription();
    await vi.waitFor(()=>expect(add).toHaveBeenCalledOnce());
    expect(manager.getSubscription).not.toHaveBeenCalled();
    registration.active.state="activated";
    registration.active.dispatchEvent(new Event("statechange"));
    expect(await request).toBeNull();
    expect(remove).toHaveBeenCalledOnce();
  });
  it("respects denied permission, and gives an installation route when push APIs are missing",async()=>{
    const {manager,requestPermission}=pushManager();
    vi.stubGlobal("Notification",{permission:"denied",requestPermission});
    await expect(enableCurrentBrowserPush(config)).rejects.toThrow("通知已被拒绝");
    expect(requestPermission).not.toHaveBeenCalled();
    expect(manager.subscribe).not.toHaveBeenCalled();
    vi.stubGlobal("navigator",{platform:"MacIntel",maxTouchPoints:5,userAgent:"Safari"});
    expect(deviceGuidance()).toContain("添加到主屏幕");
    vi.stubGlobal("navigator",{userAgent:"MicroMessenger"});
    expect(deviceGuidance()).toContain("内置浏览器");
    expect(api).not.toHaveBeenCalled();
  });
  it("requests permission in the tap, reuses a valid subscription and never replays a failed server write",async()=>{
    const {manager,requestPermission,fresh}=pushManager();
    vi.stubGlobal("Notification",{permission:"default",requestPermission});
    manager.getSubscription.mockResolvedValue({...fresh,options:{applicationServerKey:key.buffer}});
    vi.mocked(api).mockRejectedValueOnce(new Error("network"));
    const attempt=enableCurrentBrowserPush(config);
    expect(requestPermission).toHaveBeenCalledOnce();
    await expect(attempt).rejects.toThrow("推送状态");
    expect(api).toHaveBeenCalledOnce();
    expect(manager.subscribe).not.toHaveBeenCalled();
  });
  it("rotates only obsolete keys and retires the old server endpoint with the new registration",async()=>{
    const {manager}=pushManager();
    const unsubscribe=vi.fn(async()=>true);
    const old={endpoint:"https://example.test/old",options:{applicationServerKey:new Uint8Array(65).buffer},unsubscribe};
    manager.getSubscription.mockResolvedValue(old);
    await enableCurrentBrowserPush(config);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(manager.subscribe).toHaveBeenCalledOnce();
    expect(api).toHaveBeenCalledWith("/api/push/subscriptions",expect.objectContaining({
      body:expect.objectContaining({previousEndpoint:old.endpoint,endpoint:"https://example.test/current"}),
    }));
  });
  it("recovers once after a vendor rejection, without registering twice when another tab wins",async()=>{
    const {manager,fresh}=pushManager();
    manager.getSubscription.mockResolvedValueOnce(null).mockResolvedValueOnce(fresh);
    manager.subscribe.mockRejectedValueOnce(new DOMException("Registration failed - push service error","AbortError"));
    await enableCurrentBrowserPush(config);
    expect(manager.subscribe).toHaveBeenCalledOnce();
    expect(api).toHaveBeenCalledOnce();
    expect(pushFailure(new Error("Registration failed - push service error")).message).toContain("无法连接");
  });
  it("can initialize a new Gecko subscription after a first-run lookup failure",async()=>{
    const {manager}=pushManager();
    manager.getSubscription.mockRejectedValueOnce(new DOMException("Error retrieving push subscription.","AbortError"));
    await enableCurrentBrowserPush(config);
    expect(manager.subscribe).toHaveBeenCalledOnce();
    expect(api).toHaveBeenCalledOnce();
  });
  it("distinguishes private-window denial from transient vendor failure without retry",async()=>{
    const {manager}=pushManager();
    manager.subscribe.mockRejectedValue(new DOMException("Registration failed - permission denied","AbortError"));
    await expect(enableCurrentBrowserPush(config)).rejects.toThrow("普通窗口");
    expect(manager.subscribe).toHaveBeenCalledOnce();
    expect(api).not.toHaveBeenCalled();
  });
  it("allows slow first registration to finish with feedback and only one write",async()=>{
    vi.useFakeTimers();
    const {manager,fresh}=pushManager();
    const steps:string[]=[];
    manager.subscribe.mockImplementationOnce(()=>new Promise(resolve=>setTimeout(()=>resolve(fresh),35_000)));
    const pending=enableCurrentBrowserPush(config,(step)=>steps.push(step));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(steps.at(-1)).toContain("首次连接");
    expect(api).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    await pending;
    expect(steps.at(-1)).toContain("核对订阅");
    expect(manager.subscribe).toHaveBeenCalledOnce();
    expect(api).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("times out a stalled vendor and never binds its late result",async()=>{
    vi.useFakeTimers();
    const {manager,fresh}=pushManager();
    let finish!:(v:typeof fresh)=>void;
    manager.subscribe.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
    const failed=expect(enableCurrentBrowserPush(config)).rejects.toThrow("连接推送服务超时");
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;
    finish(fresh);
    await vi.runAllTimersAsync();
    expect(api).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
