import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/archivo';
import './styles.css';
import { useAuth, type Auth } from './auth';
import type { Permission } from './api';
import { useMonitor } from './useMonitor';
import { Monitor } from './components/Monitor';
import { Consoles, MyConsole } from './components/Consoles';
import { Simulator } from './components/Simulator';
import { Login } from './components/Login';
import { Users } from './components/Users';
import { Account } from './components/Account';

type View = 'my-console' | 'monitor' | 'agents' | 'simulator' | 'users' | 'account';

/** Secciones del panel y el permiso que pide cada una. */
const SECTIONS: Array<{ key: View; label: string; needs: Permission[] }> = [
  { key: 'my-console', label: 'Mi consola', needs: ['console:own'] },
  { key: 'monitor', label: 'Monitoreo', needs: ['monitor:view'] },
  { key: 'agents', label: 'Consolas demo', needs: ['consoles:any'] },
  { key: 'simulator', label: 'Simulador', needs: ['simulator:use'] },
  { key: 'users', label: 'Usuarios y roles', needs: ['users:manage'] },
];

function Panel({ auth }: { auth: Auth }) {
  const me = auth.me!;
  const sections = SECTIONS.filter((s) => s.needs.some(auth.can));
  const [view, setView] = useState<View>(sections[0]?.key ?? 'account');
  const data = useMonitor({ monitor: auth.can('monitor:view'), agents: auth.can('consoles:any') });

  // Si cambian los permisos y la vista actual ya no está permitida, se pasa a la primera disponible.
  useEffect(() => {
    if (view !== 'account' && !sections.some((s) => s.key === view)) setView(sections[0]?.key ?? 'account');
  }, [sections, view]);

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
          {sections.map(({ key, label }) => (
            <button key={key} aria-current={view === key ? 'page' : undefined} onClick={() => setView(key)}>{label}</button>
          ))}
        </nav>
        {auth.can('monitor:view') && (
          <p className={`live ${data.connected ? 'live-on' : 'live-off'}`} role="status">
            {data.connected ? 'Conectado en tiempo real' : 'Reconectando…'}
          </p>
        )}
        <div className="user-menu">
          <button className="user-chip" aria-current={view === 'account' ? 'page' : undefined} onClick={() => setView('account')}>
            <span className="user-name">{me.user.name}</span>
            <span className="user-role">{me.user.roleLabel}</span>
          </button>
          <button className="logout" onClick={() => void auth.logout()}>Salir</button>
        </div>
      </header>
      <main>
        {data.error && auth.can('monitor:view') && <p className="feedback feedback-bad banner" role="alert">{data.error}</p>}
        {sections.length === 0 && view !== 'account' && (
          <p className="empty">Tu rol no tiene permisos asignados todavía. Pídele a un administrador que te los dé.</p>
        )}
        {/* Las vistas se ocultan en vez de desmontarse: así las consolas siguen conectadas aunque se
            mire otra sección (desmontarlas desconectaría a los agentes). */}
        {auth.can('console:own') && <div hidden={view !== 'my-console'}><MyConsole /></div>}
        {auth.can('monitor:view') && <div hidden={view !== 'monitor'}><Monitor {...data} canSimulate={auth.can('simulator:use')} /></div>}
        {auth.can('consoles:any') && <div hidden={view !== 'agents'}><Consoles agents={data.agents} /></div>}
        {auth.can('simulator:use') && <div hidden={view !== 'simulator'}><Simulator canManageAgents={auth.can('agents:manage')} /></div>}
        {view === 'users' && auth.can('users:manage') && (
          <Users me={me} canManageAgents={auth.can('agents:manage')} canManageRoles={auth.can('roles:manage')} />
        )}
        {view === 'account' && <Account me={me} onPasswordChanged={() => void auth.refresh()} />}
      </main>
    </>
  );
}

function App() {
  const auth = useAuth();
  if (auth.loading) return <p className="splash">Cargando…</p>;
  if (!auth.me) return <Login onLogin={auth.login} expired={auth.expired} />;
  // La clave por usuario reinicia el panel (y sus sockets) al cambiar de sesión.
  return <Panel key={auth.me.user.id} auth={auth} />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
