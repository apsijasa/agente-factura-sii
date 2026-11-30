// tests/cloudflare/worker.test.ts
// El Worker que reemplaza a las Edge Functions y RPC de Supabase, ejecutado
// contra D1 emulada (better-sqlite3) y R2 en memoria.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { crearToken } from '../../src/services/token-aprobacion.js';
import { AuditStoreCloudflare } from '../../src/store/audit-store-cloudflare.js';
import { SolicitudesCloudflare } from '../../src/store/solicitudes-cloudflare.js';
import { AlmacenPdfR2, PREFIJO_R2, PREFIJO_SUPABASE } from '../../src/services/almacen-pdf.js';
import { ErrorApiCloudflare } from '../../src/store/api-cloudflare.js';
import { elegirEmpresa, registrarTransicion } from '../../cloudflare/src/index.js';
import { crearCloudflareFalso, TOKEN_PRUEBA } from '../store/cloudflare-falso.js';
import type { InvoicePayload } from '../../src/domain/tipos.js';

const PDF = Buffer.from('%PDF-1.4\n%%EOF\n');

// Toda factura real lleva empresa_id: sin empresa, /aprobar no tiene a quién
// preguntar y rechaza (hallazgo de Codex, 30-11-2026).
const payload = {
  factura_id: 'PUNTUAL:E1:CL1:1',
  empresa_id: 'E1',
  lineas: [
    { cobro_id: 'C1', descripcion: 'Servicio', moneda: 'CLP', monto_neto_original: 100000, cantidad: 1, precio_unitario_clp: 100000, total_linea_clp: 100000 },
  ],
} as unknown as InvoicePayload;

async function facturaPendiente() {
  const cf = crearCloudflareFalso();
  const store = new AuditStoreCloudflare(cf.api);
  await store.crearFactura(payload, 'hash-1');
  await store.registrarTransicion(payload.factura_id, 'PENDIENTE_APROBACION', 'preparación');
  return { ...cf, store };
}

type Datos = { facturaId: string; payloadHash: string; expiraEn: string };
const enlace = (datos: Datos, secreto = 'secreto-aprobacion') => `https://agente.test/aprobar?token=${crearToken(datos, secreto)}`;
// Lo que envía el botón de la página: POST con el token en el formulario.
const confirmar = (llamarWorker: (url: string, init?: RequestInit) => Promise<Response>, datos: Datos, secreto = 'secreto-aprobacion') =>
  llamarWorker('https://agente.test/aprobar', { method: 'POST', body: new URLSearchParams({ token: crearToken(datos, secreto) }) });
const enUnaHora = () => new Date(Date.now() + 3_600_000).toISOString();

afterEach(() => vi.unstubAllGlobals());

