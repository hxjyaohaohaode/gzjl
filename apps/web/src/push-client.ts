import { api, ApiError } from "./api.js";

export interface PushConfiguration {
  available: boolean;
  publicKey: string | null;
  activeSubscriptions: Array<{
    id: string;
    endpointHash?: string;
    createdAt: string;
    lastSuccessAt: string | null;
    userAgent: string | null;
  }>;
}

/** Capabilities decide support. Browser identity is only used for recovery advice. */
export function pushBrowserSupported(): boolean {
  return window.isSecureContext !== false && Boolean(navigator.serviceWorker && window.PushManager && window.Notification);
}

function appleMobile() {
  return /iPhone|iPod|iPad/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export function deviceGuidance(): string | null {
  if (window.isSecureContext === false) return "请使用 HTTPS 打开平台后再启用通知。";
  if (window.top !== window.self) return "请在独立的浏览器标签页打开平台，嵌入页面无法申请通知权限。";
  const installed = (navigator as Navigator & { standalone?: boolean }).standalone ||
    window.matchMedia?.("(display-mode: standalone), (display-mode: fullscreen)")?.matches;
  if (appleMobile() && !installed && !pushBrowserSupported())
    return "在 iOS 或 iPadOS 16.4 及以上，用 Safari 打开平台，点「分享」→「添加到主屏幕」，再从桌面图标进入通知设置。";
  if (!pushBrowserSupported()) {
    if (appleMobile()) return "请检查系统版本和主屏幕应用的通知权限，当前环境未提供网页推送。";
    if (/MicroMessenger|DingTalk|Weibo|\bwv\b|QQ\//i.test(navigator.userAgent))
      return "当前应用的内置浏览器不提供推送，请从右上角菜单选择「在浏览器打开」。";
    return "此浏览器未提供网页推送。请用系统浏览器的普通窗口打开，或更新浏览器后重试。";
  }
  if (Notification.permission === "denied")
    return appleMobile()
      ? "通知已被拒绝。请在系统「设置」→「通知」中允许工作台发送通知，再返回此页。"
      : "通知已被拒绝。请在地址栏的站点权限中允许通知，并检查系统是否允许此浏览器发送通知。";
  return null;
}

class DeviceError extends Error {}
class SubscriptionLookupError extends DeviceError {}

// Chromium can report denial as AbortError even when the site permission
// says granted (e.g. a private window). Do not retry a permission failure.
function permissionFailure(error: unknown) {
  const { name, message } = (error || {}) as Error;
  return name === "NotAllowedError" || name === "SecurityError" ||
    /permission (?:was |has been )?(?:denied|blocked)|not allowed by (?:the )?user/i.test(message ?? "");
}

export function pushFailure(error: unknown): Error {
  if (error instanceof DeviceError || error instanceof ApiError) return error;
  const name = error instanceof Error || error instanceof DOMException ? error.name : "";
  const detail = error instanceof Error || error instanceof DOMException ? error.message : "";
  if (navigator.onLine === false) return new DeviceError("当前设备离线，请联网后重试。");
  if (permissionFailure(error)) {
    return new DeviceError(deviceGuidance() || "浏览器拒绝注册推送。请退出无痕或隐私模式，在普通窗口允许本站发送通知后重试。");
  }
  if (name === "InvalidAccessError" || name === "DataError")
    return new DeviceError("推送配置校验失败，请联系管理员核对推送公钥。");
  if (name === "NotSupportedError") return new DeviceError("当前环境不提供网页推送，请改用支持推送的系统浏览器。");
  if (name === "InvalidStateError") return new DeviceError("设备订阅状态已变化，请刷新页面后重新连接。");
  if (name === "AbortError" || name === "NetworkError" || /push service|registration failed/i.test(detail))
    return new DeviceError("无法连接浏览器的推送服务。请检查网络和系统通知权限后重试，仍失败可换用其他网络或浏览器。");
  return new DeviceError("未能确认本设备的推送状态。请刷新页面或在浏览器普通窗口中重试。");
}

function applicationServerKey(value: string): Uint8Array<ArrayBuffer> {
  const key = value.trim().replace(/-/g, "+").replace(/_/g, "/");
  try {
    const bytes = Uint8Array.from(atob(key.padEnd(Math.ceil(key.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
    if (bytes.length === 65 && bytes[0] === 4) return bytes;
  } catch { /* show a single actionable error */ }
  throw new DeviceError("推送配置校验失败，请联系管理员核对推送公钥。");
}

async function bounded<T>(promise: Promise<T>, message: string, ms = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DeviceError(message)), ms);
    })]);
  } catch (error) { throw pushFailure(error); }
  finally { clearTimeout(timer); }
}

