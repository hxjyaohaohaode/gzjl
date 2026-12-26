-- The live projection and the immutable edition share one shape. Only events
-- belonging to 2026 (Asia/Shanghai) are eligible. No file or audit payloads.
CREATE VIEW yearbook_2026_live AS
SELECT w.organization_id, w.membership_id, 'work'::text AS kind, jsonb_build_object(
  'id', w.id, 'startAt', w.start_at, 'endAt', w.end_at, 'netSeconds', w.net_seconds,
  'source', w.source, 'status', w.approval_status,
  'content', left(w.content, 256), 'result', left(w.result, 80),
  'projectId', p.id, 'projectName', p.name, 'workTypeId', t.id, 'workTypeName', t.name,
  'breaks', coalesce((SELECT jsonb_agg(jsonb_build_array(b.start_at,b.end_at) ORDER BY b.start_at)
    FROM work_breaks b WHERE b.work_session_id=w.id),'[]'),
  'projectLinks', coalesce((SELECT jsonb_agg(jsonb_build_object(
    'projectNodeId', l.project_node_id, 'projectId', l.project_id, 'projectNodeTitle', pn.title,
    'reportedProgress', l.reported_progress) ORDER BY l.is_primary DESC, l.id)
    FROM work_session_project_links l JOIN project_nodes pn ON pn.id=l.project_node_id
    WHERE l.work_session_id=w.id),'[]')
) AS body
FROM work_sessions w
LEFT JOIN project_nodes n ON n.id=w.primary_project_node_id
LEFT JOIN projects p ON p.id=n.project_id AND p.organization_id=w.organization_id
LEFT JOIN work_types t ON t.id=w.work_type_id AND t.organization_id=w.organization_id
WHERE w.deleted_at IS NULL AND w.record_kind='fact'
  AND w.end_at > '2026-01-01 00:00+08' AND w.start_at < '2027-01-01 00:00+08'
UNION ALL
SELECT m.organization_id, m.id, 'profile', jsonb_build_object(
  'name', u.display_name, 'joinedAt', m.joined_at,
  'activity', coalesce((SELECT jsonb_agg(jsonb_build_array(a.day, a.reviews) ORDER BY a.day)
    FROM (SELECT timezone('Asia/Shanghai',created_at)::date AS day,
      count(*) FILTER (WHERE action IN ('approval.approved','approval.returned')) AS reviews
      FROM audit_logs WHERE organization_id=m.organization_id AND actor_membership_id=m.id
        AND actor_type='user' AND created_at >= '2026-01-01 00:00+08' AND created_at < '2027-01-01 00:00+08'
        AND action IN ('work_session.created','work_session.draft_updated','work_session.submitted',
        'project.node_progress_reported_from_work','project.node_self_claimed','approval.approved','approval.returned')
      GROUP BY 1) a),'[]'))
FROM org_memberships m JOIN users u ON u.id=m.user_id
UNION ALL
SELECT pp.organization_id, i.membership_id, 'pay', jsonb_build_object(
  'end', pp.ends_at, 'currency', i.currency, 'amount', i.final_amount::text,
  'support', coalesce((SELECT jsonb_agg(DISTINCT CASE WHEN c.label LIKE '%报销%' THEN '报销'
      WHEN c.type='bonus' THEN '奖励' WHEN c.type='allowance' THEN '补贴' END)
    FROM payroll_item_components c WHERE c.payroll_item_id=i.id AND c.amount>0),'[]'))
FROM payroll_items i JOIN payroll_runs r ON r.id=i.payroll_run_id JOIN pay_periods pp ON pp.id=r.pay_period_id
WHERE r.status='settled' AND NOT EXISTS (
  SELECT FROM payroll_runs newer JOIN payroll_items ni ON ni.payroll_run_id=newer.id
  WHERE newer.pay_period_id=pp.id AND newer.status<>'cancelled' AND newer.run_number>r.run_number
    AND ni.membership_id=i.membership_id)
  AND pp.starts_at >= '2026-01-01 00:00+08' AND pp.ends_at <= '2027-01-01 00:00+08'