describe('Worker /aprobar', () => {
  it('registra la aprobación remota con el hash del enlace y la factura queda en el gate', async () => {
    const { llamarWorker, store, api } = await facturaPendiente();
    const res = await confirmar(llamarWorker, { facturaId: payload.factura_id, payloadHash: 'hash-1', expiraEn: enUnaHora() });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toContain('Factura aprobada');
    expect(await store.obtenerAprobacion(payload.factura_id)).toMatchObject({ actor: 'aprobacion-remota', payload_hash: 'hash-1' });
    const gate = await (await llamarWorker('https://agente.test/api/gate/aprobadas-pendientes', {
      headers: { Authorization: `Bearer ${TOKEN_PRUEBA}` },
    })).json();
    expect(gate).toEqual([{ factura_id: payload.factura_id }]);
    expect(api).toBeDefined();
  });

  // El canal de correo está expuesto a escáneres que hacen prefetch de cada
  // enlace. Un GET con efecto de escritura dejaría que uno de ellos aprobara.
  it('abrir el enlace (GET) no aprueba: muestra el botón, y solo el POST del botón registra la aprobación', async () => {
    const { llamarWorker, store } = await facturaPendiente();
    const datos = { facturaId: payload.factura_id, payloadHash: 'hash-1', expiraEn: enUnaHora() };
    const pagina = await llamarWorker(enlace(datos));
    expect(pagina.status).toBe(200);
    const cuerpo = await pagina.text();
    expect(cuerpo).toContain('method="post"');
    expect(cuerpo).toContain('Aprobar factura');
    expect(cuerpo).not.toContain('Factura aprobada');
    expect(await store.obtenerAprobacion(payload.factura_id)).toBeUndefined();
    // Segundo GET (un prefetch más): sigue sin aprobar.
    await llamarWorker(enlace(datos));
    expect(await store.obtenerAprobacion(payload.factura_id)).toBeUndefined();
    const res = await confirmar(llamarWorker, datos);
    expect(await res.text()).toContain('Factura aprobada');
    expect(await store.obtenerAprobacion(payload.factura_id)).toMatchObject({ actor: 'aprobacion-remota' });
  });

  it('rechaza (409) si el contenido cambió después de la notificación, sin aprobar nada, en GET y en POST', async () => {
    const { llamarWorker, store } = await facturaPendiente();
    const datos = { facturaId: payload.factura_id, payloadHash: 'hash-viejo', expiraEn: enUnaHora() };
    expect((await llamarWorker(enlace(datos))).status).toBe(409);
    expect((await confirmar(llamarWorker, datos)).status).toBe(409);
    expect(await store.obtenerAprobacion(payload.factura_id)).toBeUndefined();
  });

  it('rechaza enlaces vencidos o con firma de otro secreto', async () => {
    const { llamarWorker, store } = await facturaPendiente();
    const vencido = await llamarWorker(enlace({ facturaId: payload.factura_id, payloadHash: 'hash-1', expiraEn: '2020-01-01T00:00:00Z' }));
    expect(vencido.status).toBe(400);
    expect(await vencido.text()).toContain('expiró');
    const falsificado = await confirmar(llamarWorker, { facturaId: payload.factura_id, payloadHash: 'hash-1', expiraEn: enUnaHora() }, 'otro-secreto');
    expect(falsificado.status).toBe(400);
    expect(await store.obtenerAprobacion(payload.factura_id)).toBeUndefined();
  });

  // El cliente_id lo escribe una persona en el Excel y nada le exige ASCII.
  // El firmante en Node codifica el cuerpo del token en UTF-8; si el Worker lo
  // decodifica con atob() a secas obtiene latin1 ("ASESORÃ\u008dA"), la firma
  // valida igual y el SELECT no encuentra la fila: 404 y enlace roto para siempre.
  it('aprueba una factura cuyo factura_id lleva tilde (el cuerpo del token se lee como UTF-8)', async () => {
    const cf = crearCloudflareFalso();
    const store = new AuditStoreCloudflare(cf.api);
    const acentuada = { ...payload, factura_id: 'RECURRENT:ACME:ASESORÍA LTDA:2026-10' } as InvoicePayload;
    await store.crearFactura(acentuada, 'hash-1');
    await store.registrarTransicion(acentuada.factura_id, 'PENDIENTE_APROBACION', 'preparación');
    const res = await confirmar(cf.llamarWorker, { facturaId: acentuada.factura_id, payloadHash: 'hash-1', expiraEn: enUnaHora() });
    expect(res.status).toBe(200);
    expect(await store.obtenerAprobacion(acentuada.factura_id)).toMatchObject({ actor: 'aprobacion-remota', payload_hash: 'hash-1' });
  });

  it('un vencimiento ilegible es enlace inválido, no un enlace eterno', async () => {
    const { llamarWorker, store } = await facturaPendiente();
    const res = await llamarWorker(enlace({ facturaId: payload.factura_id, payloadHash: 'hash-1', expiraEn: 'mañana' }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('vencimiento');
    expect(await store.obtenerAprobacion(payload.factura_id)).toBeUndefined();
  });

  it('no tiene efecto si la factura ya no espera aprobación', async () => {
    const cf = crearCloudflareFalso();
    const store = new AuditStoreCloudflare(cf.api);
    await store.crearFactura(payload, 'hash-1'); // queda en BORRADOR
    const res = await cf.llamarWorker(enlace({ facturaId: payload.factura_id, payloadHash: 'hash-1', expiraEn: enUnaHora() }));
    expect(await res.text()).toContain('Sin efecto');
    expect(await store.obtenerAprobacion(payload.factura_id)).toBeUndefined();
  });
});

describe('Worker /telegram-webhook', () => {
  const cuerpo = (texto: string, chat = '42') => JSON.stringify({ message: { text: texto, chat: { id: Number(chat) } } });

  it('exige el secreto del webhook', async () => {
    const { llamarWorker } = crearCloudflareFalso({ TELEGRAM_WEBHOOK_SECRET: 's3', TELEGRAM_CHAT_ID: '42' });
    const res = await llamarWorker('https://agente.test/telegram-webhook', { method: 'POST', body: cuerpo('/factura X 1 y') });
    expect(res.status).toBe(401);
  });

  it('guarda /factura del chat autorizado e ignora otros chats en silencio', async () => {
    const telegram = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', telegram);
    const cf = crearCloudflareFalso({ TELEGRAM_WEBHOOK_SECRET: 's3', TELEGRAM_CHAT_ID: '42', TELEGRAM_BOT_TOKEN: 'bot' });
    const headers = { 'x-telegram-bot-api-secret-token': 's3' };
    await cf.llamarWorker('https://agente.test/telegram-webhook', { method: 'POST', headers, body: cuerpo('/factura CLI-022 250000 Asesoría') });
    await cf.llamarWorker('https://agente.test/telegram-webhook', { method: 'POST', headers, body: cuerpo('/factura intruso', '99') });
    const solicitudes = new SolicitudesCloudflare(cf.api);
    const pendientes = await solicitudes.pendientes();
    expect(pendientes).toEqual([{ id: 1, chat_id: '42', texto: '/factura CLI-022 250000 Asesoría', empresa_id: null, canal: 'telegram' }]);
    expect(telegram).toHaveBeenCalledTimes(1); // solo responde al chat autorizado

    await solicitudes.marcarProcesada(1, 'PUNTUAL:X');
    expect(await solicitudes.pendientes()).toEqual([]);
    const fila = cf.db.prepare('SELECT estado, factura_id, canal FROM solicitudes_facturas WHERE id = 1').get();
    expect(fila).toEqual({ estado: 'PROCESADA', factura_id: 'PUNTUAL:X', canal: 'telegram' });
  });

  it('encola una frase en lenguaje natural que pide una factura y rechaza lo que no habla de facturas', async () => {
    const telegram = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', telegram);
    const cf = crearCloudflareFalso({ TELEGRAM_WEBHOOK_SECRET: 's3', TELEGRAM_CHAT_ID: '42', TELEGRAM_BOT_TOKEN: 'bot' });
    const headers = { 'x-telegram-bot-api-secret-token': 's3' };
    const frase = 'Factura al rut 78123456-7 por el servicio de asesoría por un monto de 100000 y envíala al correo a@b.cl';

    await cf.llamarWorker('https://agente.test/telegram-webhook', { method: 'POST', headers, body: cuerpo(frase) });
    await cf.llamarWorker('https://agente.test/telegram-webhook', { method: 'POST', headers, body: cuerpo('hola, ¿cómo estás?') });

    const pendientes = await new SolicitudesCloudflare(cf.api).pendientes();
    expect(pendientes).toEqual([{ id: 1, chat_id: '42', texto: frase, empresa_id: null, canal: 'telegram' }]);
    const respuestas = telegram.mock.calls.map((c) => JSON.parse((c as unknown as [string, { body: string }])[1].body).text as string);
    expect(respuestas[0]).toContain('Solicitud recibida');
    expect(respuestas[1]).toContain('No entendí');
  });

  it('la ayuda explica la forma con RUT suelto (factura sin alta previa)', async () => {
    const telegram = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', telegram);
    const cf = crearCloudflareFalso({ TELEGRAM_WEBHOOK_SECRET: 's3', TELEGRAM_CHAT_ID: '42', TELEGRAM_BOT_TOKEN: 'bot' });
    await cf.llamarWorker('https://agente.test/telegram-webhook', {
      method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 's3' }, body: cuerpo('/ayuda'),
    });
    const [, init] = telegram.mock.calls[0] as unknown as [string, { body: string }];
    const texto = JSON.parse(init.body).text as string;
    expect(texto).toContain('/factura <rut> <correo> "<razón social>" <monto> <descripción>');
    expect(await new SolicitudesCloudflare(cf.api).pendientes()).toEqual([]);
  });
  it('encola /cliente-nuevo igual que /factura y avisa que no emite nada', async () => {
    const telegram = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', telegram);
    const cf = crearCloudflareFalso({ TELEGRAM_WEBHOOK_SECRET: 's3', TELEGRAM_CHAT_ID: '42', TELEGRAM_BOT_TOKEN: 'bot' });
    const headers = { 'x-telegram-bot-api-secret-token': 's3' };
    const alta = '/cliente-nuevo 78123456-7 pagos@fulano.cl Constructora Fulano SpA';

    await cf.llamarWorker('https://agente.test/telegram-webhook', { method: 'POST', headers, body: cuerpo(alta) });

    const pendientes = await new SolicitudesCloudflare(cf.api).pendientes();
    expect(pendientes).toEqual([{ id: 1, chat_id: '42', texto: alta, empresa_id: null, canal: 'telegram' }]);
    // El Worker no interpreta el comando: solo lo encola. Toda la validación
    // (RUT, correo, duplicados) vive en el agente, probada en frío.
    const [, init] = telegram.mock.calls[0] as unknown as [string, { body: string }];
    expect(JSON.parse(init.body).text).toContain('no emite ninguna factura');
  });

  it('si D1 falla, el chat recibe un aviso genérico y el error crudo queda en el log', async () => {
    const telegram = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', telegram);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const cf = crearCloudflareFalso({ TELEGRAM_WEBHOOK_SECRET: 's3', TELEGRAM_CHAT_ID: '42', TELEGRAM_BOT_TOKEN: 'bot' });
    const original = cf.env.DB.prepare.bind(cf.env.DB);
    vi.spyOn(cf.env.DB, 'prepare').mockImplementation((sql: string) => {
      if (/INSERT (OR IGNORE )?INTO solicitudes_facturas/.test(sql)) throw new Error('D1_ERROR: no such table: solicitudes_facturas');
      return original(sql);
    });
    const res = await cf.llamarWorker('https://agente.test/telegram-webhook', {
      method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 's3' }, body: cuerpo('/factura CLI-022 250000 Asesoría'),
    });
    expect(res.status).toBe(200);
    const enviado = JSON.parse((telegram.mock.calls[0] as unknown as [string, RequestInit])[1].body as string) as { text: string };
    expect(enviado.text).toContain('No pude registrar la solicitud');
    expect(enviado.text).not.toMatch(/D1_ERROR|no such table/);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('telegram-webhook'), expect.stringContaining('no such table'));
    log.mockRestore();
  });
});

