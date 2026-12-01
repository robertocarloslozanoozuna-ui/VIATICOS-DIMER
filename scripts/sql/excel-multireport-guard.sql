-- CANDIDATA: probar en base aislada antes de ejecutar en producción.
-- Sólo agrega funciones y un trigger; no modifica ni elimina filas históricas.
begin;
create or replace function public.dimer_excel_multireport_guard()
returns trigger language plpgsql security invoker set search_path = pg_catalog, public as $$
declare
  previous_id text;
  previous_at timestamptz;
  previous_reports jsonb := '[]'::jsonb;
  next_reports jsonb;
  request_status text;
  status_change text;
begin
  if new.request_id is null
     or new.action not in ('COMPROBACION_GASTOS_FINALIZADA','COMPROBACION_GASTOS_BORRADOR','CORRECCION_COMPROBACION_BORRADOR','COMPROBACION_GASTOS_DOCUMENTO','COMPROBACION_EXCEL_COPIA_HISTORICA_RECUPERADA')
     or jsonb_typeof(new.details->'verification'->'items') is distinct from 'array'
     or coalesce(new.details->'verification'->>'folio','') = '' then
    return new;
  end if;

  -- Serializa los snapshots de un mismo folio entre diferentes instancias.
  perform pg_advisory_xact_lock(hashtextextended('dimer-expense:' || new.request_id,0));
  select a.id,a.created_at,coalesce(a.details->'verification'->'excelReports','[]'::jsonb)
    into previous_id,previous_at,previous_reports
  from public.audit_logs a
  where a.request_id=new.request_id
    and a.action in ('COMPROBACION_GASTOS_FINALIZADA','COMPROBACION_GASTOS_BORRADOR','CORRECCION_COMPROBACION_BORRADOR','COMPROBACION_GASTOS_DOCUMENTO','COMPROBACION_EXCEL_COPIA_HISTORICA_RECUPERADA')
    and jsonb_typeof(a.details->'verification'->'items')='array'
    and coalesce(a.details->'verification'->>'folio','')<>''
  order by (case when jsonb_typeof(a.details->'verification'->'items')='array' then jsonb_array_length(a.details->'verification'->'items')>0 else false end) desc,
    a.created_at desc,a.id desc limit 1;

  previous_reports:=coalesce(previous_reports,'[]'::jsonb);
  next_reports:=coalesce(new.details->'verification'->'excelReports','[]'::jsonb);
  if jsonb_typeof(previous_reports)<>'array' or jsonb_typeof(next_reports)<>'array' then
    raise exception 'Lista de reportes Excel inválida';
  end if;
  -- En folios antiguos se conserva el comportamiento existente.
  if jsonb_array_length(previous_reports)=0 and jsonb_array_length(next_reports)=0 then return new; end if;

  if new.details->>'expectedSnapshotId' is distinct from previous_id then
    raise exception using errcode='40001',message='El expediente cambió durante el guardado. Recarga el folio y vuelve a intentarlo.';
  end if;
  if exists (
    select 1 from jsonb_array_elements(previous_reports) p
    where not exists (select 1 from jsonb_array_elements(next_reports) n where n->>'id'=p->>'id'
      and n->'file'=p->'file' and n->'summary'=p->'summary'
      and (p->>'archivedAt' is null or n->>'archivedAt'=p->>'archivedAt'))
  ) then raise exception using errcode='40001',message='El guardado omite o modifica un reporte original. No se aplicaron cambios.'; end if;

  select status into request_status from public.travel_requests where id=new.request_id for update;
  if not found then raise exception 'Solicitud no encontrada'; end if;
  if new.details ? 'previousStatus' and new.details->>'previousStatus' is distinct from request_status then
    raise exception using errcode='40001',message='El estado del expediente cambió. Recarga antes de continuar.';
  end if;
  status_change:=new.details->>'atomicExpenseStatus';
  if status_change is not null then
    if new.action='COMPROBACION_GASTOS_FINALIZADA' and status_change='COMPROBADA' and request_status in ('PAGADA','COMPROBADA') then
      update public.travel_requests set status='COMPROBADA',updated_at=clock_timestamp() where id=new.request_id;
    elsif new.action='CORRECCION_COMPROBACION_BORRADOR' and status_change='PAGADA' and request_status='COMPROBADA' then
      update public.travel_requests set status='PAGADA',updated_at=clock_timestamp(),
        comments=coalesce(new.details->>'atomicExpenseComments',comments) where id=new.request_id;
    else raise exception 'Transición de estado no permitida'; end if;
  elsif new.action in ('COMPROBACION_GASTOS_FINALIZADA','CORRECCION_COMPROBACION_BORRADOR') then
    raise exception 'La transición de un expediente multirreporte debe ser atómica';
  end if;
  new.created_at:=greatest(clock_timestamp(),coalesce(previous_at,clock_timestamp())+interval '1 microsecond');
  return new;
end;
$$;

do $$ begin
  if not exists(select 1 from pg_trigger where tgrelid='public.audit_logs'::regclass and tgname='dimer_excel_multireport_guard') then
    create trigger dimer_excel_multireport_guard before insert on public.audit_logs
      for each row execute function public.dimer_excel_multireport_guard();
  end if;
end $$;

create or replace function public.dimer_excel_multireport_ready()
returns boolean language sql stable security invoker set search_path=pg_catalog,public as $$
  select exists(select 1 from pg_trigger where tgrelid='public.audit_logs'::regclass and tgname='dimer_excel_multireport_guard' and tgenabled in ('O','A'));
$$;
revoke all on function public.dimer_excel_multireport_guard() from public,anon,authenticated;
revoke all on function public.dimer_excel_multireport_ready() from public,anon,authenticated;
grant execute on function public.dimer_excel_multireport_guard() to service_role;
grant execute on function public.dimer_excel_multireport_ready() to service_role;
commit;
