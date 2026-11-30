// cloudflare/src/index.ts
// Worker único que reemplaza a Supabase en modo nube:
//   GET  /aprobar             — enlace de aprobación remota: muestra la factura y el botón (ex Edge Function `aprobar`)
//   POST /aprobar             — confirma la aprobación (lo envía el botón; abrir el enlace no aprueba)
//   POST /telegram-webhook    — bot de Telegram (ex Edge Function `telegram-webhook`)
//   GET/POST /whatsapp-webhook — WhatsApp Cloud API de Meta (verificación + mensajes firmados)
//   /api/v1/*                 — API del panel de Control Contable (Bearer EDIG_API_TOKEN + X-Usuario-Rut), ver api-v1.ts
//   /api/*                    — API privada del agente (Bearer AGENT_API_TOKEN):
//       POST /api/consulta              consulta del catálogo (consultas.ts), por nombre y parametrizada
//       POST /api/crear-factura         ex RPC crear_factura (atómica)
//       POST /api/registrar-transicion  ex RPC registrar_transicion (compare-and-swap atómico)
//       GET  /api/gate/aprobadas-pendientes | /api/gate/solicitudes-nuevas  (chequeos baratos de los workflows)
//       PUT/GET /api/pdf?key=...        PDFs en R2 (ex bucket privado `facturas`; PUT nunca sobrescribe)
// Los tipos de D1/R2 se declaran mínimos aquí para no depender de
// @cloudflare/workers-types y poder probar este archivo con vitest.

import { apiV1 } from './api-v1.js';
import { CONSULTAS, esNombreConsulta } from './consultas.js';

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  meta: { changes: number; last_row_id?: number };
}
export interface D1PreparedStatement {
  bind(...valores: unknown[]): D1PreparedStatement;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<D1Result>;
}
export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  batch(sentencias: D1PreparedStatement[]): Promise<D1Result[]>;
}
export interface R2ObjectBody {
  arrayBuffer(): Promise<ArrayBuffer>;
}
export interface R2PutOptions {
  /** Precondición evaluada por R2 en el servidor; con `etagDoesNotMatch: '*'` el put falla (devuelve null) si la clave ya existe. */
  onlyIf?: { etagDoesNotMatch?: string };
  httpMetadata?: { contentType?: string };
}
export interface R2Bucket {
  head(clave: string): Promise<unknown | null>;
  get(clave: string): Promise<R2ObjectBody | null>;
  put(clave: string, datos: ArrayBuffer, opciones?: R2PutOptions): Promise<unknown | null>;
}

export interface Env {
  DB: D1Database;
  PDFS: R2Bucket;
  AGENT_API_TOKEN: string;
  APPROVAL_SECRET: string;
  /** Token del panel de Control Contable (edig) para /api/v1; distinto del del agente. */
  EDIG_API_TOKEN?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  /** WhatsApp (Meta Cloud API): verificación del webhook, firma de cada POST y envío de respuestas. */
  WHATSAPP_VERIFY_TOKEN?: string;
  WHATSAPP_APP_SECRET?: string;
  WHATSAPP_TOKEN?: string;
  WHATSAPP_PHONE_ID?: string;
}

// ---------------------------------------------------------------- utilidades

const ahoraIso = (): string => new Date().toISOString();

