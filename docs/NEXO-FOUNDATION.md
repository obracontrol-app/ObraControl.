# NEXO — Foundation & execution plan
**Working name:** NEXO (name, trademark and domain not yet cleared)  
**Status:** Discovery and architecture; no production changes authorized or performed.

## Executive decision
Build a modular business operations platform that connects customer intake, sales, quotes, jobs, collections, documents and reporting. Start with service businesses that sell through quotes and deliver work in the field. Prove willingness to pay with a narrow product before expanding to other sectors.

The product must integrate with tools businesses already use. It must not claim to replace banks, payment processors, tax authorities or accounting professionals.

## Existing asset audit (read-only)
Repository: `obracontrol-app/ObraControl.`  
Default branch: `main`  
Current source entry point: `index.html`  
Observed product version in HTML: ObraControl 1.6  
Observed modules: clients, budgets, materials, payments, dashboard totals and business profile settings.  
Observed stack: static HTML, Tailwind CDN, jsPDF CDN, Supabase JS v2 imported from esm.sh.  
Observed data project is configured in the client with a Supabase project URL and publishable key. The publishable key is intended for client use, but access safety depends on correctly configured RLS and policies.  
Business profile and logo are stored in browser localStorage, so they are not yet synchronized across devices.  
No `package.json`, framework app structure or Supabase migration directory was found at the repository root during this limited inspection.

This is a source-level audit only. It does not prove production behavior, database policy correctness, backup status, or payment integration status.

## Product thesis
NEXO should become a reliable operations layer for small and medium service businesses:
1. Capture leads from web forms and messaging channels.
2. Convert leads into customers, quotes and orders.
3. Schedule and track work.
4. Record collections and outstanding balances.
5. Automate reminders and follow-ups within user-approved rules.
6. Provide a clear operating and cash-flow dashboard.
7. Keep an auditable history and allow customers to export their data.

## Initial customer segment
Start with contractors and field-service businesses (construction, maintenance, installation and repair). They commonly manage leads, estimates, jobs, materials and staged payments. Validate this segment before broadening.

## MVP scope
### Must ship
- Organization/workspace model and invitation flow.
- Roles and permissions (owner, manager, operator, read-only).
- Customer records and interaction history.
- Lead pipeline with explicit status.
- Quotes with version history, approval and PDF export.
- Jobs/tasks with status, dates and responsible person.
- Collections ledger and outstanding balances (recordkeeping only; no custody of funds).
- Activity/audit log.
- Export of customer and business data.
- Basic dashboard and email notifications.
- Tenant-isolation tests and automated backups before onboarding paying customers.

### Defer until validated
- WhatsApp automation and official API integration.
- Payment subscription billing and payment-provider integrations.
- Tax invoicing integration with ARCA.
- AI actions that write or send information externally.
- Multi-country tax/payment support.
- Inventory, payroll, accounting and marketplace features.

## Architecture principles
- Multi-tenant from day one: every business-owned record is scoped to an organization.
- Enforce tenant isolation in the database with RLS; never rely only on frontend filters.
- Separate authentication identity from organization membership and roles.
- Keep privileged keys and provider secrets server-side only.
- Use idempotent webhook processing and verify provider signatures.
- Record every automated action, its source, outcome and actor.
- AI proposes actions first. External messages, financial actions, deletion and irreversible changes require explicit configured authorization and an audit record.
- Provide export and deletion workflows subject to legal retention requirements.
- Version APIs, database migrations and dependencies; test before production rollout.

## Safe migration strategy
ObraControl is a working asset and may contain real customer data. Do not rename, overwrite, drop or migrate its production tables as part of the NEXO experiment.
1. Keep `main` and the current production deployment unchanged.
2. Develop NEXO work on a separate branch and isolated preview environment.
3. Create a separate Supabase development/staging project for NEXO.
4. Design and review schema migrations before applying them.
5. Test organization isolation using two or more test organizations.
6. Only migrate or import existing ObraControl data after an explicit owner-approved migration plan and verified backup/restore test.

## Business model hypotheses
Test three subscription tiers rather than treating prices as settled:
- Starter: core customer, quote and job workflows.
- Professional: automation, team roles and integrations.
- Business: multiple teams, advanced permissions, reporting and onboarding.
Pricing must be tested with real buyers and adjusted for support, infrastructure, messaging, AI, payment fees, taxes and churn.

## Validation gates
Gate 1 — Problem evidence: interview at least 15 target businesses; document current workflow, cost of failure and existing tools.  
Gate 2 — Willingness to pay: obtain at least 5 pilot commitments, ideally paid, before building expensive integrations.  
Gate 3 — MVP reliability: run 3–5 pilot businesses with no cross-tenant data exposure and tested backups.  
Gate 4 — Retention: confirm repeated weekly usage and measurable time saved or leads recovered.  
Gate 5 — Scale: only then invest in acquisition and broader integrations.

## First 30-day execution sequence
- Days 1–3: complete repository, deployment and database security audit; confirm what is live and what is test-only.
- Days 4–7: interview target businesses and map their lead-to-cash workflow.
- Week 2: produce clickable workflow prototype and schema proposal; review with pilot users.
- Week 3: implement organization model and core workflow in isolated staging.
- Week 4: test with pilot users, measure activation, repeat usage and willingness to pay.

Timelines are planning targets, not guarantees; external access and customer availability may change them.

## Approval boundaries
No paid services, advertising, domain purchases, legal filings, production database changes, production deployments, customer outreach, or financial transactions are authorized by this plan. Obtain owner approval for each category before execution.

## Current next actions
1. Confirm ownership and production/staging boundaries for the existing Supabase and Vercel projects.
2. Review the complete source and current RLS policies.
3. Confirm the intended initial customer segment through interviews.
4. Prepare a proposed NEXO schema and test plan without applying it to production.


## Environment and deployment observations (2026-12-19)
- GitHub repository is accessible with owner-level permissions; a separate `nexo-foundation` branch now contains this plan.
- Vercel project `obracontrol` exists and reports a latest deployment with READY state. Project-level SSO protection is enabled for all deployments except custom domains. The production URL and public access path need a deliberate smoke test; do not change protection settings without approval.
- Supabase project `ObraControl` reports `INACTIVE`. Do not assume its data is gone; do not attempt to resume it without owner approval.
- Supabase project `ObraControl-Pruebas` reports `ACTIVE_HEALTHY` in the project listing, but database inspection returned a hibernated-project response. Further inspection may wake the project and potentially consume resources, so obtain approval before making a wake-triggering request.
- No Supabase schema, policy, project state, Vercel setting or production deployment was changed during this audit.
