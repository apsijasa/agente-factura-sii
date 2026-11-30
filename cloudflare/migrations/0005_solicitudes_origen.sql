-- 0005: id de origen de cada solicitud, único (etapa 3, hallazgos de Codex).
--
-- Meta reintenta la entrega de un mensaje de WhatsApp (mismo `wamid`) si el
-- webhook no responde 200 a tiempo, y dos entregas pueden llegar a la vez.
-- Cada reintento encolaba otra solicitud y, como el id de la solicitud forma
-- parte del factura_id puntual, podían quedar dos facturas pendientes del
-- mismo pedido. La deduplicación tiene que ser ATÓMICA con el encolado: el
-- webhook hace `INSERT OR IGNORE` con `origen_id = 'whatsapp:<wamid>'`
-- (o 'telegram:<update_id>') y el índice único decide; sin filas afectadas,
-- el mensaje ya estaba y no se responde de nuevo. Un mensaje sin id (NULL) no
-- se deduplica: el índice único admite varios NULL y se atiende cada vez.
-- Se aplica con `npx wrangler d1 migrations apply agente-factura-sii --remote`
-- desde cloudflare/.
ALTER TABLE solicitudes_facturas ADD COLUMN origen_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ux_solicitudes_facturas_origen ON solicitudes_facturas (origen_id);
