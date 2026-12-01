import { useState, type FormEvent } from 'react';
import { apiFetch } from '../api';

const SAMPLE_AGENTS = [
  { name: 'Ana Rivera', campaigns: ['vida'], products: ['seguro-vida'] },
  { name: 'Beto Castro', campaigns: ['vida', 'salud'], products: ['seguro-vida', 'seguro-salud'] },
  { name: 'Carla Méndez', campaigns: ['vida'], products: ['seguro-vida'] },
];

const splitTags = (value: string) => value.split(',').map((v) => v.trim()).filter(Boolean);

export function Simulator({ canManageAgents }: { canManageAgents: boolean }) {
  const [campaign, setCampaign] = useState('vida');
  const [product, setProduct] = useState('seguro-vida');
  const [from, setFrom] = useState('');
  const [count, setCount] = useState(1);
  const [duplicate, setDuplicate] = useState(false);
  const [callResult, setCallResult] = useState<string | null>(null);
  const [callError, setCallError] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [agentCampaigns, setAgentCampaigns] = useState('vida');
  const [agentProducts, setAgentProducts] = useState('seguro-vida');
  const [agentResult, setAgentResult] = useState<string | null>(null);
  const [agentError, setAgentError] = useState<string | null>(null);

  const simulate = async (e: FormEvent) => {
    e.preventDefault();
    setCallError(null);
    try {
      const results = await apiFetch<Array<{ status: string }>>('/api/simulator/calls', {
        method: 'POST',
        body: JSON.stringify({ campaign, product, count, duplicate, ...(from ? { from } : {}) }),
      });
      const processed = results.filter((r) => r.status === 'processed').length;
      const dup = results.filter((r) => r.status === 'duplicate').length;
      setCallResult(
        duplicate
          ? `Se enviaron ${results.length} webhooks: ${processed} crearon llamada y ${dup} se ignoraron por duplicados.`
          : `Entraron ${processed} ${processed === 1 ? 'llamada' : 'llamadas'}. Míralas en Monitoreo.`,
      );
    } catch (err) {
      setCallError(`No se pudo simular la llamada: ${(err as Error).message}`);
    }
  };

  const createAgent = async (payload: { name: string; campaigns: string[]; products: string[] }) => {
    await apiFetch('/api/agents', { method: 'POST', body: JSON.stringify(payload) });
  };

  const submitAgent = async (e: FormEvent) => {
    e.preventDefault();
    setAgentError(null);
    try {
      await createAgent({ name, campaigns: splitTags(agentCampaigns), products: splitTags(agentProducts) });
      setAgentResult(`Agente ${name} creado. Abre su consola en la pestaña Agentes para conectarlo.`);
      setName('');
    } catch (err) {
      setAgentError(`No se pudo crear el agente: ${(err as Error).message}. Revisa que tenga al menos una campaña y un producto.`);
    }
  };

  const createSamples = async () => {
    setAgentError(null);
    try {
      for (const a of SAMPLE_AGENTS) await createAgent(a);
      setAgentResult('Se crearon 3 agentes de ejemplo. Abre sus consolas en la pestaña Agentes.');
    } catch (err) {
      setAgentError(`No se pudieron crear los agentes: ${(err as Error).message}`);
    }
  };

  return (
    <div className="simulator">
      <form className="panel form" onSubmit={(e) => void simulate(e)}>
        <h2>Simular llamadas entrantes</h2>
        <p className="hint">
          Hace las veces del webhook del proveedor de telefonía: la llamada entra por el mismo camino que una real.
        </p>
        <div className="fields">
          <label>Campaña<input value={campaign} onChange={(e) => setCampaign(e.target.value)} required /></label>
          <label>Producto<input value={product} onChange={(e) => setProduct(e.target.value)} required /></label>
          <label>Número de origen<input value={from} onChange={(e) => setFrom(e.target.value)} placeholder="Aleatorio" /></label>
          <label>Cantidad
            <input type="number" min={1} max={500} value={count} onChange={(e) => setCount(Number(e.target.value))} />
          </label>
        </div>
        <label className="check">
          <input type="checkbox" checked={duplicate} onChange={(e) => setDuplicate(e.target.checked)} />
          Enviar cada webhook dos veces a la vez (prueba de duplicados)
        </label>
        <button className="primary" type="submit">{count === 1 ? 'Simular llamada' : `Simular ${count} llamadas`}</button>
        {callResult && <p className="feedback feedback-ok" role="status">{callResult}</p>}
        {callError && <p className="feedback feedback-bad" role="alert">{callError}</p>}
      </form>

      {canManageAgents && <form className="panel form" onSubmit={(e) => void submitAgent(e)}>
        <h2>Crear agente</h2>
        <p className="hint">Un agente recibe llamadas de las campañas y productos que tenga asignados.</p>
        <div className="fields">
          <label>Nombre<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
          <label>Campañas<input value={agentCampaigns} onChange={(e) => setAgentCampaigns(e.target.value)} placeholder="vida, salud" required /></label>
          <label>Productos<input value={agentProducts} onChange={(e) => setAgentProducts(e.target.value)} placeholder="seguro-vida" required /></label>
        </div>
        <div className="actions">
          <button className="primary" type="submit">Crear agente</button>
          <button type="button" onClick={() => void createSamples()}>Crear 3 agentes de ejemplo</button>
        </div>
        {agentResult && <p className="feedback feedback-ok" role="status">{agentResult}</p>}
        {agentError && <p className="feedback feedback-bad" role="alert">{agentError}</p>}
      </form>}
    </div>
  );
}
