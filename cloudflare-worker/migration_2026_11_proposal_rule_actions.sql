-- One-time migration for the live D1 (2026-11): what a rule proposal does
-- to the house rules when it passes (see applyProposalRuleChange in
-- relay.js), and how a tied vote's team battle went. schema.sql already
-- has these for a fresh database. Run once from cloudflare-worker/:
--   npx wrangler d1 execute mtg-pod-validator-db --remote --file=migration_2026_11_proposal_rule_actions.sql
-- Then deploy the Worker.

ALTER TABLE proposals ADD COLUMN rule_action TEXT CHECK (rule_action IN ('add', 'change', 'remove'));
ALTER TABLE proposals ADD COLUMN rule_target_id INTEGER REFERENCES house_rules(id);
ALTER TABLE proposals ADD COLUMN rule_name TEXT;
ALTER TABLE proposals ADD COLUMN tie_winner TEXT CHECK (tie_winner IN ('yes', 'no'));

-- Proposal #2 (open when this ran) predates rule actions: it adds a rule.
UPDATE proposals SET rule_action = 'add', rule_name = 'Un-sets' WHERE id = 2 AND rule_action IS NULL;
