import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/archivo';
import './styles.css';
import { useMonitor } from './useMonitor';
import { Monitor } from './components/Monitor';
import { Consoles } from './components/Consoles';
import { Simulator } from './components/Simulator';

type View = 'monitor' | 'agents' | 'simulator';

function App() {
  const [view, setView] = useState<View>('monitor');
  const data = useMonitor();
  return (
    <>
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <div>
            <p className="brand-name">Ecomfy</p>
            <p className="brand-sub">Distribución de llamadas en vivo</p>
          </div>
        </div>
        <nav aria-label="Secciones">
          {([
            ['monitor', 'Monitoreo'],
            ['agents', 'Agentes'],
            ['simulator', 'Simulador'],
          ] as const).map(([key, label]) => (
            <button key={key} aria-current={view === key ? 'page' : undefined} onClick={() => setView(key)}>{label}</button>
          ))}
        </nav>
        <p className={`live ${data.connected ? 'live-on' : 'live-off'}`} role="status">
          {data.connected ? 'Conectado en tiempo real' : 'Reconectando…'}
        </p>
      </header>
      <main>
        {data.error && <p className="feedback feedback-bad banner" role="alert">{data.error}</p>}
        {/* Las vistas se ocultan en vez de desmontarse: así las consolas de agentes siguen
            conectadas aunque se mire el monitor (desmontarlas desconectaría a los agentes). */}
        <div hidden={view !== 'monitor'}><Monitor {...data} /></div>
        <div hidden={view !== 'agents'}><Consoles agents={data.agents} /></div>
        <div hidden={view !== 'simulator'}><Simulator /></div>
      </main>
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