function json(cuerpo: unknown, estado = 200): Response {
  return new Response(JSON.stringify(cuerpo), {
    status: estado,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function igualesTiempoConstante(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let distinto = 0;
  for (let i = 0; i < a.length; i++) distinto |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return distinto === 0;
}

/** Entrada malformada del agente: se responde 400, nunca 500 (eso sería una falla del Worker). */
class ErrorEntrada extends Error {}

async function leerJson<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new ErrorEntrada('el cuerpo no es JSON');
  }
}

function escaparHtml(texto: string): string {
  return texto.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

// ---------------------------------------------------------------- /aprobar

interface DatosToken {
  facturaId: string;
  payloadHash: string;
  expiraEn: string;
  /** A quién se le envió el enlace; obligatorio cuando la empresa tiene aprobadores configurados. */
  usuarioId?: number;
}

function aBase64Url(bytes: ArrayBuffer): string {
  const bin = String.fromCharCode(...new Uint8Array(bytes));
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export async function verificarToken(token: string, secreto: string, ahora = Date.now()): Promise<DatosToken> {
  const partes = token.split('.');
  if (partes.length !== 2 || !partes[0] || !partes[1]) throw new Error('Token inválido (formato)');
  const [cuerpo, firma] = partes as [string, string];
  const clave = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secreto),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const esperada = aBase64Url(await crypto.subtle.sign('HMAC', clave, new TextEncoder().encode(cuerpo)));
  if (!igualesTiempoConstante(esperada, firma)) throw new Error('Token inválido (firma)');
  let datos: DatosToken;
  try {
    // atob() entrega latin1 y el firmante (Node, Buffer.toString()) escribió
    // UTF-8: con un factura_id acentuado ambos divergen aunque la firma valide,
    // y el SELECT no encuentra la fila. Se decodifica a bytes y recién ahí a texto.
    const bin = atob(cuerpo.replaceAll('-', '+').replaceAll('_', '/'));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    datos = JSON.parse(new TextDecoder().decode(bytes)) as DatosToken;
  } catch {
    throw new Error('Token inválido (contenido)');
  }
  if (!datos.facturaId || !datos.payloadHash || !datos.expiraEn) throw new Error('Token inválido (campos)');
  // Un expiraEn no parseable da NaN y `ahora > NaN` es false: el enlace no
  // vencería nunca. Va firmado, pero el vencimiento no debe depender del firmante.
  const vence = new Date(datos.expiraEn).getTime();
  if (Number.isNaN(vence)) throw new Error('Token inválido (vencimiento)');
  if (ahora > vence) throw new Error('El enlace expiró; espere la próxima notificación del agente');
  return datos;
}

function html(titulo: string, cuerpo: string, estado = 200): Response {
  return new Response(
    `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${titulo}</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 24px;color:#1a1a1a}
h1{font-size:1.4rem}p{line-height:1.5;color:#444}.ok{color:#0a7d40}.err{color:#b00020}</style>
</head><body>${cuerpo}</body></html>`,
    // no-store: la respuesta de /aprobar es el resultado de una acción, no una
    // página; ningún proxy ni navegador debe servirla de nuevo desde cache.
    { status: estado, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  );
}

// El token viaja en la URL del enlace (GET) y en el cuerpo del formulario (POST).
async function leerToken(req: Request): Promise<string> {
  if (req.method === 'POST') {
    const formulario = await req.formData().catch(() => null);
    const token = formulario?.get('token');
    if (typeof token === 'string' && token) return token;
  }
  return new URL(req.url).searchParams.get('token') ?? '';
}

const NO_AUTORIZADO = (): Response =>
  html(
    'No autorizado',
    '<h1 class="err">Este enlace no puede aprobar esta factura</h1>' +
      '<p>Solo un aprobador vigente de la empresa emisora puede aprobarla. Si debería ser usted, pida a CTA que revise su membresía.</p>',
    403,
  );

/**
 * Quién puede aprobar la factura de una empresa.
 * - Un token con usuario exige que ese usuario sea aprobador de la empresa y
 *   siga activo: desactivarlo invalida sus enlaces, aunque fuera el único.
 * - Un token sin usuario (el del operador) solo vale si la empresa no tiene
 *   NINGÚN aprobador configurado, activo o no: es el modo de un solo emisor
 *   de CTA, y la misma regla la aplica `notify` al decidir a quién escribir.
 * - Sin empresa no hay a quién preguntar: se rechaza.
 */
async function actorAutorizado(env: Env, empresaId: string | null, usuarioId: number | undefined): Promise<string | Response> {
  if (!empresaId) return NO_AUTORIZADO();
  const aprobadores = await env.DB.prepare(
    `SELECT m.usuario_id, u.activo FROM membresias m JOIN usuarios u ON u.id = m.usuario_id
     WHERE m.empresa_id = ? AND m.rol = 'APROBADOR'`,
  ).bind(empresaId).all<{ usuario_id: number; activo: number }>();
  if (usuarioId !== undefined) {
    const propio = aprobadores.results.find((a) => a.usuario_id === usuarioId);
    return propio && propio.activo === 1 ? `usuario:${usuarioId}` : NO_AUTORIZADO();
  }
  return aprobadores.results.length === 0 ? 'aprobacion-remota' : NO_AUTORIZADO();
}

/** Todo lo que puede estar mal con un enlace, sin escribir nada. Devuelve los datos del token y el actor si está todo bien. */
async function validarAprobacion(env: Env, token: string): Promise<{ datos: DatosToken; actor: string } | Response> {
  let datos: DatosToken;
  try {
    datos = await verificarToken(token, env.APPROVAL_SECRET);
  } catch (e) {
    return html('Enlace inválido', `<h1 class="err">Enlace inválido</h1><p>${escaparHtml((e as Error).message)}.</p>`, 400);
  }
  // La empresa sale de la columna o, en filas anteriores a la 0003, del payload.
  const fila = await env.DB.prepare(
    "SELECT estado, payload_hash, COALESCE(empresa_id, json_extract(payload_json, '$.empresa_id')) AS empresa_id FROM invoice_runs WHERE factura_id = ?",
  )
    .bind(datos.facturaId)
    .first<{ estado: string; payload_hash: string; empresa_id: string | null }>();
  if (!fila) return html('No encontrada', '<h1 class="err">Factura no encontrada</h1>', 404);
  if (fila.estado !== 'PENDIENTE_APROBACION') {
    return html(
      'Sin efecto',
      `<h1>Sin efecto</h1><p>La factura está en estado <b>${escaparHtml(fila.estado)}</b>; ya no espera aprobación.</p>`,
    );
  }
  if (fila.payload_hash !== datos.payloadHash) {
    return html(
      'Contenido cambió',
      '<h1 class="err">El contenido de la factura cambió después de esta notificación</h1>' +
        '<p>Por seguridad no se aprobó nada. El agente enviará una nueva solicitud con los datos vigentes.</p>',
      409,
    );
  }
  const actor = await actorAutorizado(env, fila.empresa_id, datos.usuarioId);
  if (actor instanceof Response) return actor;
  return { datos, actor };
}

// Abrir el enlace no aprueba. El canal de correo está expuesto a escáneres que
// hacen prefetch de cada URL: con un GET con efecto de escritura, uno de esos
// escáneres registraría la aprobación sin que nadie tocara nada. La acción es
// el POST del botón, que un prefetch no envía.
function paginaDeConfirmacion(datos: DatosToken, token: string): Response {
  return html(
    'Aprobar factura',
    `<h1>Aprobar factura</h1>
<p><b>${escaparHtml(datos.facturaId)}</b></p>
<p>Abrir este enlace no aprueba nada. Al tocar el botón, el agente emitirá la factura en el SII en su próximo ciclo (máximo 30 minutos) y enviará el PDF al cliente automáticamente.</p>
<form method="post" action="/aprobar">
<input type="hidden" name="token" value="${escaparHtml(token)}">
<button type="submit" style="font:inherit;font-size:1.1rem;padding:14px 28px;border:0;border-radius:8px;background:#0a7d40;color:#fff">Aprobar factura</button>
</form>`,
  );
}

async function registrarAprobacion(env: Env, datos: DatosToken, actor: string): Promise<Response> {
  await env.DB.prepare(
    `INSERT INTO approvals (factura_id, actor, payload_hash, aprobado_en) VALUES (?, ?, ?, ?)
     ON CONFLICT(factura_id) DO UPDATE SET actor = excluded.actor, payload_hash = excluded.payload_hash, aprobado_en = excluded.aprobado_en`,
  )
    .bind(datos.facturaId, actor, datos.payloadHash, ahoraIso())
    .run();
  return html(
    'Factura aprobada',
    `<h1 class="ok">✓ Factura aprobada</h1>
<p><b>${escaparHtml(datos.facturaId)}</b></p>
<p>El agente la emitirá en el SII en su próximo ciclo (máximo 30 minutos) y enviará el PDF al cliente automáticamente.</p>`,
  );
}

async function aprobar(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return html('Método no permitido', '<h1 class="err">Método no permitido</h1>', 405);
  }
  if (!env.APPROVAL_SECRET) return html('Configuración', '<h1 class="err">Falta APPROVAL_SECRET en el Worker</h1>', 500);
  const token = await leerToken(req);
  const validado = await validarAprobacion(env, token);
  if (validado instanceof Response) return validado;
  return req.method === 'GET' ? paginaDeConfirmacion(validado.datos, token) : registrarAprobacion(env, validado.datos, validado.actor);
}

// ---------------------------------------------------------------- /telegram-webhook

const AYUDA =
  'Pídeme la factura con una frase, en cualquier orden:\n' +
  'factura al rut 78123456-7 por el servicio de asesoría contable por un monto de 250000 ' +
  'y envíala al correo pagos@fulano.cl\n' +
  'Si el RUT no está en el libro, agrega "a nombre de <razón social>". ' +
  'Si ya está, basta el RUT, el servicio y el monto.\n\n' +
  'Comandos (forma corta):\n\n' +
  '/factura <cliente> <monto> <descripción>\n' +
  'Ejemplos:\n' +
  '/factura CLI-022 250000 Asesoría contable julio\n' +
  '/factura "SOCIEDAD PM" 250000 Asesoría contable\n' +
  '/factura CLI-025 33,5UF Consultoría especial\n\n' +
  '/factura <rut> <correo> "<razón social>" <monto> <descripción>\n' +
  'Factura a un RUT que no está en el libro, sin alta previa. Ejemplo:\n' +
  '/factura 78123456-7 pagos@fulano.cl "Constructora Fulano SpA" 250000 Asesoría puntual\n' +
  'Si el RUT ya está en el libro basta /factura <rut> <monto> <descripción>; ' +
  'el correo, si lo mandas, se usa solo para esa factura.\n\n' +
  '/cliente-nuevo <rut> <correo> <razón social>\n' +
  'Ejemplo:\n' +
  '/cliente-nuevo 78123456-7 pagos@fulano.cl Constructora Fulano SpA\n' +
  'Da de alta un cliente que no está en el libro. No emite nada: después le ' +
  'facturas con /factura. Giro y dirección los completa el SII desde el RUT.\n\n' +
  'El monto es NETO (sin IVA). El agente valida el cliente, calcula el IVA y te ' +
  'envía el resumen con el enlace de aprobación antes de emitir nada.';

/** Comandos que el agente procesa en su ciclo; el webhook solo los encola. */
const COMANDOS = ['/factura', '/cliente-nuevo'] as const;

/**
 * Qué se encola: los comandos y cualquier frase que hable de facturar. El
 * Worker no interpreta nada (toda la lectura vive en el agente, probada en
 * frío); solo decide si vale la pena guardar el mensaje. Lo demás recibe la
 * ayuda, para no llenar la cola con saludos.
 */
// "EMP-002: /cliente-nuevo …": el selector de empresa va antes del comando, y
// sin quitarlo /cliente-nuevo no calzaba con nada (Codex 30-11-2026).
const SELECTOR_INICIAL = /^\s*@?[A-Za-z0-9][A-Za-z0-9_-]*\s*[:\-–]\s*/;

function esSolicitud(texto: string): boolean {
  const sinSelector = texto.replace(SELECTOR_INICIAL, '');
  return COMANDOS.some((c) => texto.startsWith(c) || sinSelector.startsWith(c)) || /factur/i.test(texto);
}

type Remitente = { tipo: 'usuario'; id: number; empresas: string[] } | { tipo: 'operador' } | null;

/**
 * Quién escribe: un usuario de la plataforma (con sus empresas SOLICITANTE),
 * el chat de arranque del operador (sin usuario, empresa sin fijar: vale con
 * un solo emisor), o nadie conocido (se ignora en silencio, sin filtrar nada).
 */
async function resolverRemitente(env: Env, canal: 'telegram' | 'whatsapp', identificador: string): Promise<Remitente> {
  const columna = canal === 'telegram' ? 'telegram_chat_id' : 'whatsapp_phone';
  const usuario = await env.DB.prepare(`SELECT id FROM usuarios WHERE ${columna} = ? AND activo = 1`).bind(identificador).first<{ id: number }>();
  if (usuario) {
    const r = await env.DB.prepare("SELECT empresa_id FROM membresias WHERE usuario_id = ? AND rol = 'SOLICITANTE' ORDER BY empresa_id")
      .bind(usuario.id).all<{ empresa_id: string }>();
    return { tipo: 'usuario', id: usuario.id, empresas: r.results.map((x) => x.empresa_id) };
  }
  if (canal === 'telegram' && env.TELEGRAM_CHAT_ID && identificador === env.TELEGRAM_CHAT_ID) return { tipo: 'operador' };
  return null;
}

/**
 * Para qué empresa es el mensaje. Con una sola, esa. Con varias, la que se
 * nombre en el texto (EMP-002, en cualquier parte); ninguna o más de una es
 * ambiguo y se pide aclarar en vez de adivinar.
 */
export function elegirEmpresa(texto: string, empresas: string[]): { empresa: string; texto: string } | { error: string } {
  const escapar = (id: string) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // El selector se quita del mensaje para que lo que sigue se interprete tal
  // cual ("EMP-002: /factura …", "… para EMP-002"); el id queda en empresa_id.
  const sinSelector = (id: string): string =>
    texto
      .replace(new RegExp(`^\\s*@?${escapar(id)}\\s*[:\\-–]?\\s*`, 'i'), '')
      .replace(new RegExp(`\\s*(?:\\b(?:para|empresa)\\s+)?@?${escapar(id)}\\s*$`, 'i'), '')
      .trim();
  if (empresas.length === 1) return { empresa: empresas[0] as string, texto: sinSelector(empresas[0] as string) };
  const nombradas = empresas.filter((id) => new RegExp(`(^|[^A-Za-z0-9_-])${escapar(id)}(?![A-Za-z0-9_-])`, 'i').test(texto));
  if (nombradas.length === 1) return { empresa: nombradas[0] as string, texto: sinSelector(nombradas[0] as string) };
  const lista = empresas.join(', ');
  if (nombradas.length > 1) return { error: `Nombra una sola empresa en el mensaje (${lista}).` };
  return { error: `Pides facturas para varias empresas (${lista}). Indica para cuál es, por ejemplo: "${empresas[0]}: factura al rut …".` };
}

interface SolicitudEncolable {
  canal: 'telegram' | 'whatsapp';
  identificador: string;
  texto: string;
  usuarioId: number | null;
  empresaId: string | null;
  /** `whatsapp:<wamid>` / `telegram:<update_id>`; null si el canal no dio id (no se deduplica). */
  origenId: string | null;
}

/**
 * Encola o detecta el duplicado en la misma sentencia: el índice único de
 * `origen_id` decide, así dos entregas simultáneas del mismo mensaje no
 * pueden dejar dos solicitudes (Codex 30-11-2026). Devuelve false si ya estaba.
 */
async function encolarSolicitud(env: Env, s: SolicitudEncolable): Promise<boolean> {
  const r = await env.DB.prepare(
    'INSERT OR IGNORE INTO solicitudes_facturas (chat_id, texto, canal, usuario_id, empresa_id, origen_id) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(s.identificador, s.texto, s.canal, s.usuarioId, s.empresaId, s.origenId)
    .run();
  return r.meta.changes > 0;
}

async function responderTelegram(env: Env, chatId: string, texto: string): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: texto }),
  }).catch(() => undefined);
}

