\set ON_ERROR_STOP on
-- Exclusivamente para una base de datos descartable llamada dimer_excel_test.
do $$ begin if current_database() <> 'dimer_excel_test' then raise exception 'Base no autorizada para pruebas'; end if; end $$;
create role anon;
create role authenticated;
create role service_role;
create table public.audit_logs(id text primary key,request_id text,action text,details jsonb,created_at timestamptz default now());
create table public.travel_requests(id text primary key,status text,updated_at timestamptz,comments text);
\ir excel-multireport-guard.sql
insert into travel_requests values ('test','PAGADA',now(),null);
insert into audit_logs(id,request_id,action,details) values ('old','test','COMPROBACION_GASTOS_BORRADOR','{"verification":{"folio":"TEST","items":[{}],"originalExcelFile":{"id":"legacy"}}}');
insert into audit_logs(id,request_id,action,details) values ('a','test','COMPROBACION_GASTOS_BORRADOR','{"expectedSnapshotId":"old","verification":{"folio":"TEST","items":[{}],"excelReports":[{"id":"a","file":{"id":"a"},"summary":{"totalExcel":10}}]}}');
do $$ begin
  begin
    insert into audit_logs(id,request_id,action,details) values ('stale','test','COMPROBACION_GASTOS_BORRADOR','{"expectedSnapshotId":"old","verification":{"folio":"TEST","items":[{}],"excelReports":[]}}');
    raise exception 'No se rechazó la captura vieja';
  exception when serialization_failure then null; end;
  begin
    insert into audit_logs(id,request_id,action,details) values ('omit','test','COMPROBACION_GASTOS_BORRADOR','{"expectedSnapshotId":"a","verification":{"folio":"TEST","items":[{}],"excelReports":[]}}');
    raise exception 'No se rechazó la omisión';
  exception when serialization_failure then null; end;
end $$;
insert into audit_logs(id,request_id,action,details) values ('b','test','COMPROBACION_GASTOS_BORRADOR','{"expectedSnapshotId":"a","verification":{"folio":"TEST","items":[{},{}],"excelReports":[{"id":"a","file":{"id":"a"},"summary":{"totalExcel":10}},{"id":"b","file":{"id":"b"},"summary":{"totalExcel":20}}]}}');
insert into audit_logs(id,request_id,action,details) values ('final','test','COMPROBACION_GASTOS_FINALIZADA','{"expectedSnapshotId":"b","previousStatus":"PAGADA","atomicExpenseStatus":"COMPROBADA","verification":{"folio":"TEST","items":[{}],"excelReports":[{"id":"a","file":{"id":"a"},"summary":{"totalExcel":10},"archivedAt":"2026-12-01T12:00:00Z"},{"id":"b","file":{"id":"b"},"summary":{"totalExcel":20}}]}}');
do $$ begin
  if (select status from travel_requests where id='test') <> 'COMPROBADA' then raise exception 'No se actualizó el estado'; end if;
  if (select count(*) from audit_logs) <> 4 then raise exception 'Historial inconsistente'; end if;
  if not public.dimer_excel_multireport_ready() then raise exception 'Guard no disponible'; end if;
end $$;
