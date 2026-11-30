-- 0004: usuarios de la plataforma y sus membresías por empresa (etapa 2c).
--
-- Quién puede PEDIR facturas (SOLICITANTE) y quién puede APROBARLAS
-- (APROBADOR) se define por empresa. El webhook resuelve el chat o el teléfono
-- a un usuario y a sus empresas; /aprobar exige que el token venga de un
-- aprobador de la empresa de la factura. Se aplica con
-- `npx wrangler d1 migrations apply agente-factura-sii --remote` desde cloudflare/.
CREATE TABLE IF NOT EXISTS usuarios (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre           TEXT NOT NULL,
  rut              TEXT,
  email            TEXT,
  telegram_chat_id TEXT UNIQUE,
  whatsapp_phone   TEXT UNIQUE,
  activo           INTEGER NOT NULL DEFAULT 1,
  creado_en        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS membresias (
  usuario_id INTEGER NOT NULL REFERENCES usuarios(id),
  empresa_id TEXT NOT NULL REFERENCES empresas(empresa_id),
  rol        TEXT NOT NULL CHECK (rol IN ('SOLICITANTE','APROBADOR')),
  PRIMARY KEY (usuario_id, empresa_id, rol)
);
CREATE INDEX IF NOT EXISTS idx_membresias_empresa_rol ON membresias(empresa_id, rol);
ALTER TABLE solicitudes_facturas ADD COLUMN usuario_id INTEGER;
