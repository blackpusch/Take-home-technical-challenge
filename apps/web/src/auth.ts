import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiError, apiFetch, AUTH_CHANGED, bumpSessionEpoch, getSessionEpoch, isValidMe, SESSION_EXPIRED,
  type Me, type Permission,
} from './api';

/**
 * Sesión del panel: al abrir pregunta al backend quién es el usuario (la cookie es HttpOnly).
 * Si cualquier petición de la sesión vigente recibe 401, la sesión terminó y se vuelve al login.
 * Un fallo temporal (5xx/red/respuesta inválida) conserva la sesión confirmada y ofrece Reintentar.
 */
export function useAuth() {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  /** Aviso que muestra el login: sesión terminada, contraseña cambiada. */
  const [notice, setNotice] = useState<string | null>(null);
  /** Error temporal al verificar identidad (503/red/HTML): recuperable con Reintentar sin reingresar credenciales. */
  const [authError, setAuthError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  /** Secuencia monotónica: invalida respuestas antiguas de /api/auth/me tras logout, login o cambio de sesión. */
  const authSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++authSeqRef.current;
    setVerifying(true);
    try {
      const data = await apiFetch<unknown>('/api/auth/me');
      if (seq !== authSeqRef.current) return;
      if (!isValidMe(data)) {
        throw new ApiError('invalid_response', 200);
      }
      setMe(data);
      setAuthError(null);
    } catch (err) {
      if (seq !== authSeqRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        setMe(null);
        setAuthError(null);
      } else {
        setAuthError('No se pudo verificar tu sesión por un problema temporal del servidor. Puedes reintentar.');
      }
    } finally {
      if (seq === authSeqRef.current) {
        setLoading(false);
        setVerifying(false);
      }
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onExpired = (event: Event) => {
      const detail = (event as CustomEvent<{ epoch?: number }>).detail;
      if (detail?.epoch !== undefined && detail.epoch !== getSessionEpoch()) return;
      authSeqRef.current++;
      setLoading(false);
      setLogoutError(null);
      setAuthError(null);
      setVerifying(false);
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
    // Nueva época de sesión: cualquier 401 atrasado de antes del login queda invalidado.
    bumpSessionEpoch();
    setNotice(null);
    setLogoutError(null);
    setAuthError(null);
    await refresh();
  };

  const logout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    setLogoutError(null);
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
      bumpSessionEpoch();
      authSeqRef.current++;
      setLoading(false);
      setNotice(null);
      setAuthError(null);
      setVerifying(false);
      setMe(null);
    } catch (err) {
      // Si el servidor devolvió 401, la sesión ya no existe y SESSION_EXPIRED devuelve al login.
      // Ante cualquier fallo de red o 5xx, no damos por cerrado el acceso porque la cookie puede seguir vigente.
      if (err instanceof ApiError && err.status === 401) {
        bumpSessionEpoch();
        authSeqRef.current++;
        setLoading(false);
        setAuthError(null);
        setVerifying(false);
        setMe(null);
        return;
      }
      setLogoutError('No se pudo cerrar la sesión. La cuenta puede seguir abierta; reintenta salir.');
    } finally {
      setLoggingOut(false);
    }
  };

  const clearLogoutError = () => setLogoutError(null);
  const clearAuthError = () => setAuthError(null);

  /** Cambiar la contraseña cierra todas las sesiones: se vuelve al login con un aviso claro. */
  const passwordChanged = () => {
    bumpSessionEpoch();
    authSeqRef.current++;
    setLoading(false);
    setLogoutError(null);
    setAuthError(null);
    setVerifying(false);
    setNotice('Contraseña cambiada. Entra con la nueva.');
    setMe(null);
  };

  const can = (perm: Permission) => !!me?.permissions.includes(perm);

  return {
    me,
    loading,
    verifying,
    notice,
    authError,
    loggingOut,
    logoutError,
    clearLogoutError,
    clearAuthError,
    login,
    logout,
    refresh,
    passwordChanged,
    can,
  };
}

export type Auth = ReturnType<typeof useAuth>;
