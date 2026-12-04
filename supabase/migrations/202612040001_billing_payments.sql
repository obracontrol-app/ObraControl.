-- ObraControl 1.7: registro de cobros de suscripciones.
-- Las escrituras quedan reservadas al backend (service_role); el usuario solo consulta sus pagos.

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
  on public.billing_payments
  for select
  to authenticated
  using (auth.uid() = user_id);

revoke all on public.billing_payments from anon, authenticated;
grant select on public.billing_payments to authenticated;

comment on table public.billing_payments is
  'Registro interno de cobros de planes ObraControl. Las escrituras se realizan exclusivamente desde Edge Functions con service_role.';