type Responder = (texto: string) => Promise<void>;

/**
 * Núcleo común de Telegram y WhatsApp: quién escribe, para qué empresa, y
 * encolar o explicar. El Worker nunca interpreta la solicitud; eso lo hace el
 * agente, probado en frío.
 */
type ResultadoMensaje = 'encolada' | 'duplicada' | 'atendida' | 'fallo';

/**
 * 'encolada': la solicitud quedó en D1 y se acusó recibo. 'duplicada': el
 * canal volvió a entregar un mensaje ya encolado; no se responde de nuevo.
 * 'atendida': no era una solicitud y se le explicó a quien escribió. 'fallo':
 * no se pudo encolar; el webhook debe responder un error para que el canal
 * reintente la entrega, nunca un 200 que la dé por recibida.
 */
async function atenderMensaje(
  env: Env,
  canal: 'telegram' | 'whatsapp',
  identificador: string,
  texto: string,
  responder: Responder,
  origenId: string | null,
): Promise<ResultadoMensaje> {
  // Remitentes desconocidos se ignoran en silencio (sin filtrar información).
  const remitente = await resolverRemitente(env, canal, identificador);
  if (!remitente) return 'atendida';

  if (esSolicitud(texto)) {
    let usuarioId: number | null = null;
    let empresaId: string | null = null;
    let textoSolicitud = texto;
    if (remitente.tipo === 'usuario') {
      usuarioId = remitente.id;
      if (remitente.empresas.length === 0) {
        await responder('No tienes empresas asignadas para pedir facturas. Pide a CTA que te agregue como SOLICITANTE.');
        return 'atendida';
      }
      const eleccion = elegirEmpresa(texto, remitente.empresas);
      if ('error' in eleccion) {
        await responder(eleccion.error);
        return 'atendida';
      }
      empresaId = eleccion.empresa;
      textoSolicitud = eleccion.texto;
    }
    try {
      const nueva = await encolarSolicitud(env, { canal, identificador, texto: textoSolicitud, usuarioId, empresaId, origenId });
      if (!nueva) return 'duplicada';
      await responder(
        textoSolicitud.startsWith('/cliente-nuevo')
          ? 'Solicitud recibida ✓\n\nEl agente dará de alta al cliente en el próximo ciclo (máximo 30 minutos) ' +
            'y te confirmará con qué código facturarle. Esto no emite ninguna factura.'
          : 'Solicitud recibida ✓\n\nEl agente la validará en el próximo ciclo (máximo 30 minutos) y enviará ' +
            'el resumen de la factura con su enlace de aprobación. Nada se emite sin aprobación.',
      );
    } catch (e) {
      // El detalle (mensaje crudo de D1) va al log del Worker, no al chat:
      // describe el esquema y la infraestructura, y al usuario no le sirve.
      console.error(`${canal}-webhook: no se pudo registrar la solicitud`, (e as Error).message);
      await responder('⚠️ No pude registrar la solicitud. Inténtalo de nuevo en unos minutos; si persiste, avisa a CTA.');
      return 'fallo';
    }
    return 'encolada';
  }

  if (texto === '/start' || texto === '/ayuda' || texto === '/help') {
    await responder(AYUDA);
    return 'atendida';
  }
  await responder(`No entendí ese mensaje.\n\n${AYUDA}`);
  return 'atendida';
}

