import { useState, type FormEvent } from 'react';
import { apiFetch, errorText, type Me } from '../api';

/** Datos del usuario y cambio de contraseña. Cambiarla cierra todas las sesiones, también esta. */
export function Account({ me, onPasswordChanged }: { me: Me; onPasswordChanged: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (next !== repeat) return setError('Las contraseñas nuevas no coinciden.');
    try {
      await apiFetch('/api/auth/password', { method: 'POST', body: JSON.stringify({ current, next }) });
      onPasswordChanged();
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <div className="account">
      <section className="panel">
        <h2>Mi cuenta</h2>
        <dl className="facts">
          <div><dt>Nombre</dt><dd>{me.user.name}</dd></div>
          <div><dt>Correo</dt><dd>{me.user.email}</dd></div>
          <div><dt>Rol</dt><dd>{me.user.roleLabel}</dd></div>
        </dl>
      </section>
      <form className="panel form" onSubmit={(e) => void submit(e)}>
        <h2>Cambiar contraseña</h2>
        <p className="hint">Al cambiarla se cierran todas tus sesiones y tendrás que volver a entrar.</p>
        <label>Contraseña actual
          <input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
        </label>
        <div className="fields">
          <label>Nueva contraseña
            <input type="password" autoComplete="new-password" minLength={8} value={next} onChange={(e) => setNext(e.target.value)} required />
          </label>
          <label>Repite la nueva
            <input type="password" autoComplete="new-password" minLength={8} value={repeat} onChange={(e) => setRepeat(e.target.value)} required />
          </label>
        </div>
        <div className="actions"><button className="primary" type="submit">Cambiar contraseña</button></div>
        {error && <p className="feedback feedback-bad" role="alert">{error}</p>}
      </form>
    </div>
  );
}
