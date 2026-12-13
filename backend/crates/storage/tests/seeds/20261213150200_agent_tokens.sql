-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic row for the agent-token upgrade proof: one MCP-audience grant of the company member with a token hash
-- and the issuing idempotency key. Random-looking bytes only; no real token.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO agent_grants (id, organization_id, grant_scope, membership_id, principal_id, scopes, allowed_accounts,
                          audience, token_hash, idempotency_key)
VALUES ('01900000-0000-7000-8000-0000000f2a01', '01900000-0000-7000-8000-00000000b002', 'user',
        '01900000-0000-7000-8000-00000000c002', 'agent-client-2', '{mail:metadata}',
        '{01900000-0000-7000-8000-0000000a0001}', 'mcp', decode(repeat('7c', 32), 'hex'), 'issue-1');
SELECT set_config('towhom.organization_id', '', false);
