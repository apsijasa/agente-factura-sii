// tests/cloudflare/worker.test.ts
// El Worker que reemplaza a las Edge Functions y RPC de Supabase, ejecutado
// contra D1 emulada (better-sqlite3) y R2 en memoria.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { crearToken } from '../../src/services/token-aprobacion.js';
import { AuditStoreCloudflare } from '../../src/store/audit-store-cloudflare.js';
import { SolicitudesCloudflare } from '../../src/store/solicitudes-cloudflare.js';
import { AlmacenPdfR2, PREFIJO_R2, PREFIJO_SUPABASE } from '../../src/services/almacen-pdf.js';
import { ErrorApiCloudflare } from '../../src/store/api-cloudflare.js';
import { registrarTransicion } from '../../cloudflare/src/index.js';
import { crearCloudflareFalso, TOKEN_PRUEBA } from '../store/cloudflare-falso.js';
import type { InvoicePayload } from '../../src/domain/tipos.js';

const PDF = Buffer.from('%PDF-1.4\n%%EOF\n');

const payload = {
  factura_id: 'PUNTUAL:E1:CL1:1',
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
    expect(pendientes).toEqual([{ id: 1, chat_id: '42', texto: '/factura CLI-022 250000 Asesoría', empresa_id: null }]);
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
    expect(pendientes).toEqual([{ id: 1, chat_id: '42', texto: frase, empresa_id: null }]);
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
    expect(pendientes).toEqual([{ id: 1, chat_id: '42', texto: alta, empresa_id: null }]);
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
      if (/INSERT INTO solicitudes_facturas/.test(sql)) throw new Error('D1_ERROR: no such table: solicitudes_facturas');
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
    const res = await llamarWorker('https://agente.test/api/query', {
      method: 'POST',
      headers: { Authorization: 'Bearer otro' },
      body: JSON.stringify({ sql: 'SELECT 1' }),
    });
    expect(res.status).toBe(401);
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
