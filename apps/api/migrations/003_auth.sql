-- Usuarios, roles, permisos y sesiones. Ver docs/ARCHITECTURE.md, "Autenticación y permisos".

CREATE TABLE roles (
  key    text PRIMARY KEY,
  label  text NOT NULL,
  -- Un rol bloqueado (admin) tiene siempre todos los permisos y no se puede editar: así nadie
  -- puede dejar el sistema sin administración quitándole permisos al rol.
  locked boolean NOT NULL DEFAULT false
);
INSERT INTO roles (key, label, locked) VALUES
  ('admin', 'Administrador', true),
  ('supervisor', 'Supervisor', false),
  ('agent', 'Usuario (agente)', false);

-- Los nombres de permiso válidos viven en el código (src/auth/permissions.ts).
CREATE TABLE role_permissions (
  role       text NOT NULL REFERENCES roles(key) ON DELETE CASCADE,
  permission text NOT NULL,
  PRIMARY KEY (role, permission)
);
INSERT INTO role_permissions (role, permission) VALUES
  ('supervisor', 'monitor:view'),
  ('supervisor', 'simulator:use'),
  ('agent', 'console:own');

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL,
  name          text NOT NULL,
  password_hash text NOT NULL,
  role          text NOT NULL REFERENCES roles(key),
  -- Un usuario vinculado a un agente atiende llamadas como ese agente (uno a uno).
  -- RESTRICT: un agente con usuario no se puede borrar sin antes desvincularlo (si no, el usuario
  -- agente quedaría sin agente).
  agent_id      uuid UNIQUE REFERENCES agents(id) ON DELETE RESTRICT,
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_login_at timestamptz
);
CREATE UNIQUE INDEX users_email_unique ON users (lower(email));

-- Sesiones opacas: la cookie lleva un token aleatorio y aquí solo se guarda su hash.
CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
