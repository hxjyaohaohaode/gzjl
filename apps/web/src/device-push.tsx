import { useQuery } from "@tanstack/react-query";
import { Button, CardHeader } from "@workbench/ui";
import { useEffect, useState } from "react";
import { api } from "./api.js";
import {
  currentBrowserSubscriptionHash, deviceGuidance, disableCurrentBrowserPush,
  enableCurrentBrowserPush, pushFailure, type PushConfiguration,
} from "./push-client.js";

export function DevicePush() {
  const [pending, setPending] = useState(false);
  const [step, setStep] = useState("");
  const [problem, setProblem] = useState("");
  const [hint, setHint] = useState(deviceGuidance);
  const config = useQuery({
    queryKey: ["push-configuration"],
    queryFn: () => api<PushConfiguration>("/api/push/configuration"),
    refetchOnMount: "always",
  });
  const key = config.data?.available ? config.data.publicKey : null;
  const local = useQuery({
    queryKey: ["current-browser-push", key],
    enabled: !!key && !hint,
    queryFn: () => currentBrowserSubscriptionHash(key!),
    refetchOnMount: "always",
  });
  const readDevice = local.refetch;
  const readConfig = config.refetch;
  useEffect(() => {
    const refresh = () => {
      if (document.hidden || pending) return;
      const guidance = deviceGuidance();
      setHint(guidance);
      if (!guidance && key) void readDevice();
      void readConfig();
    };
    const onPermissionChange = () => { setProblem(""); refresh(); };
    let permission: PermissionStatus | undefined;
    let disposed = false;
    void navigator.permissions?.query({ name: "notifications" }).then((result) => {
      if (!disposed) {
        permission = result;
        result.addEventListener("change", onPermissionChange);
      }
    }).catch(() => undefined);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      disposed = true;
      permission?.removeEventListener("change", onPermissionChange);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [key, pending, readConfig, readDevice]);
  const subscribed = Boolean(!hint && key && local.data &&
    config.data?.activeSubscriptions.some((s) => s.endpointHash === local.data));
  const checking = config.isPending || (!!key && !hint && local.isPending);
  const readError = config.error || (key && !hint && local.error);
  const update = async () => {
    if (pending || checking) return;
    setPending(true);
    setStep(subscribed ? "正在关闭本设备推送…" : "正在检查通知权限…");
    setProblem("");
    try {
      const guidance = deviceGuidance();
      setHint(guidance);
      if (!guidance && !readError && config.data) {
        if (subscribed) await disableCurrentBrowserPush();
        else await enableCurrentBrowserPush(config.data, setStep);
      }
      await Promise.all([readConfig(), ...(!guidance && key ? [readDevice()] : [])]);
    } catch (error) {
      setHint(deviceGuidance());
      setProblem(pushFailure(error).message);
    } finally { setPending(false); }
  };
  const issue = problem || (readError ? pushFailure(readError).message : "");
  const detail = pending ? step : checking ? "正在核对本设备的订阅…" : issue ||
    (!key ? "服务器还未启用推送。" : hint ? hint :
      subscribed ? "已连接。此设备按下方分类和免打扰时段接收推送。" :
      "推送分类和设备授权分别生效。每台设备、每个浏览器需单独授权一次。");
  const retry = Boolean(readError || hint);
  return <CardHeader>
    <div className="min-w-0 w-full">
      <h2 className="font-bold">本设备推送</h2>
      <p className="mt-1 text-sm text-[var(--text-muted)]" role="status" aria-live="polite">{detail}</p>
      {!checking && !subscribed && <p className="mt-1 text-xs text-[var(--text-muted)]">站内和邮件提醒仍按各自设置发送。</p>}
    </div>
    {(key || readError) && <Button type="button" disabled={checking || pending}
      onClick={() => void update()} size="compact" variant={subscribed || retry ? "secondary" : "primary"}>
      {pending ? "正在更新…" : retry ? "重新检测" : subscribed ? "关闭本设备推送" : problem ? "重试连接" : "启用本设备推送"}
    </Button>}
  </CardHeader>;
}
