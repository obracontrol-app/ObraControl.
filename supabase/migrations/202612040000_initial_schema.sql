-- ObraControl: baseline de esquema para entornos nuevos.
-- Reconstruido desde metadatos del esquema productivo; no contiene datos personales.
-- El event trigger global rls_auto_enable no se replica: RLS se activa explícitamente
-- en cada tabla y las funciones SECURITY DEFINER quedan con EXECUTE restringido.

create table public.clients (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  phone text,
  city text,
  notes text,
  created_at timestamptz not null default now(),
  constraint clients_user_id_id_key unique (user_id, id)
);

create table public.budgets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  client_id uuid,
  description text not null,
  labor numeric not null default 0,
  materials numeric not null default 0,
  total numeric generated always as (labor + materials) stored,
  notes text,
  created_at timestamptz not null default now(),
  constraint budgets_check check (labor >= 0 and materials >= 0),
  constraint budgets_user_id_id_key unique (user_id, id),
  constraint budgets_user_id_client_id_fkey
    foreign key (user_id, client_id) references public.clients(user_id, id)
);

create table public.materials (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  quantity numeric not null default 1,
  unit text not null default 'unidad',
  unit_price numeric not null default 0,
  created_at timestamptz not null default now(),
  constraint materials_check check (quantity > 0 and unit_price >= 0)
);

create table public.payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  budget_id uuid not null,
  amount numeric not null check (amount > 0),
  payment_date date not null default current_date,
  description text,
  created_at timestamptz not null default now(),
  constraint payments_user_id_budget_id_fkey
    foreign key (user_id, budget_id) references public.budgets(user_id, id)
);

create table public.plans (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  name text not null,
  monthly_price_ars integer not null check (monthly_price_ars >= 0),
  annual_price_ars integer not null check (annual_price_ars >= 0),
  trial_days integer not null default 7 check (trial_days >= 0),
  limits jsonb,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table public.subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  plan_id uuid not null references public.plans(id),
  status text not null check (status in ('trialing','legacy','active','expired')),
  started_at timestamptz not null default now(),
  trial_ends_at timestamptz,
  current_period_end timestamptz,
  legacy_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index budgets_user_idx on public.budgets(user_id);
create index clients_user_idx on public.clients(user_id);
create index materials_user_idx on public.materials(user_id);
create index payments_budget_idx on public.payments(budget_id);
create index payments_user_idx on public.payments(user_id);

alter table public.clients enable row level security;
alter table public.budgets enable row level security;
alter table public.materials enable row level security;
alter table public.payments enable row level security;
alter table public.plans enable row level security;
alter table public.subscriptions enable row level security;

create policy clients_owner on public.clients
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy budgets_owner on public.budgets
  for all to authenticated
  using (auth.uid() = user_id)
  with check (
    auth.uid() = user_id
    and (client_id is null or exists (
      select 1 from public.clients c
      where c.id = budgets.client_id and c.user_id = auth.uid()
    ))
  );

create policy materials_owner on public.materials
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy payments_owner on public.payments
  for all to authenticated
  using (auth.uid() = user_id)
  with check (
    auth.uid() = user_id
    and (budget_id is null or exists (
      select 1 from public.budgets b
      where b.id = payments.budget_id and b.user_id = auth.uid()
    ))
  );

create policy plans_read_active on public.plans
  for select to anon, authenticated
  using (is_active = true);

create policy subscriptions_read_own on public.subscriptions
  for select to authenticated
  using (user_id = auth.uid());

grant usage on schema public to anon, authenticated;
grant select on public.plans to anon, authenticated;
grant select, insert, update, delete on
  public.clients, public.budgets, public.materials, public.payments
  to authenticated;
grant select on public.subscriptions to authenticated;

create or replace function public.can_write_obracontrol()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog
as $$
  select exists (
    select 1
    from public.subscriptions s
    join public.plans p on p.id = s.plan_id
    where s.user_id = (select auth.uid())
      and p.is_active = true
      and (
        (s.status = 'legacy' and (s.legacy_until is null or s.legacy_until > pg_catalog.now()))
        or (s.status = 'trialing' and s.trial_ends_at > pg_catalog.now())
        or (s.status = 'active' and s.current_period_end > pg_catalog.now())
      )
  );
$$;

create or replace function public.enforce_obracontrol_limits()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_user_id uuid;
  v_limits jsonb;
  v_limit integer;
  v_count bigint;
  v_month_start timestamptz;
  v_month_end timestamptz;
begin
  v_user_id := auth.uid();
  if v_user_id is null then
    raise exception 'No se pudo identificar al usuario.';
  end if;
  if not public.can_write_obracontrol() then
    raise exception 'Tu suscripción no permite realizar modificaciones.';
  end if;

  if tg_op = 'DELETE' then
    if old.user_id is distinct from v_user_id then
      raise exception 'No podés eliminar registros de otro usuario.';
    end if;
    return old;
  elsif tg_op = 'UPDATE' then
    if old.user_id is distinct from v_user_id or new.user_id is distinct from v_user_id then
      raise exception 'No podés modificar registros de otro usuario.';
    end if;
    if new.created_at is distinct from old.created_at then
      raise exception 'No se puede modificar la fecha de creación.';
    end if;
    return new;
  elsif tg_op = 'INSERT' then
    if new.user_id is distinct from v_user_id then
      raise exception 'No podés crear registros para otro usuario.';
    end if;
    if tg_table_name = 'budgets' then
      new.created_at := pg_catalog.now();
    end if;
  end if;

  if tg_table_name in ('clients', 'materials', 'budgets') then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_user_id::text, 0));
    select p.limits into v_limits
    from public.subscriptions s
    join public.plans p on p.id = s.plan_id
    where s.user_id = v_user_id and p.is_active = true;
    if v_limits is null then
      raise exception 'No se encontró un plan activo para tu cuenta.';
    end if;

    if tg_table_name = 'clients' then
      v_limit := nullif(v_limits ->> 'clients', '')::integer;
      if v_limit is not null then
        select count(*) into v_count from public.clients where user_id = v_user_id;
        if v_count >= v_limit then
          raise exception 'Alcanzaste el límite de % clientes de tu plan.', v_limit;
        end if;
      end if;
    elsif tg_table_name = 'materials' then
      v_limit := nullif(v_limits ->> 'materials', '')::integer;
      if v_limit is not null then
        select count(*) into v_count from public.materials where user_id = v_user_id;
        if v_count >= v_limit then
          raise exception 'Alcanzaste el límite de % materiales de tu plan.', v_limit;
        end if;
      end if;
    elsif tg_table_name = 'budgets' then
      v_limit := nullif(v_limits ->> 'budgets_per_month', '')::integer;
      if v_limit is not null then
        v_month_start := pg_catalog.date_trunc(
          'month', pg_catalog.now() at time zone 'America/Argentina/Buenos_Aires'
        ) at time zone 'America/Argentina/Buenos_Aires';
        v_month_end := (
          v_month_start at time zone 'America/Argentina/Buenos_Aires' + interval '1 month'
        ) at time zone 'America/Argentina/Buenos_Aires';
        select count(*) into v_count
        from public.budgets
        where user_id = v_user_id and created_at >= v_month_start and created_at < v_month_end;
        if v_count >= v_limit then
          raise exception 'Alcanzaste el límite de % presupuestos de este mes.', v_limit;
        end if;
      end if;
    end if;
  end if;
  return new;
