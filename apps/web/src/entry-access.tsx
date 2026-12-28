import { useEffect, useState, type InputHTMLAttributes, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff } from "lucide-react";
import { Button, Card, CardContent } from "@workbench/ui";
import { BrandMark } from "./brand-mark.js";
import { api, notifySessionChanged, resetCsrfToken } from "./api.js";
import { Field, ErrorMessage } from "./workspace-primitives.js";

export const fieldClass =
  "min-h-11 w-full rounded-xl border border-transparent bg-[var(--surface-subtle)] px-3 text-sm text-[var(--text)] outline-none transition focus:border-[var(--accent)] focus:bg-[var(--surface)] focus:ring-2 focus:ring-[var(--accent-soft)]";
export const textAreaClass = `${fieldClass} min-h-28 py-3`;

export function PasswordInput({
  className = fieldClass,
  inputLabel,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & {
  inputLabel: string;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <input
        {...props}
        aria-label={inputLabel}
        className={`${className} pr-12`}
        type={visible ? "text" : "password"}
      />
      <span
        aria-label={visible ? "隐藏输入内容" : "显示输入内容"}
        className="absolute inset-y-0 right-1 grid w-10 place-items-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--surface)] hover:text-[var(--text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
        onClick={(event) => {
          event.preventDefault();
          setVisible((current) => !current);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          setVisible((current) => !current);
        }}
        role="button"
        tabIndex={0}
      >
        {visible ? <EyeOff size={17} /> : <Eye size={17} />}
      </span>
    </div>
  );
}

export function AuthFrame({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <div className="auth-shell grid min-h-dvh lg:grid-cols-[minmax(0,1fr)_minmax(28rem,0.72fr)]">
      <section className="auth-story relative hidden overflow-hidden p-12 lg:flex lg:flex-col lg:justify-between">
        <div className="auth-brand flex items-center gap-3 text-sm font-bold text-[#253150]">
          <div className="auth-brand-mark grid size-10 place-items-center rounded-[14px]">
            <BrandMark size={25} />
          </div>
          <span>时序 · 工作智能</span>
        </div>
        <div className="auth-story-copy relative max-w-2xl">
          <p className="text-xs font-extrabold tracking-[0.16em] uppercase">
            Work intelligence, grounded in facts
          </p>
          <p className="mt-5 max-w-xl text-[42px] font-extrabold leading-[1.12] tracking-[-0.055em]">
            让每一段工作，
            <br />
            都有清晰的下一步。
          </p>
          <p className="mt-6 max-w-lg text-[15px] leading-7">
            记录、项目、审批、薪资与洞察共用同一条事实链。你专注推进工作，系统负责可靠地关联与解释。
          </p>
          <div className="mt-10 grid max-w-xl grid-cols-3 gap-3">
            <div className="auth-fact-card rounded-2xl border p-3">
              <p className="text-lg font-extrabold">01</p>
              <p className="mt-1 text-[11px] leading-4">记录真实工作</p>
            </div>
            <div className="auth-fact-card rounded-2xl border p-3">
              <p className="text-lg font-extrabold">02</p>
              <p className="mt-1 text-[11px] leading-4">关联项目事实</p>
            </div>
            <div className="auth-fact-card rounded-2xl border p-3">
              <p className="text-lg font-extrabold">03</p>
              <p className="mt-1 text-[11px] leading-4">生成可追溯洞察</p>
            </div>
          </div>
        </div>
        <p className="auth-story-footer text-xs text-[#7b88a3]">
          安全会话 · 最小权限 · 全程审计
        </p>
      </section>
      <section className="auth-panel relative flex items-center justify-center p-5 sm:p-10">
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_100%_0%,color-mix(in_srgb,var(--accent)_10%,transparent),transparent_25rem)]" />
        <Card className="auth-panel-card relative w-full max-w-md shadow-[var(--shadow-float)]">
          <CardContent>
            <div className="mb-8">
              <div className="mb-5 grid size-10 place-items-center rounded-[14px] bg-[var(--accent-soft)] text-[var(--accent-strong)] lg:hidden">
                <BrandMark size={25} />
              </div>
              <p className="app-page-kicker">安全访问</p>
              <h1 className="mt-2 text-2xl font-extrabold tracking-[-0.04em]">
                {title}
              </h1>
              <p className="mt-3 text-sm leading-6 text-[var(--text-muted)]">
                {description}
              </p>
            </div>
            {children}
          </CardContent>
        </Card>
      </section>
    </div>
  );
}