async function telegramWebhook(req: Request, env: Env): Promise<Response> {
  // Telegram reintenta ante no-200: siempre respondemos 200 salvo auth inválida.
  if (req.method !== 'POST') return new Response('ok');
  const esperado = env.TELEGRAM_WEBHOOK_SECRET;
  const recibido = req.headers.get('x-telegram-bot-api-secret-token') ?? '';
  if (!esperado || !igualesTiempoConstante(recibido, esperado)) {
    return new Response('no autorizado', { status: 401 });
  }

  let update: { update_id?: number; message?: { text?: string; chat?: { id?: number | string } } };
  try {
    update = await req.json();
  } catch {
    return new Response('ok');
  }
  const texto = update.message?.text?.trim() ?? '';
  const chatId = String(update.message?.chat?.id ?? '');
  if (!texto || !chatId) return new Response('ok');
  const origenId = update.update_id !== undefined ? `telegram:${update.update_id}` : null;
  await atenderMensaje(env, 'telegram', chatId, texto, (t) => responderTelegram(env, chatId, t), origenId);
  return new Response('ok');
}

// ---------------------------------------------------------------- /whatsapp-webhook (Meta Cloud API)

async function responderWhatsApp(env: Env, numero: string, texto: string): Promise<void> {
  if (!env.WHATSAPP_TOKEN || !env.WHATSAPP_PHONE_ID) return;
  await fetch(`https://graph.facebook.com/v20.0/${env.WHATSAPP_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: numero, type: 'text', text: { body: texto } }),
  }).catch(() => undefined);
}

/** Meta firma el cuerpo crudo con el secreto de la app: `X-Hub-Signature-256: sha256=<hex>`. */
async function firmaValida(env: Env, cuerpo: string, cabecera: string | null): Promise<boolean> {
  if (!env.WHATSAPP_APP_SECRET || !cabecera?.startsWith('sha256=')) return false;
  const clave = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.WHATSAPP_APP_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const firma = await crypto.subtle.sign('HMAC', clave, new TextEncoder().encode(cuerpo));
  const hex = [...new Uint8Array(firma)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return igualesTiempoConstante(hex, cabecera.slice('sha256='.length).toLowerCase());
}

interface MensajeWhatsApp {
  id?: string;
  from?: string;
  type?: string;
  text?: { body?: string };
}


function mensajesDe(cuerpo: unknown): MensajeWhatsApp[] {
  const entradas = (cuerpo as { entry?: { changes?: { value?: { messages?: MensajeWhatsApp[] } }[] }[] })?.entry ?? [];
  return entradas.flatMap((e) => (e.changes ?? []).flatMap((c) => c.value?.messages ?? []));
}

async function whatsappWebhook(req: Request, env: Env): Promise<Response> {
  if (req.method === 'GET') {
    const url = new URL(req.url);
    const ok =
      url.searchParams.get('hub.mode') === 'subscribe' &&
      !!env.WHATSAPP_VERIFY_TOKEN &&
      igualesTiempoConstante(url.searchParams.get('hub.verify_token') ?? '', env.WHATSAPP_VERIFY_TOKEN);
    return ok ? new Response(url.searchParams.get('hub.challenge') ?? '', { status: 200 }) : new Response('no autorizado', { status: 403 });
  }
  if (req.method !== 'POST') return new Response('ok');
  const cuerpo = await req.text();
  if (!(await firmaValida(env, cuerpo, req.headers.get('x-hub-signature-256')))) {
    return new Response('no autorizado', { status: 401 });
  }
  let datos: unknown;
  try {
    datos = JSON.parse(cuerpo);
  } catch {
    return new Response('ok');
  }
  // Meta reintenta ante no-200. Las notificaciones de estado y lo que no sea
  // texto se aceptan igual; pero si una solicitud no se pudo encolar se
  // responde error a propósito, para que Meta la vuelva a entregar (el índice
  // único de origen_id evita que un reintento de un mensaje ya encolado
  // duplique la solicitud).
  let fallos = 0;
  for (const m of mensajesDe(datos)) {
    const numero = m.from?.replace(/\D/g, '') ?? '';
    if (!numero) continue;
    const responder: Responder = (t) => responderWhatsApp(env, numero, t);
    if (m.type !== 'text' || !m.text?.body?.trim()) {
      if (await resolverRemitente(env, 'whatsapp', numero)) await responder('Solo entiendo mensajes de texto: escríbeme la factura que necesitas.');
      continue;
    }
    const origenId = m.id ? `whatsapp:${m.id}` : null;
    if ((await atenderMensaje(env, 'whatsapp', numero, m.text.body.trim(), responder, origenId)) === 'fallo') fallos++;
  }
  return fallos > 0 ? new Response('reintentar', { status: 500 }) : new Response('ok');
}

// ---------------------------------------------------------------- /api (privada)

interface LineaPayload {
  cobro_id: string;
  descripcion: string;
  moneda: string;
  monto_neto_original: number;
  cantidad: number;
  precio_unitario_clp: number;
  total_linea_clp: number;
}

interface PayloadFactura {
  factura_id: string;
  empresa_id?: string;
  lineas: LineaPayload[];
}

// Sin esto, un payload sin `lineas` reventaba en `payload.lineas.map` con 500.
function validarPayloadFactura(payloadTexto: string): PayloadFactura {
  let payload: unknown;
  try {
    payload = JSON.parse(payloadTexto);
  } catch {
    throw new ErrorEntrada('payload no es JSON');
  }
  const p = payload as Partial<PayloadFactura> | null;
  if (typeof p?.factura_id !== 'string' || !p.factura_id) throw new ErrorEntrada('payload sin factura_id');
  if (!Array.isArray(p.lineas) || p.lineas.length === 0) throw new ErrorEntrada('payload sin lineas');
  return p as PayloadFactura;
}

/** Ex RPC crear_factura: factura + líneas + evento de creación en UNA transacción (batch). */
export async function crearFactura(db: D1Database, payloadTexto: string, hash: string): Promise<'ok' | 'FACTURA_DUPLICADA'> {
  if (typeof payloadTexto !== 'string' || typeof hash !== 'string' || !hash) {
    throw new ErrorEntrada('crear-factura exige payload (texto) y hash');
  }
  const payload = validarPayloadFactura(payloadTexto);
  const id = payload.factura_id;
  const existe = await db.prepare('SELECT 1 AS x FROM invoice_runs WHERE factura_id = ?').bind(id).first();
  if (existe) return 'FACTURA_DUPLICADA';
  const sentencias = [
    // empresa_id se copia del payload para filtrar la auditoría por emisor sin abrir cada JSON.
    db.prepare("INSERT INTO invoice_runs (factura_id, estado, payload_json, payload_hash, empresa_id) VALUES (?, 'BORRADOR', ?, ?, ?)").bind(id, payloadTexto, hash, payload.empresa_id ?? null),
    ...payload.lineas.map((l) =>
      db
        .prepare(
          `INSERT INTO invoice_lines (factura_id, cobro_id, descripcion, moneda, monto_neto_original, cantidad, precio_unitario_clp, total_linea_clp)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(id, l.cobro_id, l.descripcion, l.moneda, l.monto_neto_original, l.cantidad, l.precio_unitario_clp, l.total_linea_clp),
    ),
    db.prepare("INSERT INTO state_events (factura_id, desde, hacia, detalle) VALUES (?, NULL, 'BORRADOR', 'creación')").bind(id),
  ];
  try {
    await db.batch(sentencias);
  } catch (e) {
    // Carrera entre el SELECT y el batch: la PK lo detecta y el batch se revierte entero.
    if (/UNIQUE constraint failed: invoice_runs\.factura_id/i.test((e as Error).message)) return 'FACTURA_DUPLICADA';
    throw e;
  }
  return 'ok';
}