end;
$$;

create trigger obracontrol_security
  before insert or update or delete on public.clients
  for each row execute function public.enforce_obracontrol_limits();
create trigger obracontrol_security
  before insert or update or delete on public.budgets
  for each row execute function public.enforce_obracontrol_limits();
create trigger obracontrol_security
  before insert or update or delete on public.materials
  for each row execute function public.enforce_obracontrol_limits();
create trigger obracontrol_security
  before insert or update or delete on public.payments
  for each row execute function public.enforce_obracontrol_limits();

create or replace function public.handle_new_obracontrol_user()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_plan_id uuid;
  v_now timestamptz;
begin
  select id into v_plan_id
  from public.plans
  where code = 'profesional' and is_active = true;
  if v_plan_id is null then
    raise exception 'No se encontró el plan Profesional activo';
  end if;
  v_now := pg_catalog.now();
  insert into public.subscriptions (user_id, plan_id, status, started_at, trial_ends_at)
  values (new.id, v_plan_id, 'trialing', v_now, v_now + interval '7 days')
  on conflict (user_id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created_obracontrol
  after insert on auth.users
  for each row execute function public.handle_new_obracontrol_user();

-- Evitar ejecución pública de funciones privilegiadas; las funciones de trigger
-- y la función interna de comprobación son invocadas por sus objetos propietarios.
revoke all on function public.can_write_obracontrol() from public, anon, authenticated;
revoke all on function public.enforce_obracontrol_limits() from public, anon, authenticated;
revoke all on function public.handle_new_obracontrol_user() from public, anon, authenticated;

insert into public.plans (id, code, name, monthly_price_ars, annual_price_ars, trial_days, limits, is_active)
values
  ('9e62a54b-7851-411c-b162-49191a250452', 'inicial', 'Inicial', 13000, 130000, 7,
   '{"clients":20,"materials":30,"budgets_per_month":10}'::jsonb, true),
  ('b5c8b543-c91b-4100-ac5d-de2268e014e0', 'profesional', 'Profesional', 19900, 199000, 7,
   '{"clients":null,"materials":null,"budgets_per_month":null}'::jsonb, true),
  ('37dac90c-247d-4c70-967b-3bb1cf568c94', 'empresa', 'Empresa', 59900, 599000, 7,
   '{"clients":null,"materials":null,"budgets_per_month":null,"team_users":5}'::jsonb, true);
