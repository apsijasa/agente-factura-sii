-- 0003: maestros multi-emisor en D1 (etapa 2b del plan).
--
-- Las empresas emisoras, sus clientes y sus cobros recurrentes dejan el libro
-- de OneDrive y pasan aquí. Los clientes son POR EMPRESA (PK compuesta):
-- CLI-001 de una empresa no es CLI-001 de otra, y el mismo RUT puede ser
-- cliente de dos emisores. `empresa_id` en invoice_runs permite filtrar la
-- auditoría por emisor sin abrir cada payload. Se aplica con
-- `npx wrangler d1 migrations apply agente-factura-sii --remote` desde cloudflare/.
CREATE TABLE IF NOT EXISTS empresas (
  empresa_id      TEXT PRIMARY KEY,
  rut             TEXT NOT NULL UNIQUE,
  razon_social    TEXT NOT NULL,
  email_remitente TEXT NOT NULL,
  email_copia     TEXT NOT NULL,
  tipo_venta      TEXT NOT NULL,
  tipo_compra     TEXT NOT NULL,
  ciudad_emisor   TEXT,
  activo          INTEGER NOT NULL DEFAULT 1,
  creado_en       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS clientes (
  empresa_id        TEXT NOT NULL REFERENCES empresas(empresa_id),
  cliente_id        TEXT NOT NULL,
  rut               TEXT NOT NULL,
  razon_social      TEXT NOT NULL,
  nombre_carpeta    TEXT NOT NULL,
  email_facturacion TEXT NOT NULL,
  giro              TEXT NOT NULL DEFAULT '',
  direccion         TEXT NOT NULL DEFAULT '',
  comuna            TEXT NOT NULL DEFAULT '',
  ciudad            TEXT NOT NULL DEFAULT '',
  activo            INTEGER NOT NULL DEFAULT 1,
  creado_en         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (empresa_id, cliente_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_clientes_rut_por_empresa ON clientes(empresa_id, rut);
CREATE TABLE IF NOT EXISTS cobros_recurrentes (
  cobro_id             TEXT NOT NULL,
  empresa_id           TEXT NOT NULL REFERENCES empresas(empresa_id),
  cliente_id           TEXT NOT NULL,
  descripcion_servicio TEXT NOT NULL,
  moneda               TEXT NOT NULL CHECK (moneda IN ('CLP','UF')),
  monto_neto           REAL NOT NULL,
  cantidad             REAL NOT NULL,
  frecuencia           TEXT NOT NULL DEFAULT 'MENSUAL',
  dia_emision          INTEGER NOT NULL CHECK (dia_emision BETWEEN 1 AND 28),
  forma_pago           TEXT NOT NULL CHECK (forma_pago IN ('CONTADO','CREDITO')),
  dias_vencimiento     INTEGER NOT NULL,
  fecha_inicio         TEXT NOT NULL,
  fecha_fin            TEXT,
  activo               INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (empresa_id, cobro_id),
  FOREIGN KEY (empresa_id, cliente_id) REFERENCES clientes(empresa_id, cliente_id)
);
ALTER TABLE invoice_runs ADD COLUMN empresa_id TEXT;
UPDATE invoice_runs SET empresa_id = json_extract(payload_json, '$.empresa_id') WHERE empresa_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_invoice_runs_empresa ON invoice_runs(empresa_id);
