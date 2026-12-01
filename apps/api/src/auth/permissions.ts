/** Catálogo de permisos. Los roles y su asignación viven en la base (roles, role_permissions). */
export const PERMISSIONS = {
  'monitor:view': 'Ver el monitoreo: llamadas, agentes, métricas y eventos',
  'simulator:use': 'Usar el simulador de llamadas',
  'agents:manage': 'Crear y editar agentes',
  'consoles:any': 'Abrir la consola de cualquier agente (demo)',
  'console:own': 'Atender llamadas en su propia consola de agente',
  'users:manage': 'Crear, editar y desactivar usuarios',
  'roles:manage': 'Cambiar los permisos de los roles',
} as const;

export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

/**
 * Permisos que solo tiene el rol bloqueado (admin) y no se pueden asignar a otro rol, porque
 * equivalen a ser admin: quien cambia permisos podría darse cualquier otro, y quien gestiona
 * usuarios podría cambiarle la contraseña a otro usuario y entrar como él.
 */
export const ADMIN_ONLY: readonly Permission[] = ['roles:manage', 'users:manage'];

export const isPermission = (value: string): value is Permission => value in PERMISSIONS;

/** Quién hace la petición: un usuario con sesión o una integración con la API key (sistema). */
export type Principal =
  | { kind: 'system'; permissions: ReadonlySet<Permission> }
  | { kind: 'user'; user: SessionUser; sessionId: string; permissions: ReadonlySet<Permission> };

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: string;
  roleLabel: string;
  roleLocked: boolean;
  agentId: string | null;
}

export const SYSTEM: Principal = { kind: 'system', permissions: new Set(ALL_PERMISSIONS) };

export const can = (p: Principal | undefined, perm: Permission) => !!p && p.permissions.has(perm);
