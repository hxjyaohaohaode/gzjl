import { AlertCircle, LoaderCircle } from "lucide-react";
import { cloneElement, isValidElement, useId, type HTMLAttributes, type ReactNode } from "react";
import { Button } from "@workbench/ui";

export function PageHeader({
  title,
  actions,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  // The shell already displays the route and its parents. Keep a semantic
  // heading for assistive navigation without reserving another title row.
  return (
    <>
      <h1 className="sr-only">{title}</h1>
      {actions ? (
        <header className="app-page-header">
          <div className="app-page-actions flex flex-wrap items-center gap-2">
            {actions}
          </div>
        </header>
      ) : null}
    </>
  );
}

export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
  wizardStep?: number;
}) {
  const hintId = useId();
  const control = isValidElement<HTMLAttributes<HTMLElement>>(children) && typeof children.type === "string" && ["input", "select", "textarea"].includes(children.type)
    ? cloneElement(children, {
      "aria-label": children.props["aria-label"] ?? label,
      "aria-describedby": [children.props["aria-describedby"], hint ? hintId : undefined].filter(Boolean).join(" ") || undefined,
    }) : children;
  return (
    <label data-ui="field" className="app-field block">
      <span className="mb-1.5 block text-sm font-semibold">{label}</span>
      {control}
      {hint ? (
        <span id={hintId} className="mt-1.5 block text-xs text-[var(--text-muted)]">
          {hint}
        </span>
      ) : null}
    </label>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div data-ui="empty" className="app-empty-state flex min-h-64 flex-col items-center justify-center px-6 py-12 text-center">
      <div className="grid size-12 place-items-center rounded-2xl bg-[var(--surface-subtle)] text-[var(--text-muted)]">
        {icon}
      </div>
      <h2 className="mt-4 font-bold">{title}</h2>
      <p className="mt-2 max-w-md text-sm leading-6 text-[var(--text-muted)]">
        {description}
      </p>
      {action ? <div className="mt-5">{action}</div> : null}
    </div>
  );
}

export function ErrorMessage({ error, onRetry, retrying = false }: { error: unknown; onRetry?: (() => void) | undefined; retrying?: boolean }) {
  if (!error) return null;
  return (
    <div
      data-ui="error"
      className="flex gap-2 rounded-xl border border-[color-mix(in_srgb,var(--danger)_16%,transparent)] bg-[var(--danger-soft)] p-3 text-sm text-[var(--danger)]"
      role="alert"
    >
      <AlertCircle className="mt-0.5 shrink-0" size={17} />
      <span className="min-w-0 flex-1 break-words">
        {error instanceof Error ? error.message : "操作失败，请重试。"}
      </span>
      {onRetry ? <Button variant="secondary" size="compact" disabled={retrying} onClick={onRetry}>{retrying ? "正在重试…" : "重新加载"}</Button> : null}
    </div>
  );
}

export function LoadingBlock() {
  return (
    <div data-ui="loading" role="status" aria-live="polite" className="flex min-h-48 flex-col items-center justify-center gap-3 text-sm text-[var(--text-muted)]">
      <div className="workspace-skeleton" aria-hidden="true"><i /><i /><i /></div>
      <span className="grid size-9 place-items-center rounded-xl bg-[var(--surface-subtle)] text-[var(--accent-strong)]">
        <LoaderCircle className="animate-spin" size={17} />
      </span>
      正在加载真实数据…
    </div>
  );
}
