-- Optimizar evaluación de auth.uid() en políticas RLS (una evaluación por sentencia).
drop policy if exists clients_owner on public.clients;
create policy clients_owner on public.clients
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists budgets_owner on public.budgets;
create policy budgets_owner on public.budgets
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check (
    (select auth.uid()) = user_id
    and (client_id is null or exists (
      select 1 from public.clients c
      where c.id = budgets.client_id and c.user_id = (select auth.uid())
    ))
  );

drop policy if exists materials_owner on public.materials;
create policy materials_owner on public.materials
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists payments_owner on public.payments;
create policy payments_owner on public.payments
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check (
    (select auth.uid()) = user_id
    and (budget_id is null or exists (
      select 1 from public.budgets b
      where b.id = payments.budget_id and b.user_id = (select auth.uid())
    ))
  );

drop policy if exists subscriptions_read_own on public.subscriptions;
create policy subscriptions_read_own on public.subscriptions
  for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists billing_payments_select_own on public.billing_payments;
create policy billing_payments_select_own on public.billing_payments
  for select to authenticated
  using ((select auth.uid()) = user_id);
