import { useCallback, useEffect, useState } from 'react';
import { apiFetch, AUTH_CHANGED, SESSION_EXPIRED, type Me, type Permission } from './api';

/**
 * Sesión del panel: al abrir pregunta al backend quién es el usuario (la cookie es HttpOnly).
 * Si cualquier petición recibe 401, la sesión terminó y se vuelve al login.
 */
export function useAuth() {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  /** Aviso que muestra el login: sesión terminada, contraseña cambiada. */
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setMe(await apiFetch<Me>('/api/auth/me'));
    } catch {
      setMe(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onExpired = () => {
      setMe((prev) => {
        if (prev) setNotice((n) => n ?? 'Tu sesión terminó. Vuelve a entrar.');
        return null;
      });
    };
    // El servidor cortó un socket: se releen los permisos para que la navegación se ajuste.
    const onChanged = () => void refresh();
    window.addEventListener(SESSION_EXPIRED, onExpired);
    window.addEventListener(AUTH_CHANGED, onChanged);
    return () => {
      window.removeEventListener(SESSION_EXPIRED, onExpired);
      window.removeEventListener(AUTH_CHANGED, onChanged);
    };
  }, [refresh]);

  const login = async (email: string, password: string) => {
    await apiFetch('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
    setNotice(null);
    await refresh();
  };

  const logout = async () => {
    await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => undefined);
    setMe(null);
  };

  /** Cambiar la contraseña cierra todas las sesiones: se vuelve al login con un aviso claro. */
  const passwordChanged = () => {
    setNotice('Contraseña cambiada. Entra con la nueva.');
    setMe(null);
  };

  const can = (perm: Permission) => !!me?.permissions.includes(perm);

  return { me, loading, notice, login, logout, refresh, passwordChanged, can };
}

export type Auth = ReturnType<typeof useAuth>;
