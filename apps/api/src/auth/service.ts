import { createHash, randomBytes } from 'node:crypto';
import { AGENT_COLUMNS, hashToken as hashAgentToken } from '../domain/agents.js';
import type { AgentRow } from '../domain/types.js';
import { withTx, type Db } from '../db/pool.js';
import type { Bus } from '../domain/bus.js';
import { DUMMY_HASH, hashPassword, verifyPassword } from './passwords.js';
import {
  ADMIN_ONLY, ALL_PERMISSIONS, isPermission, PERMISSIONS, type Permission, type Principal, type SessionUser,
} from './permissions.js';

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  role_label: string;
  agent_id: string | null;
  agent_name: string | null;
  active: boolean;
  created_at: Date;
  last_login_at: Date | null;
}

const USER_SELECT = `
  SELECT u.id, u.email, u.name, u.role, r.label AS role_label, u.agent_id, a.name AS agent_name,
         u.active, u.created_at, u.last_login_at
    FROM users u JOIN roles r ON r.key = u.role LEFT JOIN agents a ON a.id = u.agent_id`;

/** Error de negocio con un código estable que la ruta traduce a un estado HTTP. */
export class AuthError extends Error {
  constructor(public code: string, public status: number) {
    super(code);
  }
}

export interface UserInput {
  email?: string;
  name?: string;
  password?: string;
  role?: string;
  /** null desvincula; undefined no cambia. */
  agentId?: string | null;
  /** Crea un agente nuevo con el nombre del usuario y lo vincula, en la misma transacción. */
  newAgent?: { campaigns: string[]; products: string[] };
  active?: boolean;
}

/**
 * Usuarios, sesiones y permisos por rol.
 *
 * Reglas que evitan escaladas y bloqueos (ver docs/ARCHITECTURE.md, "Autenticación y permisos"):
 * - El rol admin está bloqueado: tiene todos los permisos y no se edita.
 * - Solo un admin crea, edita o asigna el rol admin.
 * - Siempre queda al menos un admin activo, y nadie se desactiva ni se cambia el rol a sí mismo.
 * - Desactivar, cambiar el rol o la contraseña de un usuario cierra todas sus sesiones.
 */
export class AuthService {
  constructor(private db: Db, private bus: Bus, private sessionTtlMs: number) {}

  // ------------------------------------------------------------------ sesiones