async function serviceWorkerRegistration(): Promise<ServiceWorkerRegistration> {
  let detach: (() => void) | undefined;
  const boot = async () => {
    const existing = await navigator.serviceWorker.getRegistration?.("/");
    if (!existing?.active) await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    const registered = await navigator.serviceWorker.ready;
    // ready resolves when an active worker is assigned, including "activating".
    // Some Push services require activation to finish before the first read.
    const worker = registered.active;
    if (worker?.state === "activating") {
      await new Promise<void>((resolve, reject) => {
        const changed = () => {
          if (worker.state === "activated") resolve();
          if (worker.state === "redundant") reject(new DeviceError("推送服务正在升级，请重新连接。"));
        };
        detach = () => worker.removeEventListener("statechange", changed);
        worker.addEventListener("statechange", changed);
        changed();
      });
    }
    if (!registered.pushManager) throw new DeviceError("当前浏览器没有可用的推送服务，请使用系统浏览器的普通窗口。");
    return registered;
  };
  try { return await bounded(boot(), "浏览器推送服务启动超时，请检查网络或刷新后重试。"); }
  finally { detach?.(); }
}

const readLocal = async (manager: PushManager, beforeRegistration = false) => {
  try {
    const lookup = manager.getSubscription().catch((error:unknown) => {
      if (error instanceof DOMException && error.name === "AbortError" && /retrieving push subscription/i.test(error.message))
        throw new SubscriptionLookupError("未能读取浏览器的推送订阅，请重新连接。");
      throw error;
    });
    return await bounded(lookup, "读取设备订阅超时，请检查网络后重试。");
  } catch (error) {
    // Firefox can fail a lookup before the push database has been initialized.
    // A same-key subscribe is idempotent. Never treat an error as successful
    // unsubscription, and never write to our server without the endpoint.
    if (beforeRegistration && navigator.onLine !== false && error instanceof SubscriptionLookupError) return null;
    throw error;
  }
};

export async function currentBrowserPushSubscription(): Promise<PushSubscription | null> {
  if (!pushBrowserSupported()) return null;
  return readLocal((await serviceWorkerRegistration()).pushManager);
}

function reusable(sub: PushSubscription, key: Uint8Array) {
  if (sub.expirationTime != null && sub.expirationTime <= Date.now()) return false;
  const current = sub.options?.applicationServerKey;
  return !current || (current.byteLength === key.length && new Uint8Array(current).every((v,i) => v === key[i]));
}

export async function currentBrowserSubscriptionHash(publicKey: string): Promise<string | null> {
  const key = applicationServerKey(publicKey);
  const subscription = await readLocal((await serviceWorkerRegistration()).pushManager, true);
  if (!subscription || !reusable(subscription, key) || Notification.permission !== "granted") return null;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(subscription.endpoint));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,"0")).join("");
}

async function subscribe(registration: ServiceWorkerRegistration, key: Uint8Array<ArrayBuffer>) {
  const manager = registration.pushManager;
  const options = { userVisibleOnly: true, applicationServerKey: key };
  try {
    return await manager.subscribe(options);
  } catch (error) {
    // A second tab or browser refresh can finish while this attempt is outstanding.
    if (permissionFailure(error) || navigator.onLine === false || Notification.permission !== "granted") throw error;
    const kind = (error as Error)?.name;
    if (!["InvalidStateError", "AbortError", "NetworkError"].includes(kind) && !/push service/i.test((error as Error)?.message)) throw error;
    const active = await readLocal(manager);
    if (active && reusable(active, key)) return active;
    if (active || kind === "InvalidStateError") throw error;
    // Retry once only on a transient vendor failure. Never re-prompt or replay an API write.
    return manager.subscribe(options);
  }
}

