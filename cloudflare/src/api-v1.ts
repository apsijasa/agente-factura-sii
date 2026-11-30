// cloudflare/src/api-v1.ts
// API para el panel de Control Contable (edig). Es un cliente más de la
// plataforma, como los bots: un token propio (EDIG_API_TOKEN, distinto del del
// agente) y, en cada llamada, el RUT del usuario de edig (X-Usuario-Rut), que
// se cruza con la tabla usuarios y sus membresías. Toda ruta va bajo una
// empresa, nunca hay SQL arbitrario, y aprobar aquí pasa por las mismas
// comprobaciones que el enlace (/aprobar): hash vigente, estado pendiente y
// aprobador activo de ESA empresa.
import type { D1Database, Env } from './index.js';

type Respuesta = Response;

const json = (cuerpo: unknown, estado = 200): Respuesta =>
  new Response(JSON.stringify(cuerpo), { status: estado, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
const ok = (data: unknown): Respuesta => json({ ok: true, data });
const falla = (error: string, estado: number): Respuesta => json({ ok: false, error }, estado);

function igualesTiempoConstante(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let distinto = 0;
  for (let i = 0; i < a.length; i++) distinto |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return distinto === 0;
}

/** Misma normalización que el dominio: sin puntos ni espacios, DV en mayúscula, con guion. */
function normalizarRut(valor: string): string | null {
  const limpio = valor.replace(/[.\s]/g, '').toUpperCase();
  const m = /^(\d{1,8})-?([\dK])$/.exec(limpio);
  return m ? `${m[1]}-${m[2]}` : null;
}

interface UsuarioV1 {
  id: number;
  activo: number;
}
interface EmpresaV1 {
  empresa_id: string;
  rut: string;
  razon_social: string;
}

async function usuarioPorRut(db: D1Database, rut: string): Promise<UsuarioV1 | null> {
  return db.prepare('SELECT id, activo FROM usuarios WHERE rut = ?').bind(rut).first<UsuarioV1>();
}

async function rolesEn(db: D1Database, usuarioId: number, empresaId: string): Promise<string[]> {
  const r = await db.prepare('SELECT rol FROM membresias WHERE usuario_id = ? AND empresa_id = ? ORDER BY rol').bind(usuarioId, empresaId).all<{ rol: string }>();
  return r.results.map((x) => x.rol);
}

async function misEmpresas(db: D1Database, usuario: UsuarioV1 | null): Promise<Respuesta> {
  if (!usuario || usuario.activo !== 1) return ok([]);
  const r = await db
    .prepare(
      `SELECT e.empresa_id, e.rut, e.razon_social, m.rol FROM membresias m JOIN empresas e ON e.empresa_id = m.empresa_id
       WHERE m.usuario_id = ? ORDER BY e.empresa_id, m.rol`,
    )
    .bind(usuario.id)
    .all<EmpresaV1 & { rol: string }>();
  const porEmpresa = new Map<string, EmpresaV1 & { roles: string[] }>();
  for (const fila of r.results) {
    const actual = porEmpresa.get(fila.empresa_id) ?? { empresa_id: fila.empresa_id, rut: fila.rut, razon_social: fila.razon_social, roles: [] };
    porEmpresa.set(fila.empresa_id, { ...actual, roles: [...actual.roles, fila.rol] });
  }
  return ok([...porEmpresa.values()]);
}

interface FilaFactura {
  factura_id: string;
  estado: string;
  folio_sii: string | null;
  pdf_path: string | null;
  payload_hash: string;
  payload_json: string;
  creado_en: string;
}

interface Payload {
  destinatarios?: string[];
  razon_social_cliente: string;
  rut_cliente: string;
  neto_clp: number;
  total_clp: number;
  fecha_emision: string;
  periodo: string;
  lineas: { descripcion: string }[];
}

function resumen(f: FilaFactura, puedeAprobar: boolean, aprobacion: { actor: string; aprobado_en: string } | null): Record<string, unknown> {
  const p = JSON.parse(f.payload_json) as Payload;
  return {
    factura_id: f.factura_id,
    estado: f.estado,
    folio_sii: f.folio_sii,
    creado_en: f.creado_en,
    cliente: p.razon_social_cliente,
    rut_cliente: p.rut_cliente,
    neto_clp: p.neto_clp,
    total_clp: p.total_clp,
    fecha_emision: p.fecha_emision,
    periodo: p.periodo,
    glosa: p.lineas.map((l) => l.descripcion).join(' · '),
    destinatarios: p.destinatarios ?? [],
    tiene_pdf: Boolean(f.pdf_path),
    payload_hash: f.payload_hash,
    puede_aprobar: puedeAprobar && f.estado === 'PENDIENTE_APROBACION',
    aprobada_por: aprobacion?.actor ?? null,
    aprobada_en: aprobacion?.aprobado_en ?? null,
  };
}

const COLUMNAS_FACTURA = 'factura_id, estado, folio_sii, pdf_path, payload_hash, payload_json, creado_en';

async function listarFacturas(db: D1Database, empresa: EmpresaV1, roles: string[], limite: number): Promise<Respuesta> {
  const r = await db
    .prepare(
      `SELECT ${COLUMNAS_FACTURA} FROM invoice_runs
       WHERE COALESCE(empresa_id, json_extract(payload_json, '$.empresa_id')) = ? ORDER BY creado_en DESC LIMIT ?`,
    )
    .bind(empresa.empresa_id, limite)
    .all<FilaFactura>();
  const aprobaciones = await db.prepare('SELECT factura_id, actor, aprobado_en FROM approvals').all<{ factura_id: string; actor: string; aprobado_en: string }>();
  const porFactura = new Map(aprobaciones.results.map((a) => [a.factura_id, a]));
  return ok(r.results.map((f) => resumen(f, roles.includes('APROBADOR'), porFactura.get(f.factura_id) ?? null)));
}

async function facturaDe(db: D1Database, empresa: EmpresaV1, facturaId: string): Promise<FilaFactura | null> {
  return db
    .prepare(`SELECT ${COLUMNAS_FACTURA} FROM invoice_runs WHERE factura_id = ? AND COALESCE(empresa_id, json_extract(payload_json, '$.empresa_id')) = ?`)
    .bind(facturaId, empresa.empresa_id)
    .first<FilaFactura>();
}

async function detalleFactura(db: D1Database, empresa: EmpresaV1, roles: string[], facturaId: string): Promise<Respuesta> {
  const f = await facturaDe(db, empresa, facturaId);
  if (!f) return falla('Factura no encontrada en esta empresa', 404);
  const [eventos, aprobacion] = await Promise.all([
    db.prepare('SELECT desde, hacia, detalle, creado_en FROM state_events WHERE factura_id = ? ORDER BY id').bind(facturaId).all(),
    db.prepare('SELECT actor, payload_hash, aprobado_en FROM approvals WHERE factura_id = ?').bind(facturaId).first<{ actor: string; aprobado_en: string }>(),
  ]);
  return ok({ ...resumen(f, roles.includes('APROBADOR'), aprobacion), payload: JSON.parse(f.payload_json), eventos: eventos.results, aprobacion });
}

async function aprobarFactura(db: D1Database, empresa: EmpresaV1, usuario: UsuarioV1, roles: string[], facturaId: string, req: Request): Promise<Respuesta> {
  if (!roles.includes('APROBADOR') || usuario.activo !== 1) return falla('Solo un aprobador vigente de la empresa puede aprobar', 403);
  const cuerpo = (await req.json().catch(() => null)) as { payload_hash?: string } | null;
  if (!cuerpo?.payload_hash) return falla('Falta payload_hash: la aprobación va ligada al contenido exacto que se vio', 400);
  const f = await facturaDe(db, empresa, facturaId);
  if (!f) return falla('Factura no encontrada en esta empresa', 404);
  if (f.estado !== 'PENDIENTE_APROBACION') return falla(`La factura está en ${f.estado}; ya no espera aprobación`, 409);
  if (f.payload_hash !== cuerpo.payload_hash) return falla('El contenido de la factura cambió desde que la viste; recárgala antes de aprobar', 409);
  await db
    .prepare(
      `INSERT INTO approvals (factura_id, actor, payload_hash, aprobado_en) VALUES (?, ?, ?, ?)
       ON CONFLICT(factura_id) DO UPDATE SET actor = excluded.actor, payload_hash = excluded.payload_hash, aprobado_en = excluded.aprobado_en`,
    )
    .bind(facturaId, `usuario:${usuario.id}`, f.payload_hash, new Date().toISOString())
    .run();
  return ok({ aprobada: true });
}

async function pdfDe(env: Env, empresa: EmpresaV1, facturaId: string): Promise<Respuesta> {
  const f = await facturaDe(env.DB, empresa, facturaId);
  if (!f?.pdf_path) return falla('La factura no tiene PDF todavía', 404);
  const clave = f.pdf_path.replace(/^(r2|supabase):\/\/facturas\//, '');
  const obj = await env.PDFS.get(clave);
  if (!obj) return falla('PDF no disponible', 404);
  return new Response(await obj.arrayBuffer(), { headers: { 'Content-Type': 'application/pdf' } });
}

/**
 * Solicitud estructurada del panel: campos sueltos, nunca una frase que el
 * agente tenga que volver a interpretar (una glosa con un correo cambiaba el
 * destinatario; una razón social con "por" se truncaba: Codex 30-11-2026). Se
 * guarda como JSON en `texto`; el agente la valida con el esquema del dominio
 * (RUT con dígito verificador, correo, monto, glosa) antes de preparar nada.
 */
interface SolicitudEstructurada {
  receptor:
    | { tipo: 'rut'; rut: string; email: string | null; razonSocial: string | null }
    | { tipo: 'existente'; clienteTexto: string; email: string | null };
  moneda: 'CLP' | 'UF';
  monto: number;
  glosa: string;
}

const textoCorto = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const textoOpcional = (v: unknown, max: number): v is string | null => v === null || textoCorto(v, max);

function solicitudEstructurada(cuerpo: unknown): SolicitudEstructurada | string {
  const s = cuerpo as Partial<SolicitudEstructurada> | null;
  const r = s?.receptor as Record<string, unknown> | undefined;
  if (!s || !r) return 'Falta el receptor';
  let receptor: SolicitudEstructurada['receptor'];
  if (r['tipo'] === 'rut') {
    if (!textoCorto(r['rut'], 20)) return 'Falta el RUT del cliente';
    if (!textoOpcional(r['email'], 200) || !textoOpcional(r['razonSocial'], 200)) return 'Correo o razón social inválidos';
    receptor = { tipo: 'rut', rut: r['rut'].trim(), email: r['email'], razonSocial: r['razonSocial'] };
  } else if (r['tipo'] === 'existente') {
    if (!textoCorto(r['clienteTexto'], 200)) return 'Falta el cliente';
    if (!textoOpcional(r['email'], 200)) return 'Correo inválido';
    receptor = { tipo: 'existente', clienteTexto: r['clienteTexto'].trim(), email: r['email'] };
  } else {
    return 'El receptor debe ser por RUT o un cliente registrado';
  }
  if (s.moneda !== 'CLP' && s.moneda !== 'UF') return 'La moneda debe ser CLP o UF';
  if (typeof s.monto !== 'number' || !Number.isFinite(s.monto) || s.monto <= 0) return 'El monto debe ser un número positivo';
  if (s.moneda === 'CLP' && !Number.isInteger(s.monto)) return 'El monto en pesos debe ser entero';
  if (!textoCorto(s.glosa, 300) || s.glosa.trim().length < 3) return 'Describe el servicio (3 a 300 caracteres)';
  return { receptor, moneda: s.moneda, monto: s.monto, glosa: s.glosa.trim() };
}

async function solicitar(db: D1Database, empresa: EmpresaV1, usuario: UsuarioV1, roles: string[], req: Request): Promise<Respuesta> {
  if (!roles.includes('SOLICITANTE') || usuario.activo !== 1) return falla('No puedes pedir facturas para esta empresa', 403);
  const cuerpo = (await req.json().catch(() => null)) as { texto?: unknown; solicitud?: unknown } | null;
  let texto: string;
  if (cuerpo?.solicitud !== undefined) {
    const s = solicitudEstructurada(cuerpo.solicitud);
    if (typeof s === 'string') return falla(s, 400);
    texto = JSON.stringify(s);
  } else {
    texto = typeof cuerpo?.texto === 'string' ? cuerpo.texto.trim() : '';
    if (texto.length < 5 || texto.length > 1000) return falla('Escribe la solicitud (entre 5 y 1000 caracteres)', 400);
    if (texto.startsWith('{')) return falla('Una solicitud estructurada va en el campo solicitud, no en texto', 400);
  }
  const r = await db
    .prepare("INSERT INTO solicitudes_facturas (chat_id, texto, canal, usuario_id, empresa_id) VALUES (?, ?, 'web', ?, ?) RETURNING id")
    .bind(`web:${usuario.id}`, texto, usuario.id, empresa.empresa_id)
    .all<{ id: number }>();
  return ok({ id: r.results[0]?.id ?? null });
}

async function listarSolicitudes(db: D1Database, empresa: EmpresaV1, usuario: UsuarioV1, limite: number): Promise<Respuesta> {
  const r = await db
    .prepare('SELECT id, texto, estado, error, factura_id, creado_en, procesado_en FROM solicitudes_facturas WHERE empresa_id = ? AND usuario_id = ? ORDER BY id DESC LIMIT ?')
    .bind(empresa.empresa_id, usuario.id, limite)
    .all();
  return ok(r.results);
}

async function receptores(db: D1Database, empresa: EmpresaV1): Promise<Respuesta> {
  const r = await db
    .prepare('SELECT cliente_id, rut, razon_social, email_facturacion, activo FROM clientes WHERE empresa_id = ? ORDER BY cliente_id')
    .bind(empresa.empresa_id)
    .all();
  return ok(r.results);
}

async function cobros(db: D1Database, empresa: EmpresaV1): Promise<Respuesta> {
  const r = await db
    .prepare('SELECT cobro_id, cliente_id, descripcion_servicio, moneda, monto_neto, dia_emision, forma_pago, fecha_inicio, fecha_fin, activo FROM cobros_recurrentes WHERE empresa_id = ? ORDER BY cobro_id')
    .bind(empresa.empresa_id)
    .all();
  return ok(r.results);
}

/** Despacho de las rutas bajo una empresa; el usuario ya es miembro. */
async function rutaDeEmpresa(req: Request, env: Env, empresa: EmpresaV1, usuario: UsuarioV1, roles: string[], resto: string[]): Promise<Respuesta> {
  const url = new URL(req.url);
  // Un LIMIT negativo en SQLite es "sin límite": se exige 1..500 (Codex 30-11-2026).
  const limiteCrudo = url.searchParams.get('limite');
  const limite = limiteCrudo === null ? 100 : Number(limiteCrudo);
  if (!Number.isInteger(limite) || limite < 1 || limite > 500) return falla('limite debe ser un entero entre 1 y 500', 400);
  const [recurso, id, accion] = resto;
  if (recurso === 'facturas' && !id && req.method === 'GET') return listarFacturas(env.DB, empresa, roles, limite);
  if (recurso === 'facturas' && id) {
    const facturaId = decodeURIComponent(id);
    if (!accion && req.method === 'GET') return detalleFactura(env.DB, empresa, roles, facturaId);
    if (accion === 'pdf' && req.method === 'GET') return pdfDe(env, empresa, facturaId);
    if (accion === 'aprobar' && req.method === 'POST') return aprobarFactura(env.DB, empresa, usuario, roles, facturaId, req);
  }
  if (recurso === 'solicitudes' && req.method === 'POST') return solicitar(env.DB, empresa, usuario, roles, req);
  if (recurso === 'solicitudes' && req.method === 'GET') return listarSolicitudes(env.DB, empresa, usuario, limite);
  if (recurso === 'receptores' && req.method === 'GET') return receptores(env.DB, empresa);
  if (recurso === 'cobros' && req.method === 'GET') return cobros(env.DB, empresa);
  return falla('ruta no encontrada', 404);
}

export async function apiV1(req: Request, env: Env, ruta: string): Promise<Respuesta> {
  const auth = req.headers.get('authorization') ?? '';
  if (!env.EDIG_API_TOKEN || !igualesTiempoConstante(auth, `Bearer ${env.EDIG_API_TOKEN}`)) return falla('no autorizado', 401);
  const rutUsuario = normalizarRut(req.headers.get('x-usuario-rut') ?? '');
  if (!rutUsuario) return falla('Falta X-Usuario-Rut (RUT del usuario de edig)', 400);
  const usuario = await usuarioPorRut(env.DB, rutUsuario);
  const partes = ruta.split('/').filter(Boolean).slice(2); // ['api','v1', ...]

  if (partes[0] === 'mis-empresas' && req.method === 'GET') return misEmpresas(env.DB, usuario);
  if (partes[0] !== 'empresas' || !partes[1]) return falla('ruta no encontrada', 404);

  const rutEmpresa = normalizarRut(decodeURIComponent(partes[1]));
  const empresa = rutEmpresa
    ? await env.DB.prepare('SELECT empresa_id, rut, razon_social FROM empresas WHERE rut = ?').bind(rutEmpresa).first<EmpresaV1>()
    : null;
  if (!empresa) return falla('Empresa no encontrada', 404);
  if (!usuario || usuario.activo !== 1) return falla('No eres miembro de esta empresa', 403);
  const roles = await rolesEn(env.DB, usuario.id, empresa.empresa_id);
  if (roles.length === 0) return falla('No eres miembro de esta empresa', 403);
  try {
    return await rutaDeEmpresa(req, env, empresa, usuario, roles, partes.slice(2));
  } catch (e) {
    return falla((e as Error).message, 500);
  }
}
