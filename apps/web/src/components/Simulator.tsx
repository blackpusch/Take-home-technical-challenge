import { useRef, useState, type FormEvent } from 'react';
import { ApiError, apiFetch, errorText, SECTION_LABELS } from '../api';

export interface SampleAgent {
  name: string;
  campaigns: string[];
  products: string[];
}

export const SAMPLE_AGENTS: SampleAgent[] = [
  { name: 'Ana Rivera', campaigns: ['vida'], products: ['seguro-vida'] },
  { name: 'Beto Castro', campaigns: ['vida', 'salud'], products: ['seguro-vida', 'seguro-salud'] },
  { name: 'Carla Méndez', campaigns: ['vida'], products: ['seguro-vida'] },
];

const splitTags = (value: string) => value.split(',').map((v) => v.trim()).filter(Boolean);

/** Valida el número de origen opcional con los mismos límites de la API (3 a 32 caracteres). */
export function validateOriginNumber(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length < 3 || trimmed.length > 32) {
    return 'El número de origen debe tener entre 3 y 32 caracteres (o déjalo vacío para uno aleatorio).';
  }
  return null;
}

interface Feedback {
  ok: boolean;
  text: string;
}

export function Simulator({
  canManageAgents,
  canOpenConsoles = false,
  canViewMonitor = false,
}: {
  canManageAgents: boolean;
  canOpenConsoles?: boolean;
  canViewMonitor?: boolean;
}) {
  const [campaign, setCampaign] = useState('vida');
  const [product, setProduct] = useState('seguro-vida');
  const [from, setFrom] = useState('');
  const [fromError, setFromError] = useState<string | null>(null);
  const [count, setCount] = useState(1);
  const [duplicate, setDuplicate] = useState(false);
  const [simBusy, setSimBusy] = useState(false);
  const [callFeedback, setCallFeedback] = useState<Feedback | null>(null);
  const simBusyRef = useRef(false);

  const [name, setName] = useState('');
  const [agentCampaigns, setAgentCampaigns] = useState('vida');
  const [agentProducts, setAgentProducts] = useState('seguro-vida');
  const [agentBusy, setAgentBusy] = useState(false);
  const [samplesBusy, setSamplesBusy] = useState(false);
  const [pendingSamples, setPendingSamples] = useState<Array<{ sample: SampleAgent; key: string }> | null>(null);
  const [agentFeedback, setAgentFeedback] = useState<Feedback | null>(null);
  const agentBusyRef = useRef(false);
  const samplesBusyRef = useRef(false);

  const simulate = async (e: FormEvent) => {
    e.preventDefault();
    if (simBusyRef.current) return;
    setCallFeedback(null);

    const originIssue = validateOriginNumber(from);
    if (originIssue) {
      setFromError(originIssue);
      return;
    }
    setFromError(null);

    simBusyRef.current = true;
    setSimBusy(true);
    try {
      const trimmedFrom = from.trim();
      const results = await apiFetch<Array<{ status: string }>>('/api/simulator/calls', {
        method: 'POST',
        body: JSON.stringify({
          campaign: campaign.trim(),
          product: product.trim(),
          count,
          duplicate,
          ...(trimmedFrom ? { from: trimmedFrom } : {}),
        }),
      });
      const processed = results.filter((r) => r.status === 'processed').length;
      const dup = results.filter((r) => r.status === 'duplicate').length;
      const monitorHint = canViewMonitor ? ` Míralas en ${SECTION_LABELS.monitor}.` : '';
      setCallFeedback({
        ok: true,
        text: duplicate
          ? `Se enviaron ${results.length} webhooks: ${processed} crearon llamada y ${dup} se ignoraron por duplicados.${monitorHint}`
          : `Entraron ${processed} ${processed === 1 ? 'llamada' : 'llamadas'}.${monitorHint}`,
      });
    } catch (err) {
      if (err instanceof ApiError && err.details?.some((d) => d.path?.includes('from'))) {
        setFromError('El número de origen debe tener entre 3 y 32 caracteres (o déjalo vacío para uno aleatorio).');
        setCallFeedback({ ok: false, text: 'Revisa el número de origen antes de volver a enviar.' });
      } else {
        setCallFeedback({ ok: false, text: `No se pudo simular la llamada: ${errorText(err)}` });
      }
    } finally {
      simBusyRef.current = false;
      setSimBusy(false);
    }
  };

  const createAgent = async (payload: { name: string; campaigns: string[]; products: string[] }) => {
    await apiFetch('/api/agents', { method: 'POST', body: JSON.stringify(payload) });
  };

  const submitAgent = async (e: FormEvent) => {
    e.preventDefault();
    if (agentBusyRef.current) return;
    setAgentFeedback(null);
    agentBusyRef.current = true;
    setAgentBusy(true);
    const createdName = name.trim();
    try {
      await createAgent({
        name: createdName,
        campaigns: splitTags(agentCampaigns),
        products: splitTags(agentProducts),
      });
      const nextStep = canOpenConsoles
        ? ` Abre su consola en la pestaña ${SECTION_LABELS.agents} para conectarlo.`
        : '';
      setAgentFeedback({ ok: true, text: `Agente ${createdName} creado.${nextStep}` });
      setName('');
    } catch (err) {
      setAgentFeedback({
        ok: false,
        text: `No se pudo crear el agente: ${errorText(err)}. Revisa que tenga al menos una campaña y un producto.`,
      });
    } finally {
      agentBusyRef.current = false;
      setAgentBusy(false);
    }
  };

  const createSamples = async () => {
    if (samplesBusyRef.current) return;
    setAgentFeedback(null);
    samplesBusyRef.current = true;
    setSamplesBusy(true);
    const batch = pendingSamples ?? SAMPLE_AGENTS.map(sample => ({
      sample,
      key: Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join(''),
    }));
    const alreadyCreated = SAMPLE_AGENTS.length - batch.length;
    let createdInAttempt = 0;

    try {
      for (let i = 0; i < batch.length; i++) {
        const { sample, key } = batch[i]!;
        try {
          await apiFetch(`/api/agents/samples/${key}`, { method: 'PUT', body: JSON.stringify(sample) });
          createdInAttempt++;
        } catch (err) {
          const remaining = batch.slice(i);
          const totalCreated = alreadyCreated + createdInAttempt;
          setPendingSamples(remaining);
          setAgentFeedback({
            ok: false,
            text: `Se confirmó la creación de ${totalCreated} de ${SAMPLE_AGENTS.length} agentes. Falta confirmar a ${sample.name}: ${errorText(err)}. Reintenta para crear solo los ${remaining.length} pendientes.`,
          });
          return;
        }
      }
      setPendingSamples(null);
      const nextStep = canOpenConsoles
        ? ` Abre sus consolas en la pestaña ${SECTION_LABELS.agents}.`
        : '';
      setAgentFeedback({
        ok: true,
        text: `Se crearon ${SAMPLE_AGENTS.length} agentes de ejemplo.${nextStep}`,
      });
    } finally {
      samplesBusyRef.current = false;
      setSamplesBusy(false);
    }
  };

  const samplesButtonLabel = (() => {
    if (samplesBusy) return 'Creando agentes…';
    if (pendingSamples) {
      return `Reintentar ${pendingSamples.length} ${pendingSamples.length === 1 ? 'agente pendiente' : 'agentes pendientes'}`;
    }
    return 'Crear 3 agentes de ejemplo';
  })();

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
          <label htmlFor="sim-from">
            Número de origen
            <input
              id="sim-from"
              value={from}
              aria-invalid={fromError ? 'true' : undefined}
              aria-describedby={fromError ? 'sim-from-error' : undefined}
              onChange={(e) => {
                const nextVal = e.target.value;
                setFrom(nextVal);
                if (fromError && !validateOriginNumber(nextVal)) setFromError(null);
              }}
              placeholder="Aleatorio (3 a 32 caracteres)"
            />
            {fromError && <span id="sim-from-error" className="field-error" role="alert">{fromError}</span>}
          </label>
          <label>Cantidad
            <input type="number" min={1} max={500} value={count} onChange={(e) => setCount(Number(e.target.value))} />
          </label>
        </div>
        <label className="check">
          <input type="checkbox" checked={duplicate} onChange={(e) => setDuplicate(e.target.checked)} />
          Enviar cada webhook dos veces a la vez (prueba de duplicados)
        </label>
        <button className="primary" type="submit" disabled={simBusy}>
          {simBusy
            ? 'Enviando…'
            : count === 1 ? 'Simular llamada' : `Simular ${count} llamadas`}
        </button>
        {callFeedback && (
          <p className={`feedback ${callFeedback.ok ? 'feedback-ok' : 'feedback-bad'}`} role={callFeedback.ok ? 'status' : 'alert'}>
            {callFeedback.text}
          </p>
        )}
      </form>

      {canManageAgents && (
        <form className="panel form" onSubmit={(e) => void submitAgent(e)}>
          <h2>Crear agente</h2>
          <p className="hint">Un agente recibe llamadas de las campañas y productos que tenga asignados.</p>
          <div className="fields">
            <label>Nombre<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
            <label>Campañas<input value={agentCampaigns} onChange={(e) => setAgentCampaigns(e.target.value)} placeholder="vida, salud" required /></label>
            <label>Productos<input value={agentProducts} onChange={(e) => setAgentProducts(e.target.value)} placeholder="seguro-vida" required /></label>
          </div>
          <div className="actions">
            <button className="primary" type="submit" disabled={agentBusy || samplesBusy}>
              {agentBusy ? 'Creando…' : 'Crear agente'}
            </button>
            <button type="button" disabled={samplesBusy || agentBusy} onClick={() => void createSamples()}>
              {samplesButtonLabel}
            </button>
          </div>
          {agentFeedback && (
            <p className={`feedback ${agentFeedback.ok ? 'feedback-ok' : 'feedback-bad'}`} role={agentFeedback.ok ? 'status' : 'alert'}>
              {agentFeedback.text}
            </p>
          )}
        </form>
      )}
    </div>
  );
}