describe('Worker /api', () => {
  it('rechaza llamadas sin el token del agente', async () => {
    const { llamarWorker } = crearCloudflareFalso();
    const res = await llamarWorker('https://agente.test/api/consulta', {
      method: 'POST',
      headers: { Authorization: 'Bearer otro' },
      body: JSON.stringify({ consulta: 'empresas' }),
    });
    expect(res.status).toBe(401);
  });

  // Etapa 5: el token del agente ya no ejecuta SQL libre; solo nombres del catálogo.
  it('solo acepta consultas del catálogo, por nombre; SQL suelto o un nombre desconocido responden 400', async () => {
    const cf = crearCloudflareFalso();
    const headers = { Authorization: `Bearer ${cf.env.AGENT_API_TOKEN}`, 'Content-Type': 'application/json' };
    const pedir = (cuerpo: unknown) => cf.llamarWorker('https://agente.test/api/consulta', { method: 'POST', headers, body: JSON.stringify(cuerpo) });
    expect((await pedir({ consulta: 'empresas' })).status).toBe(200);
    expect((await pedir({ consulta: 'DROP TABLE approvals' })).status).toBe(400);
    expect((await pedir({ consulta: 'constructor' })).status).toBe(400);
    expect((await pedir({ sql: 'SELECT 1' })).status).toBe(400);
    expect((await pedir({ consulta: 'empresas', params: 'x' })).status).toBe(400);
    const viejo = await cf.llamarWorker('https://agente.test/api/query', { method: 'POST', headers, body: JSON.stringify({ sql: 'SELECT 1' }) });
    expect(viejo.status).toBe(404);
  });

  it('el compare-and-swap no deja evento ni cambia estado si el estado leído ya no es el actual', async () => {
    const { env, store } = await facturaPendiente();
    // Otro proceso ya movió la factura: se intenta transicionar desde un estado viejo.
    const r = await registrarTransicion(env.DB, payload.factura_id, 'BORRADOR', 'PENDIENTE_APROBACION', 'carrera');
    expect(r).toBe('TRANSICION_CONCURRENTE');
    expect((await store.obtenerFactura(payload.factura_id))?.estado).toBe('PENDIENTE_APROBACION');
    expect((await store.obtenerEventos(payload.factura_id)).map((e) => e.detalle)).toEqual(['creación', 'preparación']);
  });

  it('una entrada malformada en crear-factura responde 400 y no inserta nada (antes era 500)', async () => {
    const cf = crearCloudflareFalso();
    const headers = { Authorization: `Bearer ${TOKEN_PRUEBA}`, 'Content-Type': 'application/json' };
    const sinLineas = await cf.llamarWorker('https://agente.test/api/crear-factura', {
      method: 'POST', headers, body: JSON.stringify({ payload: JSON.stringify({ factura_id: 'X' }), hash: 'h' }),
    });
    expect(sinLineas.status).toBe(400);
    expect(await sinLineas.json()).toEqual({ error: 'payload sin lineas' });
    const noJson = await cf.llamarWorker('https://agente.test/api/crear-factura', { method: 'POST', headers, body: '{' });
    expect(noJson.status).toBe(400);
    expect(cf.db.prepare('SELECT count(*) AS n FROM invoice_runs').get()).toEqual({ n: 0 });
  });

  it('crear factura duplicada no deja filas a medias', async () => {
    const { store, db } = await facturaPendiente();
    await expect(store.crearFactura(payload, 'hash-2')).rejects.toThrow('ya existe');
    expect(db.prepare('SELECT count(*) n FROM invoice_lines').get()).toEqual({ n: 1 });
  });
});