  /** Devuelve el token de sesión (va en la cookie) o null si las credenciales no sirven. */
  async login(email: string, password: string): Promise<{ token: string; user: SessionUser } | null> {
    const { rows } = await this.db.query<{ id: string; password_hash: string; active: boolean }>(
      'SELECT id, password_hash, active FROM users WHERE lower(email) = lower($1)', [email]);
    const row = rows[0];
    // Se verifica siempre, también si el correo no existe: el tiempo de respuesta no revela qué correos hay.
    const ok = await verifyPassword(password, row?.password_hash ?? (await DUMMY_HASH));
    if (!row || !ok || !row.active) return null;

    const token = randomBytes(32).toString('base64url');
    await this.db.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at)
       VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3::float8 / 1000))`,
      [hashToken(token), row.id, this.sessionTtlMs]);
    await this.db.query('UPDATE users SET last_login_at = clock_timestamp() WHERE id = $1', [row.id]);
    // Limpieza oportunista de sesiones vencidas.
    await this.db.query('DELETE FROM sessions WHERE expires_at < clock_timestamp()');
    const principal = await this.principalForToken(token);
    return principal?.kind === 'user' ? { token, user: principal.user } : null;
  }

  /** Cierra esta sesión y corta sus sockets (las demás sesiones del usuario siguen). */
  async logout(token: string): Promise<void> {
    const sessionId = hashToken(token);
    await this.db.query('DELETE FROM sessions WHERE token_hash = $1', [sessionId]);
    this.bus.emit('session.revoked', { sessionId });
  }

  /** De las sesiones indicadas, las que siguen vigentes (el gateway corta los sockets de las demás). */
  async validSessions(sessionIds: string[]): Promise<Set<string>> {
    if (!sessionIds.length) return new Set();
    const { rows } = await this.db.query<{ token_hash: string }>(
      `SELECT s.token_hash FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ANY($1) AND s.expires_at > clock_timestamp() AND u.active`, [sessionIds]);
    return new Set(rows.map((r) => r.token_hash));
  }

  /** Resuelve el token de la cookie en un usuario con sus permisos, o null si no hay sesión válida. */
  async principalForToken(token: string): Promise<Principal | null> {
    const { rows } = await this.db.query<{
      id: string; email: string; name: string; role: string; role_label: string; locked: boolean;
      agent_id: string | null; permissions: string[];
    }>(
      `SELECT u.id, u.email, u.name, u.role, r.label AS role_label, r.locked, u.agent_id,
              array_remove(array_agg(rp.permission), NULL) AS permissions
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         JOIN roles r ON r.key = u.role
         LEFT JOIN role_permissions rp ON rp.role = u.role
        WHERE s.token_hash = $1 AND s.expires_at > clock_timestamp() AND u.active
        GROUP BY u.id, r.label, r.locked`,
      [hashToken(token)]);
    const r = rows[0];
    if (!r) return null;
    const permissions = new Set<Permission>(r.locked ? ALL_PERMISSIONS : r.permissions.filter(isPermission));
    // Sin agente vinculado no hay consola propia que usar, aunque el rol tenga el permiso.
    if (!r.agent_id) permissions.delete('console:own');
    return {
      kind: 'user',
      user: { id: r.id, email: r.email, name: r.name, role: r.role, roleLabel: r.role_label, roleLocked: r.locked, agentId: r.agent_id },
      sessionId: hashToken(token),
      permissions,
    };
  }

  /** Cierra todas las sesiones de un usuario y avisa al gateway para cortar sus sockets. */
  private async revokeSessions(userId: string): Promise<void> {
    await this.db.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
    this.bus.emit('user.sessions_revoked', { userId });
  }

  async changeOwnPassword(userId: string, current: string, next: string): Promise<void> {
    const { rows } = await this.db.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [userId]);
    if (!rows[0] || !(await verifyPassword(current, rows[0].password_hash))) throw new AuthError('wrong_password', 400);
    await this.db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, await hashPassword(next)]);
    await this.revokeSessions(userId);
  }

  // ------------------------------------------------------------------ usuarios

  /** Crea el primer administrador si la base no tiene usuarios. */
  async bootstrapAdmin(email: string, password: string): Promise<boolean> {
    const hash = await hashPassword(password);
    // Lock de la transacción: si arrancan varias instancias a la vez, solo una crea el admin.
    return withTx(this.db, async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('ecomfy:bootstrap-admin'))");
      const { rows } = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM users');
      if (rows[0]!.n > 0) return false;
      await tx.query(`INSERT INTO users (email, name, password_hash, role) VALUES ($1, 'Administrador', $2, 'admin')`, [email, hash]);
      return true;
    });
  }

  async listUsers(): Promise<UserRow[]> {
    const { rows } = await this.db.query<UserRow>(`${USER_SELECT} ORDER BY u.name`);
    return rows;
  }

  async getUser(id: string): Promise<UserRow | null> {
    const { rows } = await this.db.query<UserRow>(`${USER_SELECT} WHERE u.id = $1`, [id]);
    return rows[0] ?? null;
  }

  async createUser(actor: Principal, input: Required<Pick<UserInput, 'email' | 'name' | 'password' | 'role'>> & UserInput): Promise<UserRow> {
    await this.assertRoleExists(input.role);
    this.assertCanAssignRole(actor, input.role);
    if (input.newAgent && input.agentId) throw new AuthError('invalid_request', 400);
    if (input.role === 'agent' && !input.agentId && !input.newAgent) throw new AuthError('agent_required', 400);
    const passwordHash = await hashPassword(input.password);
    try {
      // Una sola transacción: si el usuario no se puede crear (correo repetido, por ejemplo),
      // tampoco queda creado el agente nuevo.
      const { userId, agent } = await withTx(this.db, async (tx) => {
        let agent: AgentRow | undefined;
        if (input.newAgent) {
          // El agente lo atiende su usuario con su sesión: su token nunca se entrega.
          const r = await tx.query<AgentRow>(
            `INSERT INTO agents (name, campaigns, products, token_hash) VALUES ($1, $2, $3, $4) RETURNING ${AGENT_COLUMNS}`,
            [input.name, input.newAgent.campaigns, input.newAgent.products, hashAgentToken(randomBytes(24).toString('base64url'))]);
          agent = r.rows[0]!;
        }
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO users (email, name, password_hash, role, agent_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [input.email, input.name, passwordHash, input.role, agent?.id ?? input.agentId ?? null]);
        return { userId: rows[0]!.id, agent };
      });
      if (agent) this.bus.emit('agent.updated', { agent });
      return (await this.getUser(userId))!;
    } catch (err) {
      throw err instanceof AuthError ? err : this.translateUniqueViolation(err);
    }
  }

  async updateUser(actor: Principal, id: string, input: UserInput): Promise<UserRow> {
    const self = actor.kind === 'user' && actor.user.id === id;
    // La propia contraseña se cambia con la actual (/api/auth/password): una sesión robada no basta.
    if (self && input.password) throw new AuthError('use_change_password', 400);
    if (self && input.active === false) throw new AuthError('cannot_deactivate_self', 400);
    if (input.role !== undefined) await this.assertRoleExists(input.role);
    const passwordHash = input.password ? await hashPassword(input.password) : null;

    let changed: { revoke: boolean } = { revoke: false };
    try {
      changed = await withTx(this.db, async (tx) => {
        // El usuario se bloquea y se relee aquí: dos ediciones simultáneas no se pisan con datos viejos.
        const { rows } = await tx.query<{ role: string; agent_id: string | null; active: boolean }>(
          'SELECT role, agent_id, active FROM users WHERE id = $1 FOR UPDATE', [id]);
        const target = rows[0];
        if (!target) throw new AuthError('user_not_found', 404);
        if (target.role === 'admin' && !this.isAdmin(actor)) throw new AuthError('admin_only', 403);
        const nextRole = input.role ?? target.role;
        if (nextRole !== target.role) {
          if (self) throw new AuthError('cannot_change_own_role', 400);
          this.assertCanAssignRole(actor, nextRole);
        }
        const nextAgent = input.agentId === undefined ? target.agent_id : input.agentId;
        // Solo se exige el agente si cambia el rol o el vínculo: desactivar a un usuario siempre se puede.
        if (nextRole === 'agent' && !nextAgent && (nextRole !== target.role || input.agentId !== undefined)) {
          throw new AuthError('agent_required', 400);
        }
        const losesAdmin = target.role === 'admin' && target.active && (nextRole !== 'admin' || input.active === false);
        if (losesAdmin) {
          // Bloquea a los admins activos para que dos cambios simultáneos no dejen el sistema sin ninguno.
          const admins = await tx.query<{ id: string }>("SELECT id FROM users WHERE role = 'admin' AND active FOR UPDATE");
          if (admins.rows.filter((r) => r.id !== id).length === 0) throw new AuthError('last_admin', 400);
        }
        await tx.query(
          `UPDATE users SET email = COALESCE($2, email), name = COALESCE($3, name),
                  password_hash = COALESCE($4, password_hash), role = $5, agent_id = $6,
                  active = COALESCE($7, active)
            WHERE id = $1`,
          [id, input.email ?? null, input.name ?? null, passwordHash, nextRole, nextAgent, input.active ?? null]);
        return { revoke: input.active === false || nextRole !== target.role || !!passwordHash || nextAgent !== target.agent_id };
      });
    } catch (err) {
      throw err instanceof AuthError ? err : this.translateUniqueViolation(err);
    }
    if (changed.revoke) await this.revokeSessions(id);
    return (await this.getUser(id))!;
  }

  /** Un agente vinculado a un usuario lo atiende ese usuario: no se abre como consola demo. */
  async agentHasUser(agentId: string): Promise<boolean> {
    const { rowCount } = await this.db.query('SELECT 1 FROM users WHERE agent_id = $1', [agentId]);
    return !!rowCount;
  }

  // ------------------------------------------------------------------ roles

  async listRoles(): Promise<Array<{ key: string; label: string; locked: boolean; permissions: Permission[] }>> {
    const { rows } = await this.db.query<{ key: string; label: string; locked: boolean; permissions: string[] }>(
      `SELECT r.key, r.label, r.locked, array_remove(array_agg(rp.permission ORDER BY rp.permission), NULL) AS permissions
         FROM roles r LEFT JOIN role_permissions rp ON rp.role = r.key
        GROUP BY r.key ORDER BY r.locked DESC, r.key`);
    return rows.map((r) => ({ ...r, permissions: r.locked ? [...ALL_PERMISSIONS] : r.permissions.filter(isPermission) }));
  }

  catalog() {
    return Object.entries(PERMISSIONS).map(([key, label]) => ({ key, label, adminOnly: ADMIN_ONLY.includes(key as Permission) }));
  }

  async setRolePermissions(role: string, permissions: Permission[]): Promise<void> {
    const { rows } = await this.db.query<{ locked: boolean }>('SELECT locked FROM roles WHERE key = $1', [role]);
    if (!rows[0]) throw new AuthError('role_not_found', 404);
    if (rows[0].locked) throw new AuthError('role_locked', 400);
    if (permissions.some((p) => ADMIN_ONLY.includes(p))) throw new AuthError('permission_admin_only', 400);
    const unique = [...new Set(permissions)];
    await withTx(this.db, async (tx) => {
      await tx.query('DELETE FROM role_permissions WHERE role = $1', [role]);
      if (unique.length) await tx.query('INSERT INTO role_permissions (role, permission) SELECT $1, unnest($2::text[])', [role, unique]);
    });
    // Los sockets abiertos con el rol se reconectan y se vuelven a autorizar con los permisos nuevos.
    this.bus.emit('role.updated', { role });
  }

  // ------------------------------------------------------------------ auxiliares

  private isAdmin(actor: Principal) {
    return actor.kind === 'system' || actor.user.roleLocked;
  }

  private assertCanAssignRole(actor: Principal, role: string) {
    if (role === 'admin' && !this.isAdmin(actor)) throw new AuthError('admin_only', 403);
  }

  private async assertRoleExists(role: string) {
    const { rowCount } = await this.db.query('SELECT 1 FROM roles WHERE key = $1', [role]);
    if (!rowCount) throw new AuthError('role_not_found', 400);
  }

  private translateUniqueViolation(err: unknown): Error {
    const e = err as { code?: string; constraint?: string };
    if (e.code === '23505' && e.constraint === 'users_email_unique') return new AuthError('email_taken', 409);
    if (e.code === '23505' && e.constraint === 'users_agent_id_key') return new AuthError('agent_already_linked', 409);
    if (e.code === '23503') return new AuthError('agent_not_found', 400);
    return err as Error;
  }
}