export function LoginPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [challengeToken, setChallengeToken] = useState("");
  const [code, setCode] = useState("");
  const enterWorkspace = async () => {
    resetCsrfToken();
    queryClient.removeQueries({
      predicate: (query) => query.queryKey[0] !== "me",
    });
    await queryClient.resetQueries({ queryKey: ["me"], exact: true });
    notifySessionChanged();
    navigate("/", { replace: true });
  };
  const login = useMutation({
    mutationFn: () =>
      api<{ mfaRequired?: boolean; challengeToken?: string }>(
        "/api/auth/login",
        { method: "POST", body: { identifier, password } },
      ),
    onSuccess: async (result) => {
      if (result.mfaRequired && result.challengeToken)
        setChallengeToken(result.challengeToken);
      else await enterWorkspace();
    },
  });
  const verifyMfa = useMutation({
    mutationFn: () =>
      api("/api/auth/login/mfa", {
        method: "POST",
        body: { challengeToken, code },
      }),
    onSuccess: enterWorkspace,
  });
  if (challengeToken)
    return (
      <AuthFrame
        title="验证身份"
        description="请输入身份验证器当前显示的 6 位动态验证码。验证完成前不会创建登录会话。"
      >
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            verifyMfa.mutate();
          }}
        >
          <Field hint="验证码每 30 秒更新一次。" label="动态验证码">
            <input
              autoComplete="one-time-code"
              className={fieldClass}
              inputMode="numeric"
              maxLength={6}
              onChange={(event) =>
                setCode(event.target.value.replace(/\D/g, ""))
              }
              pattern="[0-9]{6}"
              required
              value={code}
            />
          </Field>
          <ErrorMessage error={verifyMfa.error} />
          <Button
            className="w-full"
            disabled={verifyMfa.isPending || code.length !== 6}
            type="submit"
          >
            {verifyMfa.isPending ? "正在验证…" : "完成安全登录"}
          </Button>
          <Button
            className="w-full"
            onClick={() => {
              setChallengeToken("");
              setCode("");
            }}
            type="button"
            variant="ghost"
          >
            返回重新登录
          </Button>
        </form>
      </AuthFrame>
    );
  return (
    <AuthFrame
      title="登录工作台"
      description="使用组织中已验证的邮箱或手机号登录。"
    >
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          login.mutate();
        }}
      >
        <Field label="邮箱或手机号">
          <input
            autoComplete="username"
            className={fieldClass}
            name="username"
            onChange={(event) => setIdentifier(event.target.value)}
            required
            value={identifier}
          />
        </Field>
        <Field label="密码">
          <PasswordInput
            autoComplete="current-password"
            inputLabel="密码"
            minLength={8}
            name="password"
            onChange={(event) => setPassword(event.target.value)}
            required
            value={password}
          />
        </Field>
        <ErrorMessage error={login.error} />
        <Button className="w-full" disabled={login.isPending} type="submit">
          {login.isPending ? "正在安全登录…" : "登录"}
        </Button>
        <p className="text-center text-sm text-[var(--text-muted)]">
          <Link
            className="font-semibold text-[var(--accent-strong)]"
            to="/forgot-password"
          >
            忘记密码？
          </Link>
          <span aria-hidden="true"> · </span>首次部署？
          <Link
            className="font-semibold text-[var(--accent-strong)]"
            to="/setup"
          >
            初始化唯一 Owner
          </Link>
        </p>
      </form>
    </AuthFrame>
  );
}

