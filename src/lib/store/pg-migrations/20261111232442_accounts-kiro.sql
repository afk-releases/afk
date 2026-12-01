-- AFK-6738. An account may be a Kiro seat's: its sessions run on kiro-cli
-- over ACP once AFK-6741 lands, and its Check calls Kiro's management API.
-- Expanding: the release before never writes the new value.
ALTER TABLE accounts DROP CONSTRAINT accounts_provider_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_provider_check
  CHECK (provider IN ('subscription', 'anthropic', 'bedrock', 'vertex', 'foundry', 'scripted', 'kiro'));
