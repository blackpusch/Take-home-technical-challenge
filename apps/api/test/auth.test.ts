/** Login, sesiones, roles y permisos. */
import { io, type Socket } from 'socket.io-client';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgent, incomingCall, startApp, stopApp, waitUntil, type TestContext } from './helpers.js';

const ADMIN = { email: 'admin@ecomfy.local', password: 'admin-dev-1234' };

describe('autenticación y permisos', () => {
  let ctx: TestContext | undefined;
  const sockets: Socket[] = [];
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.disconnect();
    await stopApp(ctx);
    ctx = undefined;
  });

  const api = (path: string, init: { method?: string; body?: unknown; cookie?: string; apiKey?: boolean } = {}) =>
    fetch(`${ctx!.url}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(init.cookie ? { cookie: init.cookie } : {}),
        ...(init.apiKey ? { 'x-api-key': ctx!.config.ADMIN_API_KEY } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });

  /** Inicia sesión y devuelve la cabecera Cookie para las siguientes peticiones. */
  const login = async (email: string, password: string) => {
    const res = await api('/api/auth/login', { method: 'POST', body: { email, password } });
    expect(res.status).toBe(200);
    return res.headers.get('set-cookie')!.split(';')[0]!;
  };

  const createUser = async (user: { email: string; role: string; agentId?: string }, password = 'clave-segura-1') => {
    const res = await api('/api/users', { method: 'POST', apiKey: true, body: { name: user.email.split('@')[0], password, ...user } });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string };
  };

  const sessionSocket = (cookie: string, role: 'monitor' | 'agent') => {
    const s = io(ctx!.url, { auth: { role }, extraHeaders: { cookie }, transports: ['websocket'], reconnection: false, forceNew: true });
    sockets.push(s);
    return new Promise<Socket>((resolve, reject) => {
      s.once('connect', () => resolve(s));
      s.once('connect_error', reject);
    });
  };

  it('el primer administrador entra con su correo y contraseña y recibe una cookie segura', async () => {
    ctx = await startApp();
    const res = await api('/api/auth/login', { method: 'POST', body: { email: 'ADMIN@ecomfy.local', password: ADMIN.password } });
    expect(res.status).toBe(200);
    const cookie = res.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^ecomfy_session=/);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');

    const me = await (await api('/api/auth/me', { cookie: cookie.split(';')[0] })).json();
    expect(me.user.role).toBe('admin');
    expect(me.permissions).toEqual(expect.arrayContaining(['monitor:view', 'users:manage', 'roles:manage']));
  });

  it('rechaza credenciales inválidas sin revelar si el correo existe', async () => {
    ctx = await startApp();
    const wrong = await api('/api/auth/login', { method: 'POST', body: { email: ADMIN.email, password: 'otra-clave' } });
    const unknown = await api('/api/auth/login', { method: 'POST', body: { email: 'nadie@ecomfy.local', password: 'otra-clave' } });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(await wrong.json()).toEqual(await unknown.json());
  });

  it('sin sesión todo está cerrado, y cerrar sesión invalida la cookie', async () => {
    ctx = await startApp();
    expect((await api('/api/metrics')).status).toBe(401);
    const cookie = await login(ADMIN.email, ADMIN.password);
    expect((await api('/api/metrics', { cookie })).status).toBe(200);
    await api('/api/auth/logout', { method: 'POST', cookie });
    expect((await api('/api/metrics', { cookie })).status).toBe(401);
  });

  it('el supervisor ve el monitoreo y usa el simulador, pero no gestiona agentes, usuarios ni roles', async () => {
    ctx = await startApp();
    await createUser({ email: 'sup@ecomfy.local', role: 'supervisor' });
    const cookie = await login('sup@ecomfy.local', 'clave-segura-1');
    expect((await api('/api/metrics', { cookie })).status).toBe(200);
    expect((await api('/api/simulator/calls', { method: 'POST', cookie, body: { campaign: 'vida', product: 'seguro-vida' } })).status).toBe(201);
    expect((await api('/api/agents', { method: 'POST', cookie, body: { name: 'X', campaigns: ['vida'], products: ['seguro-vida'] } })).status).toBe(403);
    expect((await api('/api/users', { cookie })).status).toBe(403);
    expect((await api('/api/roles/agent/permissions', { method: 'PUT', cookie, body: { permissions: [] } })).status).toBe(403);
    await sessionSocket(cookie, 'monitor'); // el monitor en tiempo real también lo autoriza la sesión
  });

  it('un usuario agente no ve el monitoreo, pero atiende llamadas como su agente con su sesión', async () => {
    ctx = await startApp();
    const { agent } = await ctx.app.agents.create({ name: 'Lía', campaigns: ['vida'], products: ['seguro-vida'] });
    await createUser({ email: 'lia@ecomfy.local', role: 'agent', agentId: agent.id });
    const cookie = await login('lia@ecomfy.local', 'clave-segura-1');

    expect((await api('/api/metrics', { cookie })).status).toBe(403);
    await expect(sessionSocket(cookie, 'monitor')).rejects.toThrow();

    const console = await sessionSocket(cookie, 'agent');
    const offers: string[] = [];
    console.on('call.offer', (o: { callId: string }) => offers.push(o.callId));
    expect((await console.emitWithAck('agent.status', { status: 'available' })).ok).toBe(true);
    const { callId } = await incomingCall(ctx);
    await waitUntil(() => offers.includes(callId), 3_000, 'offer');
    // La misma sesión sirve para la API REST del agente.
    const claim = await api(`/api/calls/${callId}/claim`, { method: 'POST', cookie });
    expect(claim.status).toBe(200);
    expect((await claim.json()).call.winner_agent_id).toBe(agent.id);
  });

  it('crear un usuario con agente nuevo es atómico: si el usuario falla, no queda el agente suelto', async () => {
    ctx = await startApp();
    const body = (email: string) => ({ email, name: 'Rita', password: 'clave-segura-1', role: 'agent', newAgent: { campaigns: ['vida'], products: ['seguro-vida'] } });
    const ok = await api('/api/users', { method: 'POST', apiKey: true, body: body('rita@ecomfy.local') });
    expect(ok.status).toBe(201);
    expect((await ok.json()).agent_name).toBe('Rita');
    const dup = await api('/api/users', { method: 'POST', apiKey: true, body: body('RITA@ecomfy.local') });
    expect((await dup.json()).error).toBe('email_taken');
    const { rows } = await ctx.app.db.query("SELECT count(*)::int AS n FROM agents WHERE name = 'Rita'");
    expect(rows[0].n).toBe(1);
  });

  it('un usuario agente necesita un agente vinculado', async () => {
    ctx = await startApp();
    const res = await api('/api/users', { method: 'POST', apiKey: true, body: { email: 'x@ecomfy.local', name: 'X', password: 'clave-segura-1', role: 'agent' } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('agent_required');
  });

  it('los permisos de un rol se editan y aplican al instante; el rol admin y roles:manage están protegidos', async () => {
    ctx = await startApp();
    await createUser({ email: 'sup@ecomfy.local', role: 'supervisor' });
    const sup = await login('sup@ecomfy.local', 'clave-segura-1');
    const admin = await login(ADMIN.email, ADMIN.password);
    const newAgent = { name: 'Nuevo', campaigns: ['vida'], products: ['seguro-vida'] };
    try {
      expect((await api('/api/agents', { method: 'POST', cookie: sup, body: newAgent })).status).toBe(403);
      const grant = await api('/api/roles/supervisor/permissions', {
        method: 'PUT', cookie: admin, body: { permissions: ['monitor:view', 'simulator:use', 'agents:manage'] } });
      expect(grant.status).toBe(200);
      expect((await api('/api/agents', { method: 'POST', cookie: sup, body: newAgent })).status).toBe(201);

      expect((await api('/api/roles/admin/permissions', { method: 'PUT', cookie: admin, body: { permissions: [] } })).status).toBe(400);
      const escalate = await api('/api/roles/supervisor/permissions', { method: 'PUT', cookie: admin, body: { permissions: ['roles:manage'] } });
      expect(escalate.status).toBe(400);
      expect((await api('/api/roles/supervisor/permissions', { method: 'PUT', cookie: admin, body: { permissions: ['nope'] } })).status).toBe(400);
    } finally {
      await api('/api/roles/supervisor/permissions', { method: 'PUT', apiKey: true, body: { permissions: ['monitor:view', 'simulator:use'] } });
    }
  });

  it('gestionar usuarios es solo del admin: no se puede dar a otro rol', async () => {
    ctx = await startApp();
    const res = await api('/api/roles/supervisor/permissions', { method: 'PUT', apiKey: true, body: { permissions: ['users:manage'] } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('permission_admin_only');
  });

  it('la propia contraseña solo se cambia dando la actual, no editando el usuario', async () => {
    ctx = await startApp();
    const admin = await login(ADMIN.email, ADMIN.password);
    const me = (await (await api('/api/auth/me', { cookie: admin })).json()).user;
    const res = await api(`/api/users/${me.id}`, { method: 'PATCH', cookie: admin, body: { password: 'sin-la-actual' } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('use_change_password');
  });

  it('el último admin no se puede desactivar ni quitarse el rol', async () => {
    ctx = await startApp();
    const admin = await login(ADMIN.email, ADMIN.password);
    const me = (await (await api('/api/auth/me', { cookie: admin })).json()).user;
    expect((await (await api(`/api/users/${me.id}`, { method: 'PATCH', cookie: admin, body: { active: false } })).json()).error).toBe('cannot_deactivate_self');
    expect((await (await api(`/api/users/${me.id}`, { method: 'PATCH', cookie: admin, body: { role: 'supervisor' } })).json()).error).toBe('cannot_change_own_role');
    // Ni siquiera la integración con la API key puede dejar el sistema sin admins.
    const res = await api(`/api/users/${me.id}`, { method: 'PATCH', apiKey: true, body: { active: false } });
    expect((await res.json()).error).toBe('last_admin');
  });

  it('desactivar a un usuario cierra sus sesiones y sus sockets al instante', async () => {
    ctx = await startApp();
    const { id } = await createUser({ email: 'sup@ecomfy.local', role: 'supervisor' });
    const cookie = await login('sup@ecomfy.local', 'clave-segura-1');
    const monitor = await sessionSocket(cookie, 'monitor');

    expect((await api(`/api/users/${id}`, { method: 'PATCH', apiKey: true, body: { active: false } })).status).toBe(200);
    expect((await api('/api/metrics', { cookie })).status).toBe(401);
    await waitUntil(() => !monitor.connected, 3_000, 'socket disconnected');
  });

  it('un agente con usuario no se abre como consola demo, y rotar su token no corta la sesión de su usuario', async () => {
    ctx = await startApp();
    const lia = await createAgent(ctx, 'Lía'); // entra con token, como una integración
    await createUser({ email: 'lia@ecomfy.local', role: 'agent', agentId: lia.id });
    const own = await sessionSocket(await login('lia@ecomfy.local', 'clave-segura-1'), 'agent');

    const demo = await api(`/api/agents/${lia.id}/token`, { method: 'POST', apiKey: true });
    expect(demo.status).toBe(409);
    expect((await demo.json()).error).toBe('agent_has_user');

    await ctx.app.agents.rotateToken(lia.id);
    await waitUntil(() => !lia.socket.connected, 3_000, 'token socket disconnected');
    expect(own.connected).toBe(true);
    // La consola propia sigue recibiendo llamadas.
    const offers: string[] = [];
    own.on('call.offer', (o: { callId: string }) => offers.push(o.callId));
    const { callId } = await incomingCall(ctx);
    await waitUntil(() => offers.includes(callId), 3_000, 'offer on own console');
  });

  it('cambiar la contraseña cierra las sesiones abiertas y la nueva sirve para entrar', async () => {
    ctx = await startApp();
    await createUser({ email: 'sup@ecomfy.local', role: 'supervisor' });
    const cookie = await login('sup@ecomfy.local', 'clave-segura-1');
    const bad = await api('/api/auth/password', { method: 'POST', cookie, body: { current: 'no-es', next: 'clave-nueva-2' } });
    expect(bad.status).toBe(400);
    const ok = await api('/api/auth/password', { method: 'POST', cookie, body: { current: 'clave-segura-1', next: 'clave-nueva-2' } });
    expect(ok.status).toBe(200);
    expect((await api('/api/auth/me', { cookie })).status).toBe(401);
    await login('sup@ecomfy.local', 'clave-nueva-2');
  });

  it('limita los intentos de login', async () => {
    ctx = await startApp();
    const attempt = () => api('/api/auth/login', { method: 'POST', body: { email: ADMIN.email, password: 'mala' } });
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await attempt()).status);
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it('cerrar sesión corta los sockets de esa sesión, pero no los de otra sesión del mismo usuario', async () => {
    ctx = await startApp();
    const a = await login(ADMIN.email, ADMIN.password);
    const b = await login(ADMIN.email, ADMIN.password);
    const sa = await sessionSocket(a, 'monitor');
    const sb = await sessionSocket(b, 'monitor');
    await api('/api/auth/logout', { method: 'POST', cookie: a });
    await waitUntil(() => !sa.connected, 3_000, 'logged-out socket disconnected');
    expect(sb.connected).toBe(true);
  });

  it('corta los sockets cuya sesión venció aunque no haya llegado ningún aviso', async () => {
    ctx = await startApp();
    const cookie = await login(ADMIN.email, ADMIN.password);
    const s = await sessionSocket(cookie, 'monitor');
    await ctx.app.db.query('UPDATE sessions SET expires_at = clock_timestamp() - interval \'1 second\'');
    await (ctx.app.gateway as unknown as { dropExpiredSessions: () => Promise<void> }).dropExpiredSessions();
    await waitUntil(() => !s.connected, 3_000, 'expired socket disconnected');
  });

  it('rechaza el WebSocket desde un origen que no está en CORS_ORIGIN', async () => {
    ctx = await startApp();
    const cookie = await login(ADMIN.email, ADMIN.password);
    const evil = io(ctx.url, { auth: { role: 'monitor' }, extraHeaders: { cookie, origin: 'https://evil.example' }, transports: ['websocket'], reconnection: false, forceNew: true });
    sockets.push(evil);
    await expect(new Promise((resolve, reject) => { evil.once('connect', resolve); evil.once('connect_error', reject); })).rejects.toThrow();
  });
});

describe('configuración de producción', () => {
  it('no arranca con los secretos por defecto, salvo que se permita para la demo local', async () => {
    const { loadConfig } = await import('../src/config.js');
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/ADMIN_API_KEY, WEBHOOK_SECRET, ADMIN_PASSWORD/);
    expect(() => loadConfig({ NODE_ENV: 'production', ALLOW_DEV_DEFAULTS: 'true' })).not.toThrow();
    expect(() => loadConfig({
      NODE_ENV: 'production', ADMIN_API_KEY: 'k'.repeat(32), WEBHOOK_SECRET: 's'.repeat(32), ADMIN_PASSWORD: 'una-clave-real-larga',
    })).not.toThrow();
  });
});