export function PasswordResetRequestPage() {
  const [linkMode, setLinkMode] = useState(false);
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (seconds <= 0) return;
    const timer = window.setTimeout(() => setSeconds((value) => Math.max(0, value - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [seconds]);

  const phone = /^(?:\+?86)?1[3-9]\d{9}$/.test(email.replace(/[\s-]/g, ""));
  const target = phone ? { phone: email.trim() } : { email: email.trim() };
  const send = useMutation({
    mutationFn: () => api(phone ? "/api/auth/password-reset/phone-code" : "/api/auth/password-reset/email-code", {
      method: "POST", body: target,
    }),
    onSuccess: () => { setSent(true); setSeconds(60); setCode(""); },
  });
  const finish = useMutation({
    mutationFn: () => {
      if (password !== confirmation) throw new Error("两次输入的密码不一致。");
      return api("/api/auth/password-reset/confirm-code", {
        method: "POST", body: { ...target, code, password },
      });
    },
    onSuccess: () => { setPassword(""); setConfirmation(""); setCode(""); },
  });
  const busy = send.isPending || finish.isPending;
  function changeEmail() {
    setSent(false);
    setSeconds(0);
    setCode("");
    setPassword("");
    setConfirmation("");
    send.reset();
    finish.reset();
  }
  if (linkMode) return <PasswordResetLinkRequest onBack={() => setLinkMode(false)} />;
  if (finish.isSuccess) return (
    <AuthFrame title="密码已重置" description="已退出所有设备，请使用新密码登录。">
      <Link to="/login" replace className="font-semibold text-[var(--accent-strong)]">返回登录</Link>
    </AuthFrame>
  );
  return (
    <AuthFrame title="重置密码" description={sent ? "若账号可用且联系方式已验证，你将收到 6 位验证码。" : "使用已验证的邮箱或中国大陆手机号。"}>
      <form className="space-y-4" onSubmit={(event) => {
        event.preventDefault();
        if (!busy) { if (sent) finish.mutate(); else send.mutate(); }
      }}>
        <Field label="邮箱或手机号">
          <input autoComplete="username" className={fieldClass} name="identifier" type="text" autoCapitalize="none"
            value={email} readOnly={sent || busy} onChange={(event) => setEmail(event.target.value)}
            maxLength={320} required placeholder="邮箱地址或手机号" />
        </Field>
        {sent ? <>
          <div className="flex justify-between gap-2 text-sm">
            <button type="button" className="text-[var(--accent-strong)]" disabled={busy} onClick={changeEmail}>更换账号</button>
            <button type="button" className="text-[var(--accent-strong)] disabled:text-[var(--text-muted)]"
              onClick={() => { finish.reset(); send.mutate(); }} disabled={busy || seconds > 0}>
              {seconds > 0 ? `${seconds} 秒后可重发` : "重新发送验证码"}
            </button>
          </div>
          <Field label={phone ? "短信验证码" : "邮箱验证码"}>
            <input className={fieldClass} name="code" type="text" autoComplete="one-time-code" placeholder="6 位数字"
              inputMode="numeric" pattern="[0-9]{6}" required maxLength={6} value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))} />
          </Field>
          <Field label="新密码" hint="至少 12 位，包含大小写字母、数字和特殊字符。">
            <PasswordInput inputLabel="新密码" name="new-password" required minLength={12} value={password}
              autoComplete="new-password" onChange={(event) => setPassword(event.target.value)} />
          </Field>
          <Field label="确认新密码">
            <PasswordInput inputLabel="确认新密码" name="confirm" required minLength={12} value={confirmation}
              autoComplete="new-password" onChange={(event) => setConfirmation(event.target.value)} />
          </Field>
        </> : null}
        <ErrorMessage error={send.error ?? finish.error} />
        <Button type="submit" className="w-full" disabled={busy}>
          {busy ? "处理中…" : sent ? "确认重置密码" : phone ? "发送短信验证码" : "发送验证码"}
        </Button>
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-[var(--accent-strong)]">
          <Link to="/login">返回登录</Link>
          <button type="button" disabled={busy} onClick={() => { changeEmail(); setLinkMode(true); }}>使用其他找回方式</button>
        </div>
      </form>
    </AuthFrame>
  );
}

function PasswordResetLinkRequest({ onBack }: { onBack: () => void }) {
  const requestReset = useMutation({
    mutationFn: (identifier: string) =>
      api<{ accepted: boolean; message: string }>(
        "/api/auth/password-reset/request",
        { method: "POST", body: { identifier } },
      ),
  });
  return (
    <AuthFrame
      title="重置密码"
      description="通过已验证的邮箱或手机号接收重置链接。"
    >
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          const formData = new FormData(event.currentTarget);
          const identifier = String(formData.get("identifier") ?? "").trim();
          if (!identifier) return;
          requestReset.mutate(identifier);
        }}
      >
        <Field label="邮箱或手机号">
          <input
            autoComplete="username"
            className={fieldClass}
            name="identifier"
            placeholder="邮箱、13812345678 或国际手机号"
            required
            type="text"
          />
        </Field>
        <ErrorMessage error={requestReset.error} />
        {requestReset.data ? (
          <p
            className="rounded-xl bg-[var(--success-soft)] p-3 text-sm text-[var(--success)]"
            role="status"
          >
            {requestReset.data.message}
          </p>
        ) : null}
        <p className="rounded-xl bg-[var(--surface-subtle)] px-3 py-2 text-xs leading-5 text-[var(--text-muted)]">
          无法接收链接时，请联系组织所有者核实身份。
        </p>
        <Button
          className="w-full"
          disabled={requestReset.isPending}
          type="submit"
        >
          {requestReset.isPending ? "正在提交…" : "提交重置申请"}
        </Button>
        <button type="button" className="w-full text-sm text-[var(--accent-strong)]" onClick={onBack}>使用邮箱验证码</button>
        <p className="text-center text-sm">
          <Link
            className="font-semibold text-[var(--accent-strong)]"
            to="/login"
          >
            返回登录
          </Link>
        </p>
      </form>
    </AuthFrame>
  );
}
