import { useState, type FormEvent } from 'react';
import { errorText } from '../api';

export function Login({ onLogin, expired }: { onLogin: (email: string, password: string) => Promise<void>; expired: boolean }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await onLogin(email, password);
    } catch (err) {
      const text = errorText(err);
      setError(text.startsWith('HTTP 429') ? 'Demasiados intentos. Espera un minuto y vuelve a intentar.' : text);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={(e) => void submit(e)}>
        <div className="brand login-brand">
          <span className="brand-mark" aria-hidden="true" />
          <div>
            <p className="brand-name">Ecomfy</p>
            <p className="brand-sub">Distribución de llamadas en vivo</p>
          </div>
        </div>
        <h1>Iniciar sesión</h1>
        {expired && <p className="feedback feedback-bad" role="status">Tu sesión terminó. Vuelve a entrar.</p>}
        <label>Correo
          <input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
        </label>
        <label>Contraseña
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        <button className="primary" type="submit" disabled={busy}>{busy ? 'Entrando…' : 'Entrar'}</button>
        {error && <p className="feedback feedback-bad" role="alert">{error}</p>}
      </form>
    </div>
  );
}
