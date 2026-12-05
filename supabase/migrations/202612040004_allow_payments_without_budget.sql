-- El formulario admite registrar cobros sin asociarlos a un presupuesto.
-- Mantener la FK compuesta cuando budget_id tenga valor.
alter table public.payments alter column budget_id drop not null;
