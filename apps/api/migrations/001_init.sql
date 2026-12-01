-- Esquema inicial. Ver docs/DESIGN.md para el significado de cada estado.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE agents (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name              text NOT NULL,
  status            text NOT NULL DEFAULT 'offline'
                    CHECK (status IN ('available', 'busy', 'offline')),
  campaigns         text[] NOT NULL DEFAULT '{}',
  products          text[] NOT NULL DEFAULT '{}',
  token_hash        text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  status_changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE calls (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider            text NOT NULL,
  provider_call_id    text NOT NULL,
  from_number         text NOT NULL,
  campaign            text NOT NULL,
  product             text NOT NULL,
  status              text NOT NULL
                      CHECK (status IN ('received', 'queued', 'ringing', 'assigned', 'connected',
                                        'completed', 'no_answer', 'no_agents', 'abandoned', 'failed')),
  winner_agent_id     uuid REFERENCES agents(id),
  provider_created_at timestamptz,
  received_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  queued_at           timestamptz,
  queue_deadline      timestamptz,
  ringing_at          timestamptz,
  ring_deadline       timestamptz,
  assigned_at         timestamptz,
  connected_at        timestamptz,
  ended_at            timestamptz,
  end_reason          text,
  -- Idempotencia: el proveedor nunca puede crear dos llamadas con el mismo ID suyo.
  CONSTRAINT calls_provider_call_unique UNIQUE (provider, provider_call_id)
);

CREATE INDEX calls_status_idx ON calls (status);
CREATE INDEX calls_received_at_idx ON calls (received_at DESC);
CREATE INDEX calls_ringing_deadline_idx ON calls (ring_deadline) WHERE status = 'ringing';
CREATE INDEX calls_queued_idx ON calls (received_at) WHERE status = 'queued';
-- Red de seguridad: un agente no puede tener dos llamadas activas.
CREATE UNIQUE INDEX one_active_call_per_agent ON calls (winner_agent_id)
  WHERE status IN ('assigned', 'connected');

CREATE TABLE call_offers (
  call_id      uuid NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  agent_id     uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  status       text NOT NULL DEFAULT 'offered'
               CHECK (status IN ('offered', 'accepted', 'rejected', 'cancelled', 'expired', 'lost')),
  offered_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivered_at timestamptz,
  responded_at timestamptz,
  PRIMARY KEY (call_id, agent_id)
);

-- Red de seguridad: como máximo un ganador por llamada.
CREATE UNIQUE INDEX one_winner_per_call ON call_offers (call_id) WHERE status = 'accepted';
CREATE INDEX call_offers_pending_by_agent_idx ON call_offers (agent_id) WHERE status = 'offered';

CREATE TABLE call_events (
  id       bigserial PRIMARY KEY,
  call_id  uuid REFERENCES calls(id) ON DELETE CASCADE,
  agent_id uuid,
  type     text NOT NULL,
  payload  jsonb NOT NULL DEFAULT '{}'::jsonb,
  at       timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX call_events_call_idx ON call_events (call_id, id);
CREATE INDEX call_events_type_at_idx ON call_events (type, at);

-- Registro de webhooks procesados: idempotencia por ID de evento (ver docs/ARCHITECTURE.md).
CREATE TABLE webhook_events (
  provider    text NOT NULL,
  event_id    text NOT NULL,
  type        text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (provider, event_id)
);