/** Called directly inside the button gesture so WebKit can display its own permission prompt. */
export async function enableCurrentBrowserPush(configuration: PushConfiguration, onStep?: (message: string) => void): Promise<void> {
  const guidance = deviceGuidance();
  if (guidance) throw new DeviceError(guidance);
  if (!configuration.available || !configuration.publicKey) throw new DeviceError("服务器暂未启用推送。");
  if (navigator.onLine === false) throw new DeviceError("当前设备离线，请联网后重试。");
  const key = applicationServerKey(configuration.publicKey);
  try {
    if (Notification.permission !== "granted") onStep?.("请在浏览器提示中选择「允许」。");
    const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (permission !== "granted") throw new DeviceError(deviceGuidance() || "尚未授权。请再次点击启用并选择「允许」。");
    onStep?.("已获通知权限，正在检查本设备的订阅…");
    const registration = await serviceWorkerRegistration();
    const current = await readLocal(registration.pushManager, true);
    let subscription = current;
    if (current && !reusable(current, key)) {
      // A rotated key needs a fresh endpoint. A valid subscription is never torn down on a network error.
      await bounded(current.unsubscribe(), "旧订阅更新超时，请重试。");
      subscription = null;
    }
    if (!subscription) {
      // The first connection of a fresh profile can take tens of seconds.
      onStep?.("正在连接浏览器的推送服务，首次连接最多等待 1 分钟…");
      subscription = await bounded(subscribe(registration, key), "连接推送服务超时，请检查系统通知权限和网络后重试。", 60_000);
    }
    const serialized = subscription.toJSON();
    if (!serialized.endpoint || !serialized.keys?.p256dh || !serialized.keys.auth) {
      await bounded(subscription.unsubscribe(), "设备订阅不完整，请刷新后重试。");
      throw new DeviceError("设备订阅不完整，请重新连接。");
    }
    onStep?.("设备已连接，正在保存并核对订阅…");
    await api("/api/push/subscriptions", {
      method: "POST",
      timeoutMs: 12_000,
      body: {
        endpoint: serialized.endpoint,
        expirationTime: serialized.expirationTime ?? null,
        keys: serialized.keys,
        ...(current && current.endpoint !== serialized.endpoint ? { previousEndpoint: current.endpoint } : {}),
      },
    });
  } catch (error) { throw pushFailure(error); }
}

export async function disableCurrentBrowserPush(): Promise<void> {
  const subscription = await currentBrowserPushSubscription();
  if (!subscription) return;
  try {
    await api("/api/push/subscriptions", {
      method: "DELETE",
      body: { endpoint: subscription.endpoint },
    });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
  }
  await bounded(subscription.unsubscribe(), "已停用服务器推送，浏览器解绑超时，请刷新确认。");
}

/** Best effort: a failed API call must never trap a user in the current account. */
export async function detachCurrentBrowserPushBeforeLogout(): Promise<void> {
  if (!pushBrowserSupported()) return;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Logout must not install a worker or wait indefinitely for optional Push.
  // Abort prevents a delayed lookup from deleting a later account's subscription.
  const cleanup = (async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration || controller.signal.aborted) return;
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription || controller.signal.aborted) return;
    // Stop delivery locally even if the server-side cleanup stalls.
    await Promise.all([
      subscription.unsubscribe().catch(() => false),
      api("/api/push/subscriptions", {
        method: "DELETE",
        body: { endpoint: subscription.endpoint },
        signal: controller.signal,
        timeoutMs: 3_000,
      }).catch(() => undefined),
    ]);
  })().catch(() => undefined);
  try {
    await Promise.race([
      cleanup,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => { controller.abort(); resolve(); }, 3_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