// Multi-emisor: quién escribe decide para qué empresa es la solicitud y quién
// puede aprobar. El webhook resuelve chat → usuario → empresas (SOLICITANTE);
// /aprobar exige que el token venga de un APROBADOR de la empresa.
function sembrarUsuarios(db: import('better-sqlite3').Database) {
  db.exec(`
    INSERT INTO empresas (empresa_id, rut, razon_social, email_remitente, email_copia, tipo_venta, tipo_compra) VALUES
      ('EMP-001', '12345678-5', 'Uno', 'f@1.cl', 'c@1.cl', 'Del Giro', 'Del Giro'),
      ('EMP-002', '76543210-3', 'Dos', 'f@2.cl', 'c@2.cl', 'Del Giro', 'Del Giro');
    INSERT INTO usuarios (id, nombre, telegram_chat_id) VALUES (1, 'Ana', '1001'), (2, 'Beto', '1002'), (3, 'Cata', '1003');
    INSERT INTO membresias (usuario_id, empresa_id, rol) VALUES
      (1, 'EMP-001', 'SOLICITANTE'), (1, 'EMP-001', 'APROBADOR'),
      (2, 'EMP-001', 'SOLICITANTE'), (2, 'EMP-002', 'SOLICITANTE'),
      (3, 'EMP-002', 'APROBADOR');
  `);
}

