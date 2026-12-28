import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

describe("generated PostgreSQL migration", () => {
  it("creates the complete schema on a clean PostgreSQL-compatible database", async () => {
    const database = new PGlite();
    try {
      const migrationsDir = resolve(import.meta.dirname, "../drizzle");
      const migrations = (await readdir(migrationsDir)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort();
      for (const file of migrations) {
        const migration = await readFile(resolve(migrationsDir, file), "utf8");
        const statements = migration
          .split("--> statement-breakpoint")
          .map((statement) => statement.trim())
          .filter(Boolean);
        for (const statement of statements) await database.exec(statement);
      }
      const tables = await database.query<{ count: number }>(
        "select count(*)::int as count from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'",
      );
      expect(tables.rows[0]?.count).toBe(84);
      const annual = await database.query<{count:number}>("select count(*)::int as count from pg_trigger where tgname='preserve_yearbook_2026'");
      expect(annual.rows[0]?.count).toBe(16);
      await database.exec("select seal_yearbook_2026(); select seal_yearbook_2026();");
      expect((await database.query("select singleton from yearbook_2026_seal")).rows).toEqual([{singleton:true}]);
      const appearance = await database.query<{ column_name: string }>(
        "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'user_appearance' order by ordinal_position",
      );
      expect(appearance.rows.map((row) => row.column_name)).toEqual(["user_id", "accent", "theme", "revision"]);
      const email = await database.query<{ column_name: string }>(
        "select column_name from information_schema.columns where table_name = 'notification_preferences' and column_name like 'email_%' order by column_name",
      );
      expect(email.rows.map((row) => row.column_name)).toEqual(["email_credential_id", "email_enabled", "email_enabled_at"]);
      const handoffIndexes = await database.query<{ indexname: string }>("select indexname from pg_indexes where schemaname = 'public' and tablename in ('payroll_export_batches', 'payroll_export_profiles')");
      expect(handoffIndexes.rows.map((r) => r.indexname)).toEqual(expect.arrayContaining(["payroll_export_batches_run_uidx", "payroll_export_profiles_org_external_uidx"]));
      const aiProviderCheckColumns = await database.query<{
        column_name: string;
        is_nullable: string;
      }>(
        "select column_name, is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'ai_provider_checks' order by ordinal_position",
      );
      expect(aiProviderCheckColumns.rows.map((row) => row.column_name)).toEqual(
        expect.arrayContaining([
          "organization_id",
          "requested_by",
          "endpoint_host",
          "model",
          "status",
          "latency_ms",
          "http_status",
          "error_summary",
          "checked_at",
        ]),
      );
      expect(
        aiProviderCheckColumns.rows.find((row) => row.column_name === "status"),
      ).toMatchObject({ is_nullable: "NO" });
      const planKindColumn = await database.query<{
        column_default: string | null;
        is_nullable: string;
      }>(
        "select column_default, is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'work_sessions' and column_name = 'record_kind'",
      );
      expect(planKindColumn.rows).toEqual([
        expect.objectContaining({
          column_default: "'fact'::text",
          is_nullable: "NO",
        }),
      ]);
      const pushDeliveryIndexes = await database.query<{ indexname: string }>(
        "select indexname from pg_indexes where schemaname = 'public' and tablename = 'notification_deliveries' order by indexname",
      );
      expect(pushDeliveryIndexes.rows.map((row) => row.indexname)).toEqual(
        expect.arrayContaining([
          "notification_deliveries_dispatch_idx",
          "notification_deliveries_notification_subscription_uidx",
        ]),
      );
      const exportColumns = await database.query<{
        column_name: string;
        column_default: string | null;
        is_nullable: string;
      }>(
        "select column_name, column_default, is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'exports' order by ordinal_position",
      );
      const exportColumnNames = exportColumns.rows.map((row) => row.column_name);
      expect(exportColumnNames).toEqual(
        expect.arrayContaining([
          "delivery_mode",
          "progress",
          "attempt",
          "max_attempts",
          "file_name",
          "content_type",
          "byte_size",
          "row_count",
          "started_at",
        ]),
      );
      expect(
        exportColumns.rows.find((row) => row.column_name === "delivery_mode"),
      ).toMatchObject({ column_default: "'inline'::text", is_nullable: "NO" });
      const exportIndexes = await database.query<{ indexname: string }>(
        "select indexname from pg_indexes where schemaname = 'public' and tablename = 'exports' order by indexname",
      );
      expect(exportIndexes.rows.map((row) => row.indexname)).toEqual(
        expect.arrayContaining([
          "exports_dispatch_idx",
          "exports_expiry_idx",
          "exports_requester_status_idx",
        ]),
      );
    } finally {
      await database.close();
    }
  }, 30_000);
});

it("preserves pre-review work, expense amounts, notifications and past chat jobs when upgrading an occupied database",async()=>{
  const database=new PGlite();
  const dir=resolve(import.meta.dirname,"../drizzle");
  const apply=async(file:string)=>{
    const chunks=(await readFile(resolve(dir,file),"utf8")).split("--> statement-breakpoint");
    for(const chunk of chunks)if(chunk.trim())await database.exec(chunk);
  };
  try{
    for(const file of (await readdir(dir)).filter(f=>/^\d+_.+\.sql$/.test(f)&&f<"0020").sort())await apply(file);
    await database.exec(`
      INSERT INTO organizations(name) VALUES ('隔离升级验收');
      INSERT INTO organization_ai_settings(organization_id,base_url,model,max_output_tokens)
        SELECT id,'https://model.example/v1','test',12000 FROM organizations;
      INSERT INTO users(display_name) VALUES ('旧版成员');
      INSERT INTO org_memberships(organization_id,user_id) SELECT o.id,u.id FROM organizations o CROSS JOIN users u;
      INSERT INTO work_sessions(organization_id,membership_id,start_at,end_at,timezone,gross_seconds,net_seconds,source,content,approval_status)
        SELECT organization_id,id,'2026-01-31T22:00Z','2026-02-01T02:00Z','UTC',14400,14400,'manual','保留原始文字','returned' FROM org_memberships;
      INSERT INTO work_session_versions(work_session_id,version,snapshot,changed_by)
        SELECT id,version,'{"old":true}',membership_id FROM work_sessions;
      INSERT INTO approval_requests(organization_id,entity_type,entity_id,entity_version,requested_by,status)
        SELECT organization_id,'work_session',id,version::text,membership_id,'returned' FROM work_sessions;
      INSERT INTO reimbursement_requests(organization_id,membership_id,title,description,expense_date,amount)
        SELECT organization_id,id,'费用记录','保留原始说明','2026-01-31',100.123456 FROM org_memberships;
      INSERT INTO ai_jobs(organization_id,requested_by,scope,task_type,provider,model,prompt_template_version,input_hash,source_summary)
        SELECT organization_id,id,'{"question":"以前的问题"}','assistant_chat','generic','test','1','original','{}' FROM org_memberships;
      INSERT INTO notifications(organization_id,recipient_membership_id,category,severity,title,body,dedupe_key)
        SELECT organization_id,id,'approval_returned','info','旧版退回','保留原始原因','legacy' FROM org_memberships;`);
    const snapshot=async(source=database)=>Promise.all(["organizations","users","org_memberships","work_sessions","approval_requests","work_session_versions","reimbursement_requests","ai_jobs","notifications"]
      .map(async name=>(await source.query("select (to_jsonb(x)-'automation_case_id'-'digest_at'-'digest_batch'-'preview')::text as body from "+name+" x order by id")).rows));
    const before=await snapshot();
    const coldBackup=await database.dumpDataDir("none");
    const migrateReview = async () => {
      for (const file of (await readdir(dir)).filter(f=>/^002[0-3]_.+\.sql$/.test(f)).sort()) await apply(file);
    };
    // A failed preflight must leave the original schema and all values intact.
    await database.exec("BEGIN");
    try {
      await migrateReview();
      expect((await database.query("select count(*)::int as count from review_cases")).rows).toEqual([{count:1}]);
    } finally {
      await database.exec("ROLLBACK");
    }
    expect((await database.query("select to_regclass('public.review_cases') as name")).rows).toEqual([{name:null}]);
    expect(await snapshot()).toEqual(before);

    await apply("0020_review_control.sql");
    await apply("0021_review_window_and_stream.sql");
    await apply("0022_ai_output_capacity.sql");
    await database.exec("insert into notification_preferences(membership_id,category,push_enabled,email_enabled,quiet_hours) select id,'export_ready',false,false,'{}' from org_memberships");
    await apply("0023_notification_defaults.sql");
    expect((await database.query("select category,push_enabled,email_enabled,quiet_hours from notification_preferences")).rows)
      .toEqual([{ category:"export_ready",push_enabled:false,email_enabled:false,quiet_hours:{} }]);
    const limits = () => database.query("select max_output_tokens from organization_ai_settings");
    expect((await limits()).rows).toEqual([{max_output_tokens:12000}]);
    await database.exec("update organization_ai_settings set max_output_tokens=258060");
    expect((await limits()).rows).toEqual([{max_output_tokens:258060}]);
    expect(await snapshot()).toEqual(before);
    expect((await database.query("select preview from ai_jobs")).rows).toEqual([{preview:null}]);
    expect((await database.query("select eligible_at from review_cases")).rows).toEqual([{eligible_at:null}]);
    expect((await database.query("select key,scope,title from ai_conversations")).rows).toEqual([{key:"primary",scope:"self",title:"以前的问题"}]);
    expect((await database.query("select state,evidence_key from review_cases")).rows).toEqual([{state:"returned",evidence_key:"legacy"}]);
    expect((await database.query("select * from review_usage")).rows).toHaveLength(0);
    // Re-open the pre-upgrade backup separately. Never overwrite newer rows.
    const restored = new PGlite({ loadDataDir: coldBackup });
    try {
      expect(await snapshot(restored)).toEqual(before);
      expect((await restored.query("select to_regclass('public.review_cases') as name")).rows).toEqual([{name:null}]);
      expect((await restored.query("select max_output_tokens from organization_ai_settings")).rows).toEqual([{max_output_tokens:12000}]);
      expect((await limits()).rows).toEqual([{max_output_tokens:258060}]);
    } finally { await restored.close(); }
  }finally{await database.close();}
},30000);
