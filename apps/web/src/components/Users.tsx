import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  apiFetch, errorText, fmtDateTime, type Agent, type Me, type Permission, type PermissionInfo, type RoleRow, type UserRow,
} from '../api';

const splitTags = (value: string) => value.split(',').map((v) => v.trim()).filter(Boolean);

interface UserForm {
  name: string;
  email: string;
  password: string;
  role: string;
  /** '' sin agente, 'new' crear uno nuevo, o el id de un agente existente. */
  agent: string;
  campaigns: string;
  products: string;
}

const EMPTY: UserForm = { name: '', email: '', password: '', role: 'agent', agent: 'new', campaigns: 'vida', products: 'seguro-vida' };

/** Alta y edición de usuarios, y matriz de permisos por rol. */
export function Users({ me, canManageAgents, canManageRoles }: { me: Me; canManageAgents: boolean; canManageRoles: boolean }) {
  const [users, setUsers] = useState<UserRow[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [roles, setRoles] = useState<RoleRow[]>([]);
  const [catalog, setCatalog] = useState<PermissionInfo[]>([]);
  const [form, setForm] = useState<UserForm>(EMPTY);
  const [editing, setEditing] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [savingRole, setSavingRole] = useState<string | null>(null);
  const [unconfirmedRoles, setUnconfirmedRoles] = useState<Set<string>>(() => new Set());

  const load = useCallback(async () => {
    const [u, a, r] = await Promise.all([
      apiFetch<UserRow[]>('/api/users'),
      apiFetch<Agent[]>('/api/agents'),
      apiFetch<{ roles: RoleRow[]; permissions: PermissionInfo[] }>('/api/roles'),
    ]);
    setUsers(u);
    setAgents(a);
    setRoles(r.roles);
    setCatalog(r.permissions);
  }, []);

  const refreshList = useCallback(async (): Promise<boolean> => {
    setRefreshing(true);
    try {
      await load();
      setRefreshError(null);
      setUnconfirmedRoles(new Set());
      return true;
    } catch (err) {
      setRefreshError(`No se pudo actualizar la lista de usuarios: ${errorText(err)}`);
      return false;
    } finally {
      setRefreshing(false);
    }
  }, [load]);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  const linked = new Set(users.map((u) => u.agent_id).filter(Boolean));
  const freeAgents = agents.filter((a) => !linked.has(a.id));
  const isAdmin = me.user.role === 'admin';
  const assignable = roles.filter((r) => isAdmin || !r.locked);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setMessage(null);
    try {
      // El agente nuevo se crea junto con el usuario, en una sola transacción del backend:
      // si el usuario falla (correo repetido, por ejemplo), no queda un agente suelto.
      const agentFields = form.agent === 'new'
        ? { newAgent: { campaigns: splitTags(form.campaigns), products: splitTags(form.products) } }
        : { agentId: form.agent || null };
      await apiFetch('/api/users', {
        method: 'POST',
        body: JSON.stringify({ name: form.name, email: form.email, password: form.password, role: form.role, ...agentFields }),
      });
    } catch (err) {
      setMessage({ ok: false, text: errorText(err) });
      return;
    }
    setMessage({ ok: true, text: `Usuario ${form.email} creado. Ya puede entrar con su correo y contraseña.` });
    setForm({ ...EMPTY, agent: canManageAgents ? 'new' : '' });
    await refreshList();
  };

  const update = async (id: string, patch: Record<string, unknown>, done: string) => {
    setMessage(null);
    try {
      await apiFetch(`/api/users/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
    } catch (err) {
      setMessage({ ok: false, text: errorText(err) });
      return;
    }
    setMessage({ ok: true, text: done });
    setEditing(null);
    await refreshList();
  };

  const toggleRolePermission = async (role: RoleRow, perm: Permission) => {
    if (unconfirmedRoles.has(role.key)) return;
    const next = role.permissions.includes(perm) ? role.permissions.filter((p) => p !== perm) : [...role.permissions, perm];
    setMessage(null);
    // La matriz queda bloqueada hasta recargar: dos clics rápidos no se pisan con una lista vieja.
    setSavingRole(role.key);
    try {
      await apiFetch(`/api/roles/${role.key}/permissions`, { method: 'PUT', body: JSON.stringify({ permissions: next }) });
    } catch (err) {
      setMessage({ ok: false, text: errorText(err) });
      setSavingRole(null);
      return;
    }
    // Aplicamos el cambio confirmado en memoria y mantenemos bloqueado el rol si falla la recarga.
    setRoles((prev) => prev.map((r) => (r.key === role.key ? { ...r, permissions: next } : r)));
    try {
      const ok = await refreshList();
      if (!ok) {
        setUnconfirmedRoles((prev) => new Set(prev).add(role.key));
      }
    } finally {
      setSavingRole(null);
    }
  };

  /** Al cambiar el rol, el agente vinculado pasa a un valor que el selector realmente muestra. */
  const changeRole = (role: string) => {
    const agent = role === 'agent' ? (canManageAgents ? 'new' : freeAgents[0]?.id ?? '') : '';
    setForm({ ...form, role, agent });
  };

  const needsAgent = form.role === 'agent';

  return (
    <div className="users-view">
      {message && <p className={`feedback ${message.ok ? 'feedback-ok' : 'feedback-bad'} banner`} role={message.ok ? 'status' : 'alert'}>{message.text}</p>}
      {refreshError && (
        <p className="feedback feedback-bad banner" role="alert">
          {refreshError}{' '}
          <button type="button" disabled={refreshing} onClick={() => void refreshList()}>
            {refreshing ? 'Actualizando…' : 'Reintentar'}
          </button>
        </p>
      )}

      <section className="panel" aria-labelledby="users-title">
        <header className="panel-head"><h2 id="users-title">Usuarios</h2></header>
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>Usuario</th><th>Rol</th><th>Agente</th><th>Estado</th><th className="num">Último ingreso</th><th><span className="sr-only">Acciones</span></th></tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <UserRowView
                  key={u.id}
                  user={u}
                  self={u.id === me.user.id}
                  editing={editing === u.id}
                  roles={assignable}
                  agents={[...freeAgents, ...agents.filter((a) => a.id === u.agent_id)]}
                  readOnly={u.role === 'admin' && !isAdmin}
                  onEdit={() => setEditing(editing === u.id ? null : u.id)}
                  onSave={(patch, done) => void update(u.id, patch, done)}
                />
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <form className="panel form" onSubmit={(e) => void create(e)}>
        <h2>Nuevo usuario</h2>
        <div className="fields">
          <label>Nombre<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></label>
          <label>Correo<input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required /></label>
          <label>Contraseña inicial
            <input type="password" autoComplete="new-password" minLength={8} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required />
          </label>
          <label>Rol
            <select value={form.role} onChange={(e) => changeRole(e.target.value)}>
              {assignable.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
            </select>
          </label>
          <label>Agente vinculado
            <select value={form.agent} onChange={(e) => setForm({ ...form, agent: e.target.value })}>
              {!needsAgent && <option value="">Sin agente</option>}
              {canManageAgents && <option value="new">Crear un agente nuevo con su nombre</option>}
              {freeAgents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </label>
        </div>
        {form.agent === 'new' && (
          <div className="fields">
            <label>Campañas del agente<input value={form.campaigns} onChange={(e) => setForm({ ...form, campaigns: e.target.value })} placeholder="vida, salud" required /></label>
            <label>Productos del agente<input value={form.products} onChange={(e) => setForm({ ...form, products: e.target.value })} placeholder="seguro-vida" required /></label>
          </div>
        )}
        <p className="hint">
          {needsAgent
            ? 'Un usuario agente atiende llamadas en "Mi consola" como el agente vinculado.'
            : 'Vincular un agente es opcional: permite que este usuario también atienda llamadas.'}
        </p>
        <div className="actions"><button className="primary" type="submit">Crear usuario</button></div>
      </form>

      <section className="panel" aria-labelledby="roles-title">
        <header className="panel-head"><h2 id="roles-title">Permisos por rol</h2></header>
        <p className="hint">
          El rol Administrador tiene siempre todos los permisos y no se edita. Gestionar usuarios y cambiar permisos son
          solo del administrador: equivalen a poder darse cualquier otro permiso.
          {!canManageRoles && ' Puedes ver la matriz, pero no cambiarla.'}
        </p>
        <div className="table-wrap">
          <table className="matrix">
            <thead>
              <tr><th>Permiso</th>{roles.map((r) => <th key={r.key} className="center">{r.label}</th>)}</tr>
            </thead>
            <tbody>
              {catalog.map((p) => (
                <tr key={p.key}>
                  <td>{p.label}<span className="sub"><code>{p.key}</code></span></td>
                  {roles.map((r) => (
                    <td key={r.key} className="center">
                      <input
                        type="checkbox"
                        aria-label={`${p.label}: ${r.label}`}
                        checked={r.permissions.includes(p.key)}
                        disabled={!canManageRoles || r.locked || p.adminOnly || savingRole !== null || unconfirmedRoles.has(r.key)}
                        onChange={() => void toggleRolePermission(r, p.key)}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function UserEditRow(props: {
  user: UserRow;
  self: boolean;
  roles: RoleRow[];
  agents: Agent[];
  onSave: (patch: Record<string, unknown>, done: string) => void;
}) {
  const { user: u } = props;
  const [role, setRole] = useState(u.role);
  const [agent, setAgent] = useState(u.agent_id ?? '');
  const [password, setPassword] = useState('');

  // Si los datos vigentes del usuario cambian mientras está abierta la fila, se sincronizan y se limpia la contraseña.
  useEffect(() => {
    setRole(u.role);
    setAgent(u.agent_id ?? '');
    setPassword('');
  }, [u.id, u.role, u.agent_id]);

  return (
    <tr className="edit-row">
      <td colSpan={6}>
        <div className="edit-grid">
          <label>Rol
            <select value={role} disabled={props.self} onChange={(e) => setRole(e.target.value)}>
              {props.roles.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
            </select>
          </label>
          <label>Agente vinculado
            <select value={agent} onChange={(e) => setAgent(e.target.value)}>
              <option value="">Sin agente</option>
              {props.agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </label>
          <div className="actions">
            <button
              className="primary"
              onClick={() => props.onSave({ role, agentId: agent || null }, `Se actualizó a ${u.name}. Sus sesiones se cerraron si cambió el rol o el agente.`)}
            >Guardar</button>
          </div>
          {!props.self && (
            <>
              <label>Nueva contraseña
                <input type="password" autoComplete="new-password" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Mínimo 8 caracteres" />
              </label>
              <div className="actions">
                <button
                  disabled={password.length < 8}
                  onClick={() => {
                    const nextPassword = password;
                    setPassword('');
                    props.onSave({ password: nextPassword }, `Contraseña de ${u.name} cambiada; sus sesiones se cerraron.`);
                  }}
                >
                  Restablecer contraseña
                </button>
                <button
                  className={u.active ? 'danger' : undefined}
                  onClick={() => props.onSave({ active: !u.active }, u.active ? `${u.name} quedó desactivado y se cerraron sus sesiones.` : `${u.name} quedó activo.`)}
                >{u.active ? 'Desactivar' : 'Activar'}</button>
              </div>
            </>
          )}
        </div>
      </td>
    </tr>
  );
}

function UserRowView(props: {
  user: UserRow;
  self: boolean;
  editing: boolean;
  roles: RoleRow[];
  agents: Agent[];
  readOnly: boolean;
  onEdit: () => void;
  onSave: (patch: Record<string, unknown>, done: string) => void;
}) {
  const { user: u } = props;

  return (
    <>
      <tr className={u.active ? undefined : 'inactive'}>
        <td>{u.name}{props.self && ' (tú)'}<span className="sub">{u.email}</span></td>
        <td>{u.role_label}</td>
        <td>{u.agent_name ?? '—'}</td>
        <td>{u.active ? 'Activo' : 'Desactivado'}</td>
        <td className="num">{u.last_login_at ? fmtDateTime(u.last_login_at) : 'Nunca'}</td>
        <td className="nowrap">
          {!props.readOnly && <button className="link" onClick={props.onEdit}>{props.editing ? 'Cerrar' : 'Editar'}</button>}
        </td>
      </tr>
      {props.editing && (
        <UserEditRow
          user={u}
          self={props.self}
          roles={props.roles}
          agents={props.agents}
          onSave={props.onSave}
        />
      )}
    </>
  );
}