describe('elegirEmpresa', () => {
  it('con una sola empresa es esa; con varias, la que se nombra en el mensaje; si no, pide aclarar', () => {
    expect(elegirEmpresa('factura al rut x', ['EMP-001'])).toEqual({ empresa: 'EMP-001', texto: 'factura al rut x' });
    // El selector se separa del mensaje: lo que sigue se interpreta tal cual (incluido /factura).
    expect(elegirEmpresa('EMP-002: /factura CLI-022 250000 Asesoría', ['EMP-001', 'EMP-002'])).toEqual({ empresa: 'EMP-002', texto: '/factura CLI-022 250000 Asesoría' });
    expect(elegirEmpresa('factura al rut x para emp-001', ['EMP-001', 'EMP-002'])).toEqual({ empresa: 'EMP-001', texto: 'factura al rut x' });
    expect(elegirEmpresa('@EMP-002 factura al rut x', ['EMP-001', 'EMP-002'])).toEqual({ empresa: 'EMP-002', texto: 'factura al rut x' });
    expect(elegirEmpresa('factura al rut x', ['EMP-001', 'EMP-002'])).toMatchObject({ error: expect.stringMatching(/EMP-001.*EMP-002/) });
    expect(elegirEmpresa('EMP-001 y EMP-002', ['EMP-001', 'EMP-002'])).toMatchObject({ error: expect.stringMatching(/una sola/i) });
  });
});

