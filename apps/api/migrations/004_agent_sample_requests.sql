-- Clave del intento original. Los agentes anteriores y los creados individualmente carecen de clave.
ALTER TABLE agents
  ADD COLUMN sample_owner text,
  ADD COLUMN sample_key text,
  ADD COLUMN sample_payload jsonb,
  ADD CONSTRAINT agents_sample_request_unique UNIQUE (sample_owner, sample_key);