UNION ALL
SELECT organization_id, membership_id, 'expense', jsonb_build_object('date',expense_date)
FROM reimbursement_requests WHERE expense_date >= '2026-01-01' AND expense_date < '2027-01-01' AND status='approved'
UNION ALL
-- Restrict the project retrospective to projects that actually had work in this edition.
SELECT p.organization_id, NULL::uuid, 'node', jsonb_build_object(
  'projectId', p.id, 'node', jsonb_build_object('id',n.id,'title',n.title,'branchId',n.branch_id,
    'parentId',n.parent_id,'type',n.type,'status',n.status,'weight',n.weight::text,'progress',n.progress::text,
    'progressMode',n.progress_mode),
  'members',coalesce((SELECT jsonb_agg(a.membership_id ORDER BY a.membership_id)
    FROM project_node_assignees a WHERE a.node_id=n.id AND a.assigned_at < '2027-01-01 00:00+08'),'[]'))
FROM project_nodes n JOIN project_branches b ON n.branch_id=b.id JOIN projects p ON n.project_id=p.id
WHERE b.deleted_at IS NULL AND b.archived_at IS NULL AND p.deleted_at IS NULL
  AND n.deleted_at IS NULL AND n.created_at < '2027-01-01 00:00+08'
  AND (n.updated_at >= '2026-01-01 00:00+08' OR EXISTS (
    SELECT FROM work_sessions w WHERE w.primary_project_node_id=n.id AND w.deleted_at IS NULL
      AND w.record_kind='fact' AND w.end_at > '2026-01-01 00:00+08' AND w.start_at < '2027-01-01 00:00+08'))
  AND EXISTS (SELECT FROM work_sessions w JOIN project_nodes pn ON pn.id=w.primary_project_node_id
    WHERE pn.project_id=p.id AND w.organization_id=p.organization_id AND w.deleted_at IS NULL
      AND w.record_kind='fact' AND w.end_at > '2026-01-01 00:00+08' AND w.start_at < '2027-01-01 00:00+08');
--> statement-breakpoint
CREATE TABLE yearbook_2026_snapshot AS SELECT * FROM yearbook_2026_live WITH NO DATA;
--> statement-breakpoint
CREATE INDEX yearbook_2026_member_idx ON yearbook_2026_snapshot (organization_id, membership_id, kind);
--> statement-breakpoint
CREATE TABLE yearbook_2026_seal (singleton boolean PRIMARY KEY CHECK (singleton), sealed_at timestamptz NOT NULL DEFAULT statement_timestamp());
--> statement-breakpoint
-- The first writer or reader after midnight seals the last committed edition.
-- The unique key serializes contenders. The marker and all rows commit together.
CREATE FUNCTION seal_yearbook_2026() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM yearbook_2026_seal) THEN RETURN; END IF;
  INSERT INTO yearbook_2026_seal(singleton) VALUES (true) ON CONFLICT DO NOTHING;
  IF FOUND THEN
    INSERT INTO yearbook_2026_snapshot SELECT * FROM yearbook_2026_live;
  END IF;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION preserve_yearbook_2026() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF statement_timestamp() >= '2027-01-03 12:00+08' THEN
    IF EXISTS (SELECT FROM yearbook_2026_seal) THEN
      DELETE FROM yearbook_2026_seal;
      IF FOUND THEN DELETE FROM yearbook_2026_snapshot; END IF;
    END IF;
  ELSIF statement_timestamp() >= '2027-01-01 00:00+08' THEN
    PERFORM seal_yearbook_2026();
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
DO $$
DECLARE source_table text;
BEGIN
  FOREACH source_table IN ARRAY ARRAY['users','org_memberships','work_sessions','work_breaks','work_session_project_links',
    'project_nodes','project_node_assignees','project_branches','projects','work_types','audit_logs','payroll_items','payroll_runs','pay_periods',
    'payroll_item_components','reimbursement_requests']
  LOOP
    EXECUTE format('CREATE TRIGGER preserve_yearbook_2026 BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION preserve_yearbook_2026()', source_table);
  END LOOP;
END;
$$;