describe('Worker /telegram-webhook con usuarios', () => {
  const cuerpo = (texto: string, chat: string) => JSON.stringify({ message: { text: texto, chat: { id: Number(chat) } } });
  const headers = { 'x-telegram-bot-api-secret-token': 's3' };

  it('un usuario con una empresa encola con su empresa y su usuario', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
    const cf = crearCloudflareFalso({ TELEGRAM_WEBHOOK_SECRET: 's3', TELEGRAM_BOT_TOKEN: 'bot' });
    sembrarUsuarios(cf.db);
    await cf.llamarWorker('https://agente.test/telegram-webhook', { method: 'POST', headers, body: cuerpo('factura al rut 78123456-7 por x por 1000', '1001') });
    const fila = cf.db.prepare('SELECT empresa_id, usuario_id, canal FROM solicitudes_facturas').get();
    expect(fila).toEqual({ empresa_id: 'EMP-001', usuario_id: 1, canal: 'telegram' });
  });

  it('un usuario con dos empresas debe nombrar una; sin nombrarla no se encola y se le explica', async () => {
    const telegram = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', telegram);
    const cf = crearCloudflareFalso({ TELEGRAM_WEBHOOK_SECRET: 's3', TELEGRAM_BOT_TOKEN: 'bot' });
    sembrarUsuarios(cf.db);
    await cf.llamarWorker('https://agente.test/telegram-webhook', { method: 'POST', headers, body: cuerpo('factura al rut 78123456-7 por x por 1000', '1002') });
    expect(cf.db.prepare('SELECT count(*) AS n FROM solicitudes_facturas').get()).toEqual({ n: 0 });
    const texto = JSON.parse((telegram.mock.calls[0] as unknown as [string, { body: string }])[1].body).text as string;
    expect(texto).toMatch(/EMP-001.*EMP-002/);
    await cf.llamarWorker('https://agente.test/telegram-webhook', { method: 'POST', headers, body: cuerpo('EMP-002: /factura CLI-022 250000 Asesoría', '1002') });
    expect(cf.db.prepare('SELECT empresa_id, usuario_id, texto FROM solicitudes_facturas').get()).toEqual({ empresa_id: 'EMP-002', usuario_id: 2, texto: '/factura CLI-022 250000 Asesoría' });
  });

  // Codex (30-11-2026): con el selector delante, /cliente-nuevo no se
  // reconocía como solicitud y respondía "No entendí ese mensaje".
  it('el selector de empresa también vale delante de /cliente-nuevo', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
    const cf = crearCloudflareFalso({ TELEGRAM_WEBHOOK_SECRET: 's3', TELEGRAM_BOT_TOKEN: 'bot' });
    sembrarUsuarios(cf.db);
    await cf.llamarWorker('https://agente.test/telegram-webhook', { method: 'POST', headers, body: cuerpo('EMP-002: /cliente-nuevo 78123456-7 pagos@fulano.cl Fulano SpA', '1002') });
    expect(cf.db.prepare('SELECT empresa_id, usuario_id, texto FROM solicitudes_facturas').get()).toEqual({
      empresa_id: 'EMP-002', usuario_id: 2, texto: '/cliente-nuevo 78123456-7 pagos@fulano.cl Fulano SpA',
    });
  });

  it('un chat desconocido se ignora en silencio; un aprobador sin rol SOLICITANTE recibe un aviso y no encola', async () => {
    const telegram = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', telegram);
    const cf = crearCloudflareFalso({ TELEGRAM_WEBHOOK_SECRET: 's3', TELEGRAM_BOT_TOKEN: 'bot' });
    sembrarUsuarios(cf.db);
    await cf.llamarWorker('https://agente.test/telegram-webhook', { method: 'POST', headers, body: cuerpo('factura por 1000', '9999') });
    expect(telegram).not.toHaveBeenCalled();
    await cf.llamarWorker('https://agente.test/telegram-webhook', { method: 'POST', headers, body: cuerpo('factura por 1000', '1003') });
    expect(cf.db.prepare('SELECT count(*) AS n FROM solicitudes_facturas').get()).toEqual({ n: 0 });
    expect(JSON.parse((telegram.mock.calls[0] as unknown as [string, { body: string }])[1].body).text).toMatch(/no tienes empresas/i);
  });

  it('el chat de arranque (TELEGRAM_CHAT_ID) sigue funcionando sin usuario, con empresa sin fijar', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
    const cf = crearCloudflareFalso({ TELEGRAM_WEBHOOK_SECRET: 's3', TELEGRAM_BOT_TOKEN: 'bot', TELEGRAM_CHAT_ID: '42' });
    sembrarUsuarios(cf.db);
    await cf.llamarWorker('https://agente.test/telegram-webhook', { method: 'POST', headers, body: cuerpo('factura por 1000', '42') });
    expect(cf.db.prepare('SELECT empresa_id, usuario_id FROM solicitudes_facturas').get()).toEqual({ empresa_id: null, usuario_id: null });
  });
});

