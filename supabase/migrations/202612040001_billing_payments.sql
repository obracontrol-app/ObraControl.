-- ObraControl 1.7: registro de cobros y acreditación atómica.
create table if not exists public.billing_payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete restrict,
  plan_id uuid not null references public.plans(id) on delete restrict,
  billing_cycle text not null check (billing_cycle in ('monthly','annual')),
  amount_ars numeric(12,2) not null check (amount_ars > 0),
  provider text not null default 'mercadopago' check (provider in ('mercadopago','transfer')),
  provider_preference_id text,
  provider_payment_id text unique,
  external_reference text unique,
  status text not null default 'pending'
    check (status in ('pending','approved','rejected','cancelled','refunded','failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  paid_at timestamptz
);

create index if not exists billing_payments_user_created_idx
  on public.billing_payments(user_id, created_at desc);

alter table public.billing_payments enable row level security;
drop policy if exists "billing_payments_select_own" on public.billing_payments;
create policy "billing_payments_select_own"
  on public.billing_payments for select to authenticated
  using (auth.uid() = user_id);
revoke all on public.billing_payments from anon, authenticated;
grant select on public.billing_payments to authenticated;

-- Acreditación en una sola transacción: evita marcar un pago aprobado sin activar
-- la suscripción y evita extender dos veces el período ante webhooks repetidos.
create or replace function public.apply_obracontrol_payment(
  p_billing_id uuid,
  p_provider_payment_id text,
  p_amount numeric,
  p_currency text
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_payment public.billing_payments%rowtype;
  v_start timestamptz;
  v_end timestamptz;
  v_now timestamptz := now();
begin
  select * into v_payment
  from public.billing_payments
  where id = p_billing_id
  for update;

  if not found then
    raise exception 'No existe el cobro solicitado.';
  end if;

  if v_payment.status = 'approved' then
    return jsonb_build_object('already_processed', true);
  end if;

  -- Serializa acreditaciones simultáneas del mismo usuario para no pisar períodos pagos.
  perform pg_advisory_xact_lock(hashtextextended(v_payment.user_id::text, 0));

  if v_payment.status in ('cancelled','refunded','failed') then
    raise exception 'El cobro no admite acreditación.';
  end if;

  if p_currency <> 'ARS' or abs(p_amount - v_payment.amount_ars) >= 0.01 then
    raise exception 'El importe o la moneda no coinciden.';
  end if;

  if exists (
    select 1 from public.billing_payments
    where provider_payment_id = p_provider_payment_id and id <> p_billing_id
  ) then
    raise exception 'El pago del proveedor ya fue utilizado.';
  end if;

  select greatest(coalesce(current_period_end, v_now), v_now)
    into v_start
  from public.subscriptions
  where user_id = v_payment.user_id;

  if v_start is null then v_start := v_now; end if;

  if v_payment.billing_cycle = 'annual' then
    v_end := v_start + interval '12 months';
  else
    v_end := v_start + interval '1 month';
  end if;

  update public.billing_payments
  set provider_payment_id = p_provider_payment_id,
      status = 'approved',
      paid_at = v_now,
      updated_at = v_now
  where id = p_billing_id;

  insert into public.subscriptions (
    user_id, plan_id, status, started_at, current_period_end,
    trial_ends_at, legacy_until, updated_at
  ) values (
    v_payment.user_id, v_payment.plan_id, 'active', v_now, v_end,
    null, null, v_now
  )
  on conflict (user_id) do update set
    plan_id = excluded.plan_id,
    status = 'active',
    started_at = excluded.started_at,
    current_period_end = excluded.current_period_end,
    trial_ends_at = null,
    legacy_until = null,
    updated_at = excluded.updated_at;

  return jsonb_build_object('activated', true, 'current_period_end', v_end);
end;
$$;

revoke all on function public.apply_obracontrol_payment(uuid,text,numeric,text) from public, anon, authenticated;
grant execute on function public.apply_obracontrol_payment(uuid,text,numeric,text) to service_role;

comment on table public.billing_payments is
  'Registro interno de cobros de planes ObraControl. Las escrituras se realizan exclusivamente desde Edge Functions con service_role.';
