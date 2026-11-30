// tests/cloudflare/whatsapp-webhook.test.ts
// Entrada por WhatsApp (Meta Cloud API): la verificación del webhook, la firma
// de cada POST y el mismo encolado que Telegram, resolviendo el teléfono a un
// usuario y a su empresa. Los números desconocidos se ignoran en silencio.
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { crearCloudflareFalso } from '../store/cloudflare-falso.js';

const SECRETO_APP = 'app-secret-prueba';
const ENV = { WHATSAPP_VERIFY_TOKEN: 'verifica-me', WHATSAPP_APP_SECRET: SECRETO_APP, WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_ID: '555' };

function sembrar(db: import('better-sqlite3').Database) {
  db.exec(`
    INSERT INTO empresas (empresa_id, rut, razon_social, email_remitente, email_copia, tipo_venta, tipo_compra) VALUES
      ('EMP-001', '12345678-5', 'Uno', 'f@1.cl', 'c@1.cl', 'Del Giro', 'Del Giro');
    INSERT INTO usuarios (id, nombre, whatsapp_phone) VALUES (1, 'Ana', '56911112222');
    INSERT INTO membresias (usuario_id, empresa_id, rol) VALUES (1, 'EMP-001', 'SOLICITANTE');
  `);
}

function mensaje(from: string, body: string, type = 'text', id = 'wamid.1'): string {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: '1', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { phone_number_id: '555' },
      messages: [{ from, id, timestamp: '1', type, ...(type === 'text' ? { text: { body } } : {}) }],
    } }] }],
  });
}
const firma = (cuerpo: string, secreto = SECRETO_APP) => `sha256=${createHmac('sha256', secreto).update(cuerpo).digest('hex')}`;
const post = (cf: ReturnType<typeof crearCloudflareFalso>, cuerpo: string, sig = firma(cuerpo)) =>
  cf.llamarWorker('https://agente.test/whatsapp-webhook', { method: 'POST', headers: { 'x-hub-signature-256': sig, 'content-type': 'application/json' }, body: cuerpo });

afterEach(() => vi.unstubAllGlobals());

