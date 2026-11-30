-- Red de seguridad: un agente tiene como máximo una oferta pendiente ("una oferta a la vez").
-- El despacho ya lo respeta, pero dos despachos simultáneos podían colarse con SKIP LOCKED
-- si uno confirmaba justo antes de que el otro leyera la fila. Ver Engine.dispatch.

-- Si ya hubiera duplicados, se conserva la oferta más antigua de cada agente.
UPDATE call_offers o SET status = 'cancelled'
  WHERE o.status = 'offered'
    AND EXISTS (SELECT 1 FROM call_offers p
                 WHERE p.agent_id = o.agent_id AND p.status = 'offered'
                   AND (p.offered_at, p.call_id) < (o.offered_at, o.call_id));

DROP INDEX IF EXISTS call_offers_pending_by_agent_idx;
CREATE UNIQUE INDEX one_pending_offer_per_agent ON call_offers (agent_id) WHERE status = 'offered';
