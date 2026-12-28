import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { reviewTemplates, type ReviewNotice } from "@workbench/shared";
import { api } from "./api.js";
import { getOrganizationTimezone } from "./timezone.js";

type Copy = { title: string; body: string };
type Version = Copy & { revision: number; createdAt: string };
type Draft = Copy & { revision: number };

export function ReviewTemplates() {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [kind, choose] = useState<ReviewNotice>("work_return");
  const [drafts, setDrafts] = useState<Partial<Record<ReviewNotice, Draft>>>({});
  const path = "/api/review/templates/" + kind;
  const queryKey = ["review-templates", kind];
  const history = useQuery({
    queryKey,
    enabled: open,
    queryFn: () => api<{ items: Version[] }>(path),
  });
  const [title, body] = reviewTemplates[kind];
  const current = history.data?.items[0] ?? { title, body, revision: 0 };
  const draft = drafts[kind] ?? current;
  const changed = draft.title.trim() !== current.title || draft.body.trim() !== current.body;
  const stale = draft.revision !== current.revision;
  const save = useMutation({
    mutationFn: () =>
      api<{ revision: number }>(path, {
        method: "PUT",
        body: { title: draft.title.trim(), body: draft.body.trim(), revision: draft.revision },
      }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey });
      setDrafts((previous) => {
        const next = { ...previous };
        delete next[kind];
        return next;
      });
    },
    onError: () => client.invalidateQueries({ queryKey }),
  });
  const stage = (copy: Copy) => {
    save.reset();
    setDrafts({ ...drafts, [kind]: { title: copy.title, body: copy.body, revision: current.revision } });
  };
  const discard = () => {
    const next = { ...drafts };
    delete next[kind];
    setDrafts(next);
    save.reset();
  };
  const invalid =
    !draft.title.trim() ||
    !draft.body.trim() ||
    /(?:https?:|www\.|[<>@]|\bsk-[\w-]{12,}|[\u202a-\u202e\u2066-\u2069])/i.test(draft.title + "\n" + draft.body);
  return (
    <details className="review-digest-preview" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>通知与邮件模板</summary>
      <div className="template-heading">
        <label>
          提醒场景
          <select
            value={kind}
            disabled={save.isPending}
            onChange={(e) => {
              choose(e.target.value as ReviewNotice);
              save.reset();
            }}
          >
            {Object.entries(reviewTemplates).map(([key, [name]]) => (
              <option value={key} key={key}>
                {name}
                {drafts[key as ReviewNotice] ? " · 草稿" : ""}
              </option>
            ))}
          </select>
        </label>
        {!!history.data && <span>{current.revision ? "当前第 " + current.revision + " 版" : "系统默认"}</span>}
      </div>
      {!history.data ? (
        history.isError ? (
          <p role="alert">
            {history.error.message}
            <button type="button" onClick={() => void history.refetch()}>
              重试
            </button>
          </p>
        ) : (
          <p>读取模板中…</p>
        )
      ) : (
        <>
          <div className="template-editor">
            <fieldset disabled={save.isPending || stale}>
              <label>
                通知标题
                <input
                  maxLength={64}
                  value={draft.title}
                  onChange={(e) => stage({ ...draft, title: e.target.value })}
                />
              </label>
              <label>
                处理建议
                <textarea
                  rows={4}
                  maxLength={600}
                  value={draft.body}
                  onChange={(e) => stage({ ...draft, body: e.target.value })}
                />
              </label>
              <div className="rv-actions">
                <button
                  type="button"
                  className="rv-primary"
                  disabled={!changed || invalid}
                  onClick={() => save.mutate()}
                >
                  {save.isPending ? "保存中…" : "保存模板"}
                </button>
                <button
                  type="button"
                  disabled={draft.title === title && draft.body === body}
                  onClick={() => stage({ title, body })}
                >
                  恢复默认
                </button>
                {changed && (
                  <button type="button" onClick={discard}>
                    放弃修改
                  </button>
                )}
              </div>
            </fieldset>
            <article aria-label="邮件预览">
              <small>邮件预览 · 时序工作台</small>
              <h4>{draft.title || "待填写标题"}</h4>
              <p>{draft.body || "待填写处理建议"}</p>
              <span>查看原单 →</span>
            </article>
          </div>
          {invalid && <p role="alert">请填写标题和处理建议，仅支持纯文字。原单链接由系统添加。</p>}
          {stale ? (
            <p role="alert">
              模板已被其他人更新。
              <button type="button" onClick={discard}>
                放弃草稿并加载最新版
              </button>
            </p>
          ) : save.error ? (
            <p role="alert">{save.error.message}</p>
          ) : (
            <p role="status">
              {save.data
                ? "第 " + save.data.revision + " 版已保存，将用于新的通知。"
                : changed
                  ? "当前为草稿，保存后生效。"
                  : ""}
            </p>
          )}
          {history.data.items.length > 1 && (
            <details className="template-revisions">
              <summary>历史文案 · {history.data.items.length - 1} 版</summary>
              {history.data.items.slice(1).map((row) => (
                <div key={row.revision} className="revision-row">
                  <div>
                    <b>
                      第 {row.revision} 版 · {row.title}
                    </b>
                    <small>
                      {new Date(row.createdAt).toLocaleString("zh-CN", { timeZone: getOrganizationTimezone() })}
                    </small>
                    <p>{row.body}</p>
                  </div>
                  <button type="button" disabled={save.isPending || stale} onClick={() => stage(row)}>
                    用作草稿
                  </button>
                </div>
              ))}
            </details>
          )}
          <small>
            站内显示具体原因。离线未读时，邮件仅带标题、建议和原单入口。普通通过不发信，补正和复审结果每天最多合并发送两批。
          </small>
        </>
      )}
    </details>
  );
}