/**
 * Ex RPC registrar_transicion: compare-and-swap atómico. El evento se inserta
 * SOLO si el estado actual es `desde`, y el UPDATE exige lo mismo; ambos van
 * en el mismo batch (transacción), así que o pasan los dos o ninguno.
 */
export async function registrarTransicion(
  db: D1Database,
  facturaId: string,
  desde: string,
  hacia: string,
  detalle: string,
): Promise<'ok' | 'TRANSICION_CONCURRENTE'> {
  const [insercion, actualizacion] = await db.batch([
    db
      .prepare(
        `INSERT INTO state_events (factura_id, desde, hacia, detalle)
         SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM invoice_runs WHERE factura_id = ? AND estado = ?)`,
      )
      .bind(facturaId, desde, hacia, detalle, facturaId, desde),
    db.prepare('UPDATE invoice_runs SET estado = ? WHERE factura_id = ? AND estado = ?').bind(hacia, facturaId, desde),
  ]);
  if (actualizacion?.meta.changes !== 1 || insercion?.meta.changes !== 1) return 'TRANSICION_CONCURRENTE';
  return 'ok';
}

function validarClavePdf(clave: string | null): string {
  if (!clave || clave.startsWith('/') || clave.includes('..') || !clave.endsWith('.pdf')) {
    throw new ErrorEntrada('clave de PDF inválida');
  }
  return clave;
}

