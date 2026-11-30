-- 0002: de dónde viene cada solicitud y para qué empresa.
--
-- `canal` distingue Telegram de los canales que vienen (WhatsApp, panel web);
-- `empresa_id` queda NULL hasta que el agente sea multi-emisor: hoy toda
-- solicitud es de la única empresa activa de tblEmpresas. Se aplica a mano con
-- `npx wrangler d1 migrations apply agente-factura-sii --remote` desde
-- cloudflare/ (deploy-worker.yml no aplica migraciones a propósito).
ALTER TABLE solicitudes_facturas ADD COLUMN canal TEXT NOT NULL DEFAULT 'telegram';
ALTER TABLE solicitudes_facturas ADD COLUMN empresa_id TEXT;
