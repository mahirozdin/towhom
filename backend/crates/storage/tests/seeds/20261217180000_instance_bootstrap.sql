-- SPDX-License-Identifier: AGPL-3.0-only
-- Upgrade seed for 20261217180000_instance_bootstrap (synthetic row only): the seed instance already has users, so
-- installing the bootstrap row adopts it as claimed without an admin (no code hash is stored).
SELECT towhom_instance_bootstrap_install('01900000-0000-7000-8000-0000000b5001', decode(repeat('04', 32), 'hex'),
                                         false, '2026-12-17 00:00:00+00');