describe('Worker /aprobar con aprobadores por empresa', () => {
  async function facturaDe(empresa: string) {
    const cf = crearCloudflareFalso();
    sembrarUsuarios(cf.db);
    const store = new AuditStoreCloudflare(cf.api);
    const p = { ...payload, factura_id: `PUNTUAL:${empresa}:CL1:1`, empresa_id: empresa } as InvoicePayload;
    await store.crearFactura(p, 'hash-1');
    await store.registrarTransicion(p.factura_id, 'PENDIENTE_APROBACION', 'preparación');
    return { ...cf, store, facturaId: p.factura_id };
  }

  it('con aprobadores configurados, un token sin usuario o de alguien que no es aprobador de ESA empresa se rechaza (403)', async () => {
    const { llamarWorker, store, facturaId } = await facturaDe('EMP-002');
    const sinUsuario = await confirmar(llamarWorker, { facturaId, payloadHash: 'hash-1', expiraEn: enUnaHora() });
    expect(sinUsuario.status).toBe(403);
    const aprobadorDeOtra = await confirmar(llamarWorker, { facturaId, payloadHash: 'hash-1', expiraEn: enUnaHora(), usuarioId: 1 } as Datos);
    expect(aprobadorDeOtra.status).toBe(403);
    expect(await store.obtenerAprobacion(facturaId)).toBeUndefined();
  });

  it('el aprobador de la empresa aprueba y queda como actor', async () => {
    const { llamarWorker, store, facturaId } = await facturaDe('EMP-002');
    const res = await confirmar(llamarWorker, { facturaId, payloadHash: 'hash-1', expiraEn: enUnaHora(), usuarioId: 3 } as Datos);
    expect(res.status).toBe(200);
    expect(await store.obtenerAprobacion(facturaId)).toMatchObject({ actor: 'usuario:3' });
  });

  // Hallazgos de Codex (30-11-2026): desactivar al último aprobador abría el
  // camino legado a su propio enlace, y una fila sin empresa_id aceptaba cualquier token.
  it('un aprobador desactivado no puede aprobar con el enlace que ya tenía, aunque sea el único', async () => {
    const { llamarWorker, store, facturaId, db } = await facturaDe('EMP-002');
    db.prepare('UPDATE usuarios SET activo = 0 WHERE id = 3').run();
    const res = await confirmar(llamarWorker, { facturaId, payloadHash: 'hash-1', expiraEn: enUnaHora(), usuarioId: 3 } as Datos);
    expect(res.status).toBe(403);
    const legado = await confirmar(llamarWorker, { facturaId, payloadHash: 'hash-1', expiraEn: enUnaHora() });
    expect(legado.status).toBe(403);
    expect(await store.obtenerAprobacion(facturaId)).toBeUndefined();
  });

  it('una fila sin empresa_id usa la empresa del payload; sin ninguna, se rechaza', async () => {
    const { llamarWorker, store, facturaId, db } = await facturaDe('EMP-002');
    db.prepare('UPDATE invoice_runs SET empresa_id = NULL WHERE factura_id = ?').run(facturaId);
    expect((await confirmar(llamarWorker, { facturaId, payloadHash: 'hash-1', expiraEn: enUnaHora() })).status).toBe(403);
    expect((await confirmar(llamarWorker, { facturaId, payloadHash: 'hash-1', expiraEn: enUnaHora(), usuarioId: 3 } as Datos)).status).toBe(200);
    expect(await store.obtenerAprobacion(facturaId)).toMatchObject({ actor: 'usuario:3' });
    const cf = crearCloudflareFalso();
    cf.db.prepare("INSERT INTO invoice_runs (factura_id, estado, payload_json, payload_hash) VALUES ('X:1', 'PENDIENTE_APROBACION', '{\"factura_id\":\"X:1\"}', 'h')").run();
    expect((await confirmar(cf.llamarWorker, { facturaId: 'X:1', payloadHash: 'h', expiraEn: enUnaHora() })).status).toBe(403);
  });

  it('una empresa sin aprobadores configurados conserva el camino anterior (enlace al chat de CTA)', async () => {
    const cf = crearCloudflareFalso();
    const store = new AuditStoreCloudflare(cf.api);
    const p = { ...payload, factura_id: 'PUNTUAL:EMP-009:CL1:1', empresa_id: 'EMP-009' } as InvoicePayload;
    await store.crearFactura(p, 'hash-1');
    await store.registrarTransicion(p.factura_id, 'PENDIENTE_APROBACION', 'preparación');
    const res = await confirmar(cf.llamarWorker, { facturaId: p.factura_id, payloadHash: 'hash-1', expiraEn: enUnaHora() });
    expect(res.status).toBe(200);
    expect(await store.obtenerAprobacion(p.factura_id)).toMatchObject({ actor: 'aprobacion-remota' });
  });
});

