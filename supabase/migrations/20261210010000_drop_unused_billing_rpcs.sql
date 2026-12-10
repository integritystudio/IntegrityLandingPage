-- Drop update_org_billing and replace_entitlements.
--
-- Nothing ever called either one. They were written on production by hand for the design
-- in docs/research/subscription-updates.md; the stripe-webhook Worker that shipped updates
-- organizations directly with the service role, and entitlements are derived from the plans
-- row (workers/lib/entitlements.ts), not rebuilt per org. 20261209020000 recorded their
-- definitions and closed them to every role but service_role; that migration still creates
-- them on a replay, and this one removes them again.
--
-- Both ran as their owner with no search_path set, which is reason enough not to keep an
-- unused pair around. The four vault_* functions stay.
--
-- Checked on dev and production before applying (2026-12-10): no view, policy, trigger or
-- function depends on either, and public.entitlements holds no rows.

drop function if exists public.update_org_billing(uuid, text, text, boolean);
drop function if exists public.replace_entitlements(uuid, jsonb);
