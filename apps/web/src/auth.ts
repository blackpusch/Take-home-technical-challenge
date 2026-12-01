import { useCallback, useEffect, useState } from 'react';
import { apiFetch, SESSION_EXPIRED, type Me, type Permission } from './api';

/**
 * Sesión del panel: al abrir pregunta al backend quién es el usuario (la cookie es HttpOnly).
 * Si cualquier petición recibe 401, la sesión terminó y se vuelve al login.
 */
export function useAuth() {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [expired, setExpired] = useState(false);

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
        if (prev) setExpired(true);
        return null;
      });
    };
    window.addEventListener(SESSION_EXPIRED, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED, onExpired);
  }, [refresh]);

  const login = async (email: string, password: string) => {
    await apiFetch('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
    setExpired(false);
    await refresh();
  };

  const logout = async () => {
    await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => undefined);
    setMe(null);
  };

  const can = (perm: Permission) => !!me?.permissions.includes(perm);

  return { me, loading, expired, login, logout, refresh, can };
}

export type Auth = ReturnType<typeof useAuth>;
