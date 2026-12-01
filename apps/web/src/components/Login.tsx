import { useState, type FormEvent } from 'react';
import { errorText } from '../api';

export function Login({ onLogin, notice }: { onLogin: (email: string, password: string) => Promise<void>; notice: string | null }) {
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
      setError(errorText(err));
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
        {notice && <p className="feedback feedback-bad" role="status">{notice}</p>}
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
