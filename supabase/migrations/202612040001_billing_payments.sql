-- ObraControl 1.7: registro de cobros y acreditación atómica.
create table if not exists public.billing_payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete restrict,
  plan_id uuid not null references public.plans(id) on delete restrict,
  billing_cycle text not null check (billing_cycle in ('monthly','annual')),
  amount_ars numeric(12,2) not null check (amount_ars > 0),
  provider text not null default 'mercadopago' check (provider in ('mercadopago','transfer')),
  provider_preference_id text,
  provider_order_id text unique,
  checkout_url text,
  provider_payment_id text unique,
  external_reference text unique,
  status text not null default 'pending'
    check (status in ('pending','approved','rejected','cancelled','refunded','partially_refunded','failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  paid_at timestamptz
);

create index if not exists billing_payments_user_created_idx
  on public.billing_payments(user_id, created_at desc);

-- Solo puede existir un checkout de Mercado Pago pendiente por usuario.
-- Reutilizar el mismo UUID permite que los reintentos usen la misma X-Idempotency-Key.
-- El advisory lock serializa solicitudes concurrentes antes de consultar/insertar.
create unique index if not exists billing_payments_one_pending_per_user_idx
  on public.billing_payments(user_id)
  where provider = 'mercadopago' and status = 'pending';

create or replace function public.reserve_obracontrol_payment(
  p_user_id uuid,
  p_plan_id uuid,
  p_billing_cycle text,
  p_amount numeric
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_payment public.billing_payments%rowtype;
  v_plan_code text;
begin
  if p_user_id is null or p_plan_id is null or p_billing_cycle is null
     or p_billing_cycle not in ('monthly','annual')
     or p_amount is null or p_amount <= 0 then
    raise exception 'Datos de reserva inválidos.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 1));

  select code into v_plan_code
  from public.plans
  where id = p_plan_id and is_active = true;

  if v_plan_code is null or v_plan_code not in ('inicial','profesional') then
    raise exception 'El plan no está disponible para contratar.';
  end if;

  select * into v_payment
  from public.billing_payments
  where user_id = p_user_id and provider = 'mercadopago' and status = 'pending'
  order by created_at desc
  limit 1
  for update;

  if found then
    if v_payment.plan_id <> p_plan_id
       or v_payment.billing_cycle <> p_billing_cycle
       or v_payment.amount_ars <> p_amount then
      return jsonb_build_object(
        'conflict', true,
        'pending_plan_code', (select code from public.plans where id = v_payment.plan_id),
        'pending_billing_cycle', v_payment.billing_cycle
      );
    end if;
    return jsonb_build_object(
      'conflict', false, 'reused', true, 'billing_id', v_payment.id,
      'provider_order_id', v_payment.provider_order_id, 'checkout_url', v_payment.checkout_url
    );
  end if;

  insert into public.billing_payments (
    user_id, plan_id, billing_cycle, amount_ars, provider, status
  ) values (p_user_id, p_plan_id, p_billing_cycle, p_amount, 'mercadopago', 'pending')
  returning * into v_payment;

  return jsonb_build_object(
    'conflict', false, 'reused', false, 'billing_id', v_payment.id,
    'provider_order_id', null, 'checkout_url', null
  );
end;
$$;

revoke all on function public.reserve_obracontrol_payment(uuid,uuid,text,numeric)
  from public, anon, authenticated;
grant execute on function public.reserve_obracontrol_payment(uuid,uuid,text,numeric)
  to service_role;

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
  v_user_id uuid;
  v_start timestamptz;
  v_end timestamptz;
  v_now timestamptz := now();
begin
  -- Mantener el mismo orden de bloqueo que reserve_obracontrol_payment:
  -- primero advisory lock por usuario y después la fila del cobro.
  select user_id into v_user_id
  from public.billing_payments
  where id = p_billing_id;

  if not found then
    raise exception 'No existe el cobro solicitado.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_user_id::text, 1));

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

  if v_payment.status in ('rejected','cancelled','refunded','partially_refunded','failed') then
    raise exception 'El cobro no admite acreditación.';
  end if;

  -- Las cuentas legacy requieren una transición comercial explícita.
  -- No convertirlas ni borrar legacy_until por el solo hecho de recibir un pago.
  if exists (
    select 1
    from public.subscriptions
    where user_id = v_payment.user_id
      and (status = 'legacy' or legacy_until is not null)
  ) then
    raise exception 'La cuenta legacy requiere una transición autorizada antes de activar un plan pago.';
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

comment on table public.billing_payments is 'Registro interno de órdenes y pagos de suscripciones de ObraControl; solo lectura para el usuario propietario.';