async function api(req: Request, env: Env, ruta: string): Promise<Response> {
  const auth = req.headers.get('authorization') ?? '';
  if (!env.AGENT_API_TOKEN || !igualesTiempoConstante(auth, `Bearer ${env.AGENT_API_TOKEN}`)) {
    return json({ error: 'no autorizado' }, 401);
  }
  try {
    // Solo consultas del catálogo, por nombre: el token del agente ya no
    // equivale a SQL libre sobre D1 (etapa 5 del plan multi-emisor).
    if (ruta === '/api/consulta' && req.method === 'POST') {
      const { consulta, params } = await leerJson<{ consulta?: unknown; params?: unknown }>(req);
      if (!esNombreConsulta(consulta)) throw new ErrorEntrada('consulta desconocida');
      if (params !== undefined && !Array.isArray(params)) throw new ErrorEntrada('params debe ser una lista');
      const r = await env.DB.prepare(CONSULTAS[consulta]).bind(...((params as unknown[] | undefined) ?? [])).all();
      return json({ results: r.results, changes: r.meta.changes });
    }
    if (ruta === '/api/crear-factura' && req.method === 'POST') {
      const { payload, hash } = await leerJson<{ payload: string; hash: string }>(req);
      const r = await crearFactura(env.DB, payload, hash);
      return r === 'ok' ? json({ ok: true }) : json({ error: r }, 409);
    }
    if (ruta === '/api/registrar-transicion' && req.method === 'POST') {
      const b = await leerJson<{ factura_id: string; desde: string; hacia: string; detalle: string }>(req);
      const r = await registrarTransicion(env.DB, b.factura_id, b.desde, b.hacia, b.detalle);
      return r === 'ok' ? json({ ok: true }) : json({ error: r }, 409);
    }
    if (ruta === '/api/gate/aprobadas-pendientes' && req.method === 'GET') {
      const r = await env.DB.prepare('SELECT factura_id FROM facturas_aprobadas_pendientes ORDER BY factura_id').all();
      return json(r.results);
    }
    if (ruta === '/api/gate/solicitudes-nuevas' && req.method === 'GET') {
      const r = await env.DB.prepare("SELECT id FROM solicitudes_facturas WHERE estado = 'NUEVA' ORDER BY id").all();
      return json(r.results);
    }
    if (ruta === '/api/pdf') {
      const clave = validarClavePdf(new URL(req.url).searchParams.get('key'));
      if (req.method === 'PUT') {
        const datos = await req.arrayBuffer();
        const cabecera = new TextDecoder('latin1').decode(new Uint8Array(datos).subarray(0, 5));
        if (!cabecera.startsWith('%PDF')) return json({ error: 'El contenido no es un PDF' }, 400);
        // Equivalente a upsert:false — un folio confirmado jamás se sobrescribe.
        // La precondición la evalúa R2 en el mismo put: un `head` previo dejaba
        // una ventana en la que dos escritores podían pasar y "ganaba el último".
        const puesto = await env.PDFS.put(clave, datos, {
          onlyIf: { etagDoesNotMatch: '*' },
          httpMetadata: { contentType: 'application/pdf' },
        });
        if (puesto === null) return json({ error: 'YA_EXISTE' }, 409);
        return json({ ok: true, key: clave });
      }
      if (req.method === 'GET') {
        const obj = await env.PDFS.get(clave);
        if (!obj) return json({ error: 'NO_EXISTE' }, 404);
        return new Response(await obj.arrayBuffer(), { headers: { 'Content-Type': 'application/pdf' } });
      }
    }
    return json({ error: 'ruta no encontrada' }, 404);
  } catch (e) {
    if (e instanceof ErrorEntrada) return json({ error: e.message }, 400);
    return json({ error: (e as Error).message }, 500);
  }
}

// ---------------------------------------------------------------- router

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const ruta = new URL(req.url).pathname.replace(/\/+$/, '') || '/';
    if (ruta === '/aprobar') return aprobar(req, env);
    if (ruta === '/telegram-webhook') return telegramWebhook(req, env);
    if (ruta === '/whatsapp-webhook') return whatsappWebhook(req, env);
    if (ruta.startsWith('/api/v1/')) return apiV1(req, env, ruta);
    if (ruta.startsWith('/api/')) return api(req, env, ruta);
    return new Response('agente-factura-sii', { status: 404 });
  },
};