describe('Worker /whatsapp-webhook', () => {
  it('responde la verificación de Meta solo con el token correcto', async () => {
    const cf = crearCloudflareFalso(ENV);
    const ok = await cf.llamarWorker('https://agente.test/whatsapp-webhook?hub.mode=subscribe&hub.verify_token=verifica-me&hub.challenge=12345');
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('12345');
    const malo = await cf.llamarWorker('https://agente.test/whatsapp-webhook?hub.mode=subscribe&hub.verify_token=otro&hub.challenge=12345');
    expect(malo.status).toBe(403);
  });

  it('rechaza un POST sin firma válida y no toca la base', async () => {
    const cf = crearCloudflareFalso(ENV);
    sembrar(cf.db);
    const cuerpo = mensaje('56911112222', 'factura al rut 78123456-7 por x por 1000');
    expect((await post(cf, cuerpo, 'sha256=deadbeef')).status).toBe(401);
    expect((await post(cf, cuerpo, firma(cuerpo, 'otro-secreto'))).status).toBe(401);
    expect(cf.db.prepare('SELECT count(*) AS n FROM solicitudes_facturas').get()).toEqual({ n: 0 });
  });

  it('encola el texto de un usuario conocido con canal whatsapp, su usuario y su empresa, y le responde por la Cloud API', async () => {
    const meta = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', meta);
    const cf = crearCloudflareFalso(ENV);
    sembrar(cf.db);
    const res = await post(cf, mensaje('56911112222', 'Factura al rut 78123456-7 por el servicio de asesoría por un monto de 1000'));
    expect(res.status).toBe(200);
    expect(cf.db.prepare('SELECT chat_id, canal, usuario_id, empresa_id, texto FROM solicitudes_facturas').get()).toEqual({
      chat_id: '56911112222', canal: 'whatsapp', usuario_id: 1, empresa_id: 'EMP-001',
      texto: 'Factura al rut 78123456-7 por el servicio de asesoría por un monto de 1000',
    });
    const [url, init] = meta.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://graph.facebook.com/v20.0/555/messages');
    expect(JSON.parse(init.body as string)).toMatchObject({ to: '56911112222', text: { body: expect.stringContaining('Solicitud recibida') } });
  });

  it('un número desconocido se ignora en silencio; un mensaje sin texto recibe un aviso', async () => {
    const meta = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', meta);
    const cf = crearCloudflareFalso(ENV);
    sembrar(cf.db);
    expect((await post(cf, mensaje('56999999999', 'factura por 1000'))).status).toBe(200);
    expect(meta).not.toHaveBeenCalled();
    await post(cf, mensaje('56911112222', '', 'image', 'wamid.2'));
    expect(cf.db.prepare('SELECT count(*) AS n FROM solicitudes_facturas').get()).toEqual({ n: 0 });
    expect(JSON.parse((meta.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toMatchObject({ text: { body: expect.stringMatching(/texto/i) } });
  });

  it('las notificaciones de estado (sin mensajes) se aceptan sin hacer nada', async () => {
    const cf = crearCloudflareFalso(ENV);
    const cuerpo = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '1', changes: [{ field: 'messages', value: { statuses: [{ id: 'x', status: 'delivered' }] } }] }] });
    expect((await post(cf, cuerpo)).status).toBe(200);
  });

  // Codex (30-11-2026): Meta reintenta la entrega del mismo wamid, incluso en
  // paralelo; antes cada reintento encolaba otra solicitud (y otra factura
  // pendiente). La deduplicación es atómica: el índice único de origen_id.
  it('el mismo mensaje entregado dos veces (mismo wamid) se encola una sola vez y no se acusa dos veces', async () => {
    const meta = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', meta);
    const cf = crearCloudflareFalso(ENV);
    sembrar(cf.db);
    const texto = 'EMP-001: /factura CLI-022 250000 Asesoría';
    expect((await post(cf, mensaje('56911112222', texto, 'text', 'wamid.unico'))).status).toBe(200);
    expect((await post(cf, mensaje('56911112222', texto, 'text', 'wamid.unico'))).status).toBe(200);
    expect(cf.db.prepare('SELECT count(*) AS n, min(origen_id) AS origen FROM solicitudes_facturas').get()).toEqual({ n: 1, origen: 'whatsapp:wamid.unico' });
    expect(meta).toHaveBeenCalledTimes(1);
    await post(cf, mensaje('56911112222', texto, 'text', 'wamid.otro'));
    expect(cf.db.prepare('SELECT count(*) AS n FROM solicitudes_facturas').get()).toEqual({ n: 2 });
  });

  it('dos entregas simultáneas del mismo wamid dejan una sola solicitud', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
    const cf = crearCloudflareFalso(ENV);
    sembrar(cf.db);
    const cuerpo = mensaje('56911112222', 'EMP-001: /factura CLI-022 250000 Asesoría', 'text', 'wamid.par');
    const [a, b] = await Promise.all([post(cf, cuerpo), post(cf, cuerpo)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(cf.db.prepare('SELECT count(*) AS n FROM solicitudes_facturas').get()).toEqual({ n: 1 });
  });

  it('si el encolado falla responde 500 (para que Meta reintente) y el reintento con el mismo wamid sí encola', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
    const cf = crearCloudflareFalso(ENV);
    sembrar(cf.db);
    const texto = 'EMP-001: /factura CLI-022 250000 Asesoría';
    // Primer intento: la tabla de solicitudes no acepta la fila (simula un fallo de D1).
    cf.db.exec('ALTER TABLE solicitudes_facturas RENAME TO solicitudes_facturas_rota');
    expect((await post(cf, mensaje('56911112222', texto, 'text', 'wamid.fallo'))).status).toBe(500);
    cf.db.exec('ALTER TABLE solicitudes_facturas_rota RENAME TO solicitudes_facturas');
    expect((await post(cf, mensaje('56911112222', texto, 'text', 'wamid.fallo'))).status).toBe(200);
    expect(cf.db.prepare('SELECT count(*) AS n FROM solicitudes_facturas').get()).toEqual({ n: 1 });
  });

  it('un mensaje sin id no se deduplica: se atiende cada vez (política explícita)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
    const cf = crearCloudflareFalso(ENV);
    sembrar(cf.db);
    const sinId = mensaje('56911112222', 'EMP-001: /factura CLI-022 250000 Asesoría').replace('"id":"wamid.1",', '');
    await post(cf, sinId);
    await post(cf, sinId);
    expect(cf.db.prepare('SELECT count(*) AS n FROM solicitudes_facturas WHERE origen_id IS NULL').get()).toEqual({ n: 2 });
  });

  it('sin WHATSAPP_APP_SECRET configurado, el webhook no acepta POSTs', async () => {
    const cf = crearCloudflareFalso({ WHATSAPP_VERIFY_TOKEN: 'v' });
    expect((await post(cf, mensaje('56911112222', 'factura por 1000'))).status).toBe(401);
  });
});
