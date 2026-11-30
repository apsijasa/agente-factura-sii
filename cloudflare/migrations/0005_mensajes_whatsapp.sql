-- 0005: mensajes de WhatsApp ya recibidos (etapa 3, hallazgo de Codex).
--
-- Meta reintenta la entrega de un mensaje (mismo `wamid`) si el webhook no
-- responde 200 a tiempo. Cada reintento encolaba otra solicitud y, como el id
-- de la solicitud forma parte del factura_id puntual, podían quedar dos
-- facturas pendientes del mismo pedido. El webhook hace INSERT OR IGNORE aquí
-- y descarta el mensaje si ya estaba. Se aplica con
-- `npx wrangler d1 migrations apply agente-factura-sii --remote` desde cloudflare/.
CREATE TABLE IF NOT EXISTS mensajes_whatsapp (
  wamid        TEXT PRIMARY KEY,
  recibido_en  TEXT NOT NULL DEFAULT (datetime('now'))
);
