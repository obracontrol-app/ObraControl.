-- Índices de cobertura para las claves foráneas detectadas por el asesor.
create index budgets_user_client_idx on public.budgets(user_id, client_id);
create index payments_user_budget_idx on public.payments(user_id, budget_id);
create index billing_payments_plan_idx on public.billing_payments(plan_id);
create index subscriptions_plan_idx on public.subscriptions(plan_id);
