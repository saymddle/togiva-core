-- 0014_demo_register: a stand-in register for organizations whose real POS is
-- not connected yet.
--
-- The demo register records sales exactly where a real POS adapter would
-- (pos_transactions / pos_transaction_items, provider 'demo'), so linking an
-- order at the counter, awarding points, refunds and reversals all run through
-- the same pipeline they will use with Clover. It is switched on per
-- organization by an active 'demo' pos_connection and turned off by revoking
-- it. Sales are entered by store staff through the API; nothing here talks to
-- an outside system.

insert into togiva.pos_providers (code, name, status, capabilities) values
  ('demo', 'Demo register', 'development_only', '{"customer_attach": false, "order_reference": true, "recent_transactions": true, "demo": true}'::jsonb)
on conflict (code) do nothing;

-- One demo connection per organization at most.
create unique index pos_connections_one_demo on togiva.pos_connections (organization_id) where provider_code = 'demo';