describe('Worker /api/crear-factura y empresa_id', () => {
  it('copia empresa_id del payload a la columna, para filtrar la auditoría por emisor', async () => {
    const cf = crearCloudflareFalso();
    const payload = { factura_id: 'PUNTUAL:EMP-002:CLI-001:2026-11-30:9', empresa_id: 'EMP-002', lineas: [
      { cobro_id: 'TG-9', descripcion: 'x', moneda: 'CLP', monto_neto_original: 1, cantidad: 1, precio_unitario_clp: 1, total_linea_clp: 1 },
    ] };
    await cf.api.crearFactura(JSON.stringify(payload), 'hash');
    const fila = cf.db.prepare('SELECT empresa_id FROM invoice_runs WHERE factura_id = ?').get(payload.factura_id);
    expect(fila).toEqual({ empresa_id: 'EMP-002' });
  });
});

describe('AlmacenPdfR2', () => {
  it('sube con la clave relativa, devuelve r2:// y jamás sobrescribe un folio', async () => {
    const { api, objetos } = crearCloudflareFalso();
    const almacen = new AlmacenPdfR2(api);
    const ruta = await almacen.guardarFactura('E1', 'NCA', '2026-07-24', '35', PDF);
    expect(ruta).toBe(`${PREFIJO_R2}E1/NCA/2026/07/Factura_35_NCA_2026-07.pdf`);
    expect(objetos.get('E1/NCA/2026/07/Factura_35_NCA_2026-07.pdf')?.equals(PDF)).toBe(true);
    await expect(almacen.guardarFactura('E1', 'NCA', '2026-07-24', '35', PDF)).rejects.toBeInstanceOf(ErrorApiCloudflare);
  });

  // Antes el Worker hacía `head` y luego `put`: entre ambos, otro escritor
  // podía colarse y "ganaba el último" (documentación de R2). Ahora la
  // precondición viaja en el mismo put (`onlyIf: etagDoesNotMatch: '*'`), así
  // que un `head` que mienta no puede abrir la ventana.
  it('el no-sobrescribir lo decide R2 en el put, no una comprobación previa', async () => {
    const cf = crearCloudflareFalso();
    const head = vi.spyOn(cf.env.PDFS, 'head').mockResolvedValue(null);
    const almacen = new AlmacenPdfR2(cf.api);
    await almacen.guardarFactura('E1', 'NCA', '2026-07-24', '35', PDF);
    const otro = Buffer.from('%PDF-1.4\n%otro\n%%EOF\n');
    await expect(almacen.guardarFactura('E1', 'NCA', '2026-07-24', '35', otro)).rejects.toMatchObject({ estado: 409, codigo: 'YA_EXISTE' });
    expect(cf.objetos.get('E1/NCA/2026/07/Factura_35_NCA_2026-07.pdf')?.equals(PDF)).toBe(true);
    expect(head).not.toHaveBeenCalled();
  });

  it('relee rutas nuevas y las históricas supabase:// migradas con la misma clave', async () => {
    const { api, objetos } = crearCloudflareFalso();
    objetos.set('SOCIEDAD MMP/2026/09/Factura_68_SOCIEDAD MMP_2026-09.pdf', PDF);
    const almacen = new AlmacenPdfR2(api);
    const datos = await almacen.obtener(`${PREFIJO_SUPABASE}SOCIEDAD MMP/2026/09/Factura_68_SOCIEDAD MMP_2026-09.pdf`);
    expect(datos.equals(PDF)).toBe(true);
  });

  it('rechaza contenido que no es PDF antes de subirlo', async () => {
    const { api, objetos } = crearCloudflareFalso();
    await expect(new AlmacenPdfR2(api).guardarFactura('E1', 'NCA', '2026-07-24', '35', Buffer.from('hola'))).rejects.toThrow('no es un PDF');
    expect(objetos.size).toBe(0);
  });
});
