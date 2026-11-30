// src/cli/comandos.ts
import { hashPayload } from '../domain/hash.js';
import { agruparCobros } from '../domain/agrupacion.js';
import { construirPayload } from '../domain/motor.js';
import type { Cliente, Empresa, InvoicePayload } from '../domain/tipos.js';
import type { FilaFacturasExcel } from '../adapters/excel/excel-adapter.js';
import type { IMaestros } from '../store/maestros.js';
import type { UfProvider } from '../adapters/uf/uf-provider.js';
import { EmisionConfirmadaSinPdfError, type ISiiAdapter } from '../adapters/sii/sii-adapter.js';
import type { MailService } from '../services/correo.js';
import { resumenAprobacion, type IAprobacion } from '../services/aprobacion.js';
import { crearToken } from '../services/token-aprobacion.js';
import type { CanalNotificacion, Destino } from '../services/notificador.js';
import type { Usuario } from '../store/usuarios-d1.js';
import { interpretarConRespaldo, type ExtractorSolicitud } from '../services/interprete-claude.js';
import {
  carpetaDesdeRazonSocial,
  parsearSolicitudCliente,
  resolverCliente,
  siguienteClienteId,
  type SolicitudClienteParseada,
} from '../services/solicitudes.js';
import type { RepoSolicitudes, SolicitudFactura } from '../store/solicitudes-supabase.js';
import { periodoDe } from '../domain/fechas.js';
import type { CobroRecurrente, ReceptorSolicitado } from '../domain/tipos.js';
import type { GrupoFacturable } from '../domain/agrupacion.js';
import type { AlmacenPdf } from '../services/almacen-pdf.js';
import { filaExcelDesdePayload } from '../store/facturas-repository.js';
import type { IAuditStore } from '../store/audit-store.js';
import { logger } from '../services/logger.js';

export interface Dependencias {
  store: IAuditStore;
  /** Empresas, clientes y cobros (libro de OneDrive o D1) y el espejo de facturas si lo hay. */
  maestros: IMaestros;
  uf: UfProvider;
  sii: ISiiAdapter;
  correo: MailService;
  aprobacion: IAprobacion;
  pdfs: AlmacenPdf;
  hoy: () => string;
  /** Respaldo con Claude para frases que las reglas no entienden; null si no hay ANTHROPIC_API_KEY. */
  extractor: ExtractorSolicitud | null;
}

/**
 * Clientes por empresa, leídos una sola vez por corrida. El libro no distingue
 * empresa (tblClientes es global): ahí la lista es una sola, o dos altas del
 * mismo lote para empresas distintas sacarían el mismo correlativo.
 */
async function clientesDe(deps: Dependencias, cache: Map<string, Cliente[]>, empresaId: string): Promise<Cliente[]> {
  const clave = deps.maestros.origen === 'excel' ? '*' : empresaId;
  const en = cache.get(clave);
  if (en) return en;
  const clientes = await deps.maestros.listarClientes(empresaId);
  cache.set(clave, clientes);
  return clientes;
}

export interface ResultadoPrepare {
  preparadas: string[];
  omitidas: string[];
  bloqueadas: string[];
  atrasadas: string[];
}

export async function ejecutarPrepare(deps: Dependencias, fecha?: string): Promise<ResultadoPrepare> {
  const fechaObjetivo = fecha ?? deps.hoy();
  const empresas = await deps.maestros.listarEmpresas();
  const cobros = await deps.maestros.listarCobros();
  const clientesPorEmpresa = new Map<string, Cliente[]>();

  const { grupos, bloqueados, atrasados } = agruparCobros(cobros, fechaObjetivo, deps.hoy());
  const resultado: ResultadoPrepare = {
    preparadas: [],
    omitidas: [],
    bloqueadas: bloqueados.map((b) => `${b.empresaId}/${b.clienteId}: ${b.motivo}`),
    atrasadas: atrasados.map((a) => `${a.empresaId}/${a.clienteId}: ${a.motivo}`),
  };

  for (const grupo of grupos) {
    if (await deps.store.obtenerFactura(grupo.clave)) {
      resultado.omitidas.push(grupo.clave);
      continue;
    }
    const empresa = empresas.find((e) => e.empresa_id === grupo.empresaId && e.activo);
    const cliente = (await clientesDe(deps, clientesPorEmpresa, grupo.empresaId)).find(
      (c) => c.cliente_id === grupo.clienteId && c.activo,
    );
    if (!empresa || !cliente) {
      throw new Error(`Datos maestros incompletos para el grupo ${grupo.clave}`);
    }
    const requiereUf = grupo.cobros.some((c) => c.moneda === 'UF');
    const uf = requiereUf ? await deps.uf.obtenerValorUf(grupo.fechaProgramada) : null;
    const payload = construirPayload(grupo, empresa, cliente, uf?.valor ?? null);
    await deps.store.crearFactura(payload, hashPayload(payload));
    // Diseño §5 UfProvider: la procedencia del valor UF (valor, fecha, URL de
    // origen y momento de consulta) queda auditada en state_events.
    const detalle = uf
      ? `preparación en simulación; UF ${uf.valor} (${uf.fecha}) de ${uf.url} consultada ${uf.consultadoEn}`
      : 'preparación en simulación';
    if (uf) logger.info({ facturaId: payload.factura_id, uf }, 'valor UF registrado con procedencia');
    await deps.store.registrarTransicion(payload.factura_id, 'PENDIENTE_APROBACION', detalle);
    await deps.maestros.reflejarFactura(filaExcelDesdePayload(payload, 'PENDIENTE_APROBACION'));
    resultado.preparadas.push(payload.factura_id);
  }

  logger.info({ resultado }, 'prepare completado');
  return resultado;
}

/**
 * Refleja cambios en el espejo dentro de una rama de error SIN enmascarar el
 * error original: si el espejo falla, se registra una advertencia (redactada
 * por el hook del logger) y el flujo continúa hacia el rethrow del error real.
 */
async function reflejarError(deps: Dependencias, facturaId: string, cambios: Partial<FilaFacturasExcel>): Promise<void> {
  try {
    await deps.maestros.actualizarFactura(facturaId, cambios);
  } catch (error) {
    logger.warn(`No se pudo reflejar ${facturaId} en el espejo: ${(error as Error).message}`);
  }
}

async function payloadDesdeStore(deps: Dependencias, facturaId: string): Promise<InvoicePayload> {
  const fila = await deps.store.obtenerFactura(facturaId);
  if (!fila) throw new Error(`Factura no encontrada: ${facturaId}`);
  const payload = JSON.parse(fila.payload_json) as Partial<InvoicePayload>;
  // Un payload guardado por una versión anterior conserva su hash y su
  // aprobación, pero le faltan campos que el adapter necesita: no se emite a
  // ciegas, se cancela y se vuelve a preparar (y a aprobar).
  if (!('ciudad_emisor' in payload)) {
    throw new Error(
      `La factura ${facturaId} se preparó con una versión anterior del agente (sin ciudad_emisor); ` +
        'cancélela con `cancel` y vuelva a prepararla para que se apruebe de nuevo.',
    );
  }
  return payload as InvoicePayload;
}

export async function ejecutarPreviewSii(deps: Dependencias, facturaId: string): Promise<void> {
  const fila = await deps.store.obtenerFactura(facturaId);
  if (!fila) throw new Error(`Factura no encontrada: ${facturaId}`);
  const payload = await payloadDesdeStore(deps, facturaId);
  if (hashPayload(payload) !== fila.payload_hash) {
    throw new Error('El payload cambió desde la preparación; regenerar con prepare');
  }
  await deps.sii.abrirYPreparar(payload);
  const preview = await deps.sii.extraerPreview(payload);
  if (!preview.coinciden) {
    await deps.store.registrarTransicion(facturaId, 'REQUIERE_REVISION', preview.diferencias.join(' | '));
    await reflejarError(deps, facturaId, { estado: 'REQUIERE_REVISION', error: preview.diferencias.join(' | ') });
    throw new Error(`Los totales del SII no coinciden: ${preview.diferencias.join(' | ')}`);
  }
  logger.info({ facturaId, totales: preview.totales }, 'vista previa SII coincide; detenido antes de emitir');
}

export async function ejecutarEmit(deps: Dependencias, facturaId: string): Promise<void> {
  const fila = await deps.store.obtenerFactura(facturaId);
  if (!fila) throw new Error(`Factura no encontrada: ${facturaId}`);
  if (fila.estado !== 'PENDIENTE_APROBACION') {
    throw new Error(`La factura está en ${fila.estado}; emit exige PENDIENTE_APROBACION`);
  }
  const payload = await payloadDesdeStore(deps, facturaId);
  if (hashPayload(payload) !== fila.payload_hash) {
    throw new Error('El payload cambió desde la preparación; regenerar con prepare');
  }

  const carpeta = payload.nombre_carpeta;
  const rutaPrevista = deps.pdfs.rutaPrevista(payload.empresa_id, carpeta, payload.fecha_emision);

  await deps.sii.abrirYPreparar(payload);
  const preview = await deps.sii.extraerPreview(payload);
  if (!preview.coinciden) {
    await deps.store.registrarTransicion(facturaId, 'REQUIERE_REVISION', preview.diferencias.join(' | '));
    await reflejarError(deps, facturaId, { estado: 'REQUIERE_REVISION', error: preview.diferencias.join(' | ') });
    throw new Error(`Los totales del SII no coinciden; REQUIERE_REVISION: ${preview.diferencias.join(' | ')}`);
  }

  const aprobacion = await deps.aprobacion.solicitarAprobacion(payload, rutaPrevista);
  if (!aprobacion.aprobada) {
    throw new Error('Aprobación denegada o texto incorrecto; no se emite');
  }
  // Guarda TOCTOU: la aprobación humana puede tardar minutos; se relee la fila
  // y se verifica que nada cambió entre la aprobación y la emisión.
  const filaFresca = await deps.store.obtenerFactura(facturaId);
  if (!filaFresca) {
    throw new Error(`La factura ${facturaId} desapareció durante la aprobación; no se emite`);
  }
  if (filaFresca.estado !== 'PENDIENTE_APROBACION') {
    throw new Error(`La factura cambió a ${filaFresca.estado} durante la aprobación; no se emite`);
  }
  if (hashPayload(payload) !== filaFresca.payload_hash) {
    throw new Error('El payload cambió durante la aprobación; no se emite');
  }
  await deps.store.registrarAprobacion(facturaId, aprobacion.actor, filaFresca.payload_hash, aprobacion.fecha);
  await deps.store.registrarTransicion(facturaId, 'APROBADA', `aprobada por ${aprobacion.actor}`);
  await deps.store.registrarTransicion(facturaId, 'EMITIENDO', 'única acción de emisión');

  let emision;
  try {
    emision = await deps.sii.emitirUnaVez();
  } catch (error) {
    // Deviación autorizada respecto al plan original: si la emisión fue
    // CONFIRMADA por el SII (hay folio) pero falló solo la descarga del PDF,
    // NO es una respuesta incierta. El folio se preserva y la factura queda
    // en ERROR_REINTENTABLE (EMITIDA -> ERROR_REINTENTABLE es transición
    // legal) para que únicamente `retry-email`/descarga manual la retomen;
    // jamás debe volver a pasar por `emitirUnaVez`.
    if (error instanceof EmisionConfirmadaSinPdfError) {
      const detalle = `PDF pendiente: ${error.message}`;
      await deps.store.registrarTransicion(facturaId, 'EMITIDA', `folio ${error.folio}`);
      await deps.store.guardarFolio(facturaId, error.folio);
      await deps.store.registrarTransicion(facturaId, 'ERROR_REINTENTABLE', detalle);
      await reflejarError(deps, facturaId, {
        estado: 'ERROR_REINTENTABLE', folio_sii: error.folio, error: detalle,
      });
      throw error;
    }

    // Respuesta incierta: consultar documentos emitidos antes de permitir otra acción (diseño §5 SiiAdapter).
    // La consulta puede fallar (p. ej. navegador cerrado): eso NUNCA debe
    // impedir que la factura quede registrada en REQUIERE_REVISION.
    let folioExistente: string | null = null;
    let notaConsulta = '';
    try {
      folioExistente = await deps.sii.consultarDocumentosEmitidos(payload.rut_cliente, payload.fecha_emision);
    } catch (errorConsulta) {
      notaConsulta = `; consulta de documentos emitidos falló: ${(errorConsulta as Error).message}`;
    }
    const detalle = folioExistente
      ? `emisión incierta; documentos emitidos muestra folio ${folioExistente}`
      : `emisión incierta sin folio visible: ${(error as Error).message}${notaConsulta}`;
    // El folio hallado se persiste ANTES de la transición terminal: es la única
    // evidencia de que el documento existe y no puede perderse.
    if (folioExistente) await deps.store.guardarFolio(facturaId, folioExistente);
    await deps.store.registrarTransicion(facturaId, 'REQUIERE_REVISION', detalle);
    await reflejarError(deps, facturaId, {
      estado: 'REQUIERE_REVISION',
      error: detalle,
      ...(folioExistente ? { folio_sii: folioExistente } : {}),
    });
    throw new Error(detalle);
  }

  await deps.store.registrarTransicion(facturaId, 'EMITIDA', `folio ${emision.folio}`);
  await deps.store.guardarFolio(facturaId, emision.folio);

  let rutaFinal: string;
  try {
    rutaFinal = await deps.pdfs.guardarFactura(payload.empresa_id, carpeta, payload.fecha_emision, emision.folio, emision.pdf);
  } catch (error) {
    await deps.store.registrarTransicion(facturaId, 'ERROR_REINTENTABLE', `PDF: ${(error as Error).message}`);
    await reflejarError(deps, facturaId, { estado: 'ERROR_REINTENTABLE', folio_sii: emision.folio, error: (error as Error).message });
    throw error;
  }
  await deps.store.guardarRutaPdf(facturaId, rutaFinal);
  await deps.store.registrarTransicion(facturaId, 'DESCARGADA', rutaFinal);

  try {
    await deps.correo.enviarFactura({
      remitente: payload.remitente,
      destinatarios: payload.destinatarios,
      copia: payload.copia,
      asunto: `Factura ${emision.folio} — ${payload.razon_social_emisor} — ${payload.periodo}`,
      cuerpo: `Estimados,\n\nAdjuntamos la factura electrónica N° ${emision.folio} correspondiente al período ${payload.periodo}.\n\nSaludos,\n${payload.razon_social_emisor}`,
      nombreAdjunto: rutaFinal.split('/').pop() as string,
      pdf: emision.pdf,
    });
    await deps.store.registrarIntentoCorreo(facturaId, true, 'enviado');
  } catch (error) {
    await deps.store.registrarIntentoCorreo(facturaId, false, (error as Error).message);
    await deps.store.registrarTransicion(facturaId, 'ERROR_REINTENTABLE', `correo: ${(error as Error).message}`);
    await reflejarError(deps, facturaId, {
      estado: 'ERROR_REINTENTABLE', folio_sii: emision.folio, pdf_path: rutaFinal, error: (error as Error).message,
    });
    throw error;
  }
  await deps.store.registrarTransicion(facturaId, 'ENVIADA', 'correo enviado');
  await deps.maestros.actualizarFactura(facturaId, {
    estado: 'ENVIADA', folio_sii: emision.folio, pdf_path: rutaFinal,
    aprobada_por: aprobacion.actor, fecha_aprobacion: aprobacion.fecha,
    fecha_envio: new Date().toISOString(), error: '',
  });
}

// Estados desde los que la máquina de estados admite CANCELADA; en todos ellos
// la factura aún no pasó por `emitirUnaVez`, así que cancelar nunca oculta un folio.
const ESTADOS_CANCELABLES: readonly string[] = ['BORRADOR', 'PENDIENTE_APROBACION', 'APROBADA'];

export async function ejecutarCancel(deps: Dependencias, facturaId: string, motivo: string): Promise<void> {
  const fila = await deps.store.obtenerFactura(facturaId);
  if (!fila) throw new Error(`Factura no encontrada: ${facturaId}`);
  const motivoLimpio = motivo.trim();
  if (!motivoLimpio) throw new Error('cancel exige un motivo no vacío (--motivo)');
  if (!ESTADOS_CANCELABLES.includes(fila.estado)) {
    throw new Error(
      `La factura está en ${fila.estado} y no se puede cancelar; solo aplica antes de emitir (${ESTADOS_CANCELABLES.join(', ')})`,
    );
  }
  await deps.store.registrarTransicion(facturaId, 'CANCELADA', motivoLimpio);
  await reflejarError(deps, facturaId, { estado: 'CANCELADA', error: motivoLimpio });
  logger.info({ facturaId, motivo: motivoLimpio }, 'factura cancelada; ninguna ruta automática puede retomarla');
}

export interface OpcionesNotify {
  urlAprobacion: string;
  secreto: string;
  vigenciaHoras: number;
  ahora: () => Date;
  /**
   * Aprobadores de cada empresa (plataforma multi-emisor). Si falta, el
   * enlace va al canal global del operador, como en el modo de un solo emisor.
   */
  aprobadoresDe?: (empresaId: string) => Promise<Usuario[]>;
}

const destinoDe = (u: Usuario): Destino => ({ telegram: u.telegram_chat_id, whatsapp: u.whatsapp_phone, email: u.email });

function textoAprobacion(payload: InvoicePayload, deps: Dependencias, enlace: string, horas: number, saludo = ''): string {
  return (
    `${saludo}${resumenAprobacion(payload, deps.pdfs.rutaPrevista(payload.empresa_id, payload.nombre_carpeta, payload.fecha_emision))}\n\n` +
    `Para APROBAR la emisión de esta factura abra este enlace y toque el botón:\n${enlace}\n\n` +
    `Si NO corresponde emitirla, no haga nada: el enlace expira en ${horas} horas y nada se emite sin su aprobación.`
  );
}

/**
 * Envía a cada aprobador ACTIVO de la empresa su propio enlace (el token lleva
 * su usuario). Si la empresa tiene aprobadores configurados pero ninguno
 * activo (o el canal no sabe enviar por usuario), el operador recibe un aviso
 * SIN enlace: nadie puede aprobar por el cliente. Devuelve si al menos un
 * aprobador lo recibió.
 */
async function notificarAprobadores(
  deps: Dependencias,
  canal: CanalNotificacion,
  opciones: OpcionesNotify,
  payload: InvoicePayload,
  payloadHash: string,
  aprobadores: Usuario[],
): Promise<boolean> {
  const activos = aprobadores.filter((u) => u.activo);
  if (activos.length === 0 || !canal.enviarA) {
    await canal.enviar(
      `⚠️ La factura ${payload.factura_id} de ${payload.empresa_id} está pendiente de aprobación pero la empresa está ` +
        'sin aprobadores activos (o el canal no permite envío por usuario). Revise las membresías APROBADOR; sin eso no se emite.',
    );
    return false;
  }
  const expiraEn = new Date(opciones.ahora().getTime() + opciones.vigenciaHoras * 3_600_000).toISOString();
  let entregados = 0;
  for (const u of activos) {
    const token = crearToken({ facturaId: payload.factura_id, payloadHash, expiraEn, usuarioId: u.id }, opciones.secreto);
    const mensaje = textoAprobacion(payload, deps, `${opciones.urlAprobacion}?token=${token}`, opciones.vigenciaHoras, `Hola ${u.nombre}:\n\n`);
    try {
      await canal.enviarA(destinoDe(u), mensaje);
      entregados += 1;
    } catch (error) {
      logger.warn(`No se pudo notificar al aprobador ${u.id} de ${payload.empresa_id}: ${(error as Error).message}`);
    }
  }
  return entregados > 0;
}

/**
 * Ciclo nube (1/2): envía la solicitud de aprobación remota de cada factura
 * PENDIENTE_APROBACION que aún no tiene aprobación registrada. El enlace lleva
 * un token firmado ligado al hash del contenido; si el Excel cambia después,
 * la aprobación no sirve y se re-notifica en el ciclo siguiente.
 */
export async function ejecutarNotify(
  deps: Dependencias,
  canal: CanalNotificacion,
  opciones: OpcionesNotify,
): Promise<string[]> {
  const notificadas: string[] = [];
  for (const facturaId of await deps.store.listarFacturaIds()) {
    const fila = await deps.store.obtenerFactura(facturaId);
    if (fila?.estado !== 'PENDIENTE_APROBACION') continue;
    const aprobacion = await deps.store.obtenerAprobacion(facturaId);
    if (aprobacion && aprobacion.payload_hash === fila.payload_hash) continue;
    const payload = JSON.parse(fila.payload_json) as InvoicePayload;
    // Misma regla que /aprobar en el Worker: con aprobadores configurados (activos
    // o no) el enlace es de ellos; sin NINGUNO, la empresa sigue en el modo de un
    // solo emisor y el enlace va al canal del operador, como siempre.
    const aprobadores = opciones.aprobadoresDe ? await opciones.aprobadoresDe(payload.empresa_id) : [];
    if (aprobadores.length > 0) {
      if (!(await notificarAprobadores(deps, canal, opciones, payload, fila.payload_hash, aprobadores))) continue;
      logger.info({ facturaId, aprobadores: aprobadores.length }, 'solicitud de aprobación enviada a los aprobadores de la empresa');
      notificadas.push(facturaId);
      continue;
    }
    const expiraEn = new Date(
      opciones.ahora().getTime() + opciones.vigenciaHoras * 3_600_000,
    ).toISOString();
    const token = crearToken(
      { facturaId, payloadHash: fila.payload_hash, expiraEn },
      opciones.secreto,
    );
    await canal.enviar(textoAprobacion(payload, deps, `${opciones.urlAprobacion}?token=${token}`, opciones.vigenciaHoras));
    logger.info({ facturaId }, 'solicitud de aprobación remota enviada');
    notificadas.push(facturaId);
  }
  return notificadas;
}

export interface ResultadoSolicitudes {
  procesadas: string[];
  rechazadas: number[];
  /** cliente_id de las altas pedidas con /cliente-nuevo; no son facturas. */
  clientesCreados: string[];
}

/**
 * Alta de un cliente puntual (`/cliente-nuevo`). Deliberadamente NO crea
 * ninguna factura: el operador ve primero a quién dio de alta y recién después
 * pide la factura con /factura. Esa separación es lo que permite leer la razón
 * social en el mensaje de aprobación, antes de que exista documento alguno.
 *
 * Giro, dirección, comuna y ciudad quedan vacíos: los precarga el padrón del
 * SII desde el RUT al emitir, y el libro solo los usa como respaldo.
 */
async function altaClientePuntual(
  deps: Dependencias,
  empresaId: string,
  clientes: Cliente[],
  { rut, email, razonSocial }: SolicitudClienteParseada,
): Promise<Cliente> {
  const yaExiste = clientes.find((c) => c.rut_cliente === rut);
  if (yaExiste) {
    throw new Error(
      `Ese RUT ya está en tblClientes como ${yaExiste.cliente_id} (${yaExiste.razon_social}). ` +
        `Factúrale con: /factura ${yaExiste.cliente_id} <monto> <descripción>`,
    );
  }
  const cliente: Cliente = {
    cliente_id: siguienteClienteId(clientes.map((c) => c.cliente_id)),
    razon_social: razonSocial,
    nombre_carpeta: carpetaDesdeRazonSocial(razonSocial),
    rut_cliente: rut,
    email_facturacion: email,
    giro: '',
    direccion: '',
    comuna: '',
    ciudad: '',
    activo: true,
  };
  await deps.maestros.agregarCliente(empresaId, cliente);
  return cliente;
}

/**
 * Devuelve el cliente al que se le facturará una solicitud puntual, dándolo
 * de alta si viene por RUT y no está en el libro.
 *
 * - El correo del mensaje manda solo para ESA factura: se devuelve un cliente
 *   en memoria con ese correo y el libro no se toca.
 * - Para un RUT ya registrado, la razón social del libro manda sobre la
 *   tipeada: es la que el SII conoce.
 * - Para un RUT nuevo, correo y razón social son obligatorios: sin razón
 *   social el aprobador solo vería un RUT (y un dedazo en un RUT que exista
 *   le factura a un desconocido), y sin correo no hay a quién mandar el PDF.
 */
async function resolverOCrearReceptor(
  deps: Dependencias,
  empresaId: string,
  clientes: Cliente[],
  receptor: ReceptorSolicitado,
): Promise<{ cliente: Cliente; creado: boolean }> {
  const conCorreoDelMensaje = (cliente: Cliente): Cliente =>
    receptor.email ? { ...cliente, email_facturacion: receptor.email } : cliente;
  if (receptor.tipo === 'existente') {
    return { cliente: conCorreoDelMensaje(resolverCliente(clientes, receptor.clienteTexto)), creado: false };
  }
  const registrado = clientes.find((c) => c.rut_cliente === receptor.rut);
  if (registrado) {
    if (!registrado.activo) {
      throw new Error(`El cliente ${registrado.cliente_id} (${registrado.razon_social}) está inactivo en tblClientes.`);
    }
    return { cliente: conCorreoDelMensaje(registrado), creado: false };
  }
  if (!receptor.razonSocial) {
    throw new Error(
      `El RUT ${receptor.rut} no está en tblClientes. Para darlo de alta en el mismo mensaje agrega su razón social ` +
        `entre comillas:
/factura ${receptor.rut} <correo> "<razón social>" <monto> <descripción>`,
    );
  }
  if (!receptor.email) {
    throw new Error(
      `El RUT ${receptor.rut} no está en tblClientes y falta el correo donde enviar el PDF:
` +
        `/factura ${receptor.rut} <correo> "${receptor.razonSocial}" <monto> <descripción>`,
    );
  }
  const nuevo = await altaClientePuntual(deps, empresaId, clientes, {
    rut: receptor.rut,
    email: receptor.email,
    razonSocial: receptor.razonSocial,
  });
  return { cliente: nuevo, creado: true };
}

/**
 * Con una sola empresa activa, toda solicitud es de esa; con varias, la
 * solicitud tiene que traer empresa_id (lo pone el canal según el usuario que
 * escribe) y esa empresa debe existir y estar activa. Nunca se elige "la
 * primera": una factura emitida por el emisor equivocado es un documento
 * tributario real a nombre de otro.
 */
function empresaDeLaSolicitud(empresas: Empresa[], empresaId: string | null): Empresa {
  const activas = empresas.filter((e) => e.activo);
  if (empresaId) {
    const elegida = activas.find((e) => e.empresa_id === empresaId);
    if (!elegida) throw new Error(`La empresa ${empresaId} no existe o está inactiva en el maestro de empresas.`);
    return elegida;
  }
  if (activas.length === 1) return activas[0] as Empresa;
  if (activas.length === 0) throw new Error('No hay empresa activa en el maestro de empresas');
  throw new Error(
    `Hay ${activas.length} empresas activas (${activas.map((e) => e.empresa_id).join(', ')}) y la solicitud no indica ` +
      'para cuál es; falta asociar al remitente con su empresa.',
  );
}

/**
 * Facturas puntuales por Telegram: convierte cada solicitud NUEVA (un
 * `/factura …` o una frase en lenguaje natural) en una factura
 * PUNTUAL:<empresa>:<cliente>:<fecha>:<solicitud> en
 * PENDIENTE_APROBACION — la clave incluye fecha e id para no chocar jamás con
 * el ciclo mensual RECURRENT del mismo cliente/período. La aprobación y la
 * emisión siguen el mismo camino de siempre; aquí no se emite nada.
 */
/**
 * La respuesta vuelve al chat/teléfono de quien escribió; sin envío por
 * usuario, al canal global; por la web no se responde (el panel muestra el
 * resultado). Un fallo al responder se registra y NO altera el resultado de
 * la solicitud ni detiene el lote: comunicar no es procesar.
 */
async function responderA(canal: CanalNotificacion, solicitud: SolicitudFactura, mensaje: string): Promise<void> {
  if (solicitud.canal === 'web') return;
  try {
    const destino: Destino = {
      telegram: solicitud.canal === 'telegram' ? solicitud.chat_id : null,
      whatsapp: solicitud.canal === 'whatsapp' ? solicitud.chat_id : null,
      email: null,
    };
    if (!canal.enviarA || (!destino.telegram && !destino.whatsapp)) await canal.enviar(mensaje);
    else await canal.enviarA(destino, mensaje);
  } catch (error) {
    logger.warn(`No se pudo responder a la solicitud #${solicitud.id} por ${solicitud.canal}: ${(error as Error).message}`);
  }
}

export async function ejecutarProcesarSolicitudes(
  deps: Dependencias,
  solicitudes: RepoSolicitudes,
  canal: CanalNotificacion,
): Promise<ResultadoSolicitudes> {
  const resultado: ResultadoSolicitudes = { procesadas: [], rechazadas: [], clientesCreados: [] };
  const pendientes = await solicitudes.pendientes();
  if (pendientes.length === 0) return resultado;

  const empresas = await deps.maestros.listarEmpresas();
  // Los clientes se leen una vez por empresa y por lote; las altas del lote se
  // agregan en memoria para que una /factura que venga justo después las vea.
  const clientesPorEmpresa = new Map<string, Cliente[]>();

  for (const solicitud of pendientes) {
    try {
      // La empresa se resuelve ANTES de dar de alta a nadie: una solicitud
      // rechazada por empresa ambigua no debe dejar un cliente nuevo en el maestro.
      const empresa = empresaDeLaSolicitud(empresas, solicitud.empresa_id);
      const clientes = await clientesDe(deps, clientesPorEmpresa, empresa.empresa_id);
      if (solicitud.texto.trim().startsWith('/cliente-nuevo')) {
        const nuevo = await altaClientePuntual(deps, empresa.empresa_id, clientes, parsearSolicitudCliente(solicitud.texto));
        clientes.push(nuevo);
        await solicitudes.marcarProcesada(solicitud.id, `CLIENTE:${nuevo.cliente_id}`);
        await responderA(canal, solicitud,
          `✓ Cliente dado de alta\n\n${nuevo.cliente_id} — ${nuevo.razon_social}\nRUT ${nuevo.rut_cliente}\n` +
            `PDF a ${nuevo.email_facturacion}\n\nSi algo está mal, corrígelo en tblClientes antes de facturar.\n\n` +
            `Para facturarle:\n/factura ${nuevo.cliente_id} <monto neto> <descripción>`,
        );
        logger.info({ clienteId: nuevo.cliente_id, solicitud: solicitud.id }, 'cliente puntual dado de alta');
        resultado.clientesCreados.push(nuevo.cliente_id);
        continue;
      }
      const { solicitud: parseada, interprete } = await interpretarConRespaldo(solicitud.texto, deps.extractor);
      const { cliente, creado } = await resolverOCrearReceptor(deps, empresa.empresa_id, clientes, parseada.receptor);
      if (creado) {
        // En memoria para que una /factura del mismo lote (al mismo RUT) lo vea.
        clientes.push(cliente);
        resultado.clientesCreados.push(cliente.cliente_id);
        logger.info({ clienteId: cliente.cliente_id, solicitud: solicitud.id }, 'cliente puntual dado de alta desde /factura');
      }

      const fecha = deps.hoy();
      const clave = `PUNTUAL:${empresa.empresa_id}:${cliente.cliente_id}:${fecha}:${solicitud.id}`;
      const cobro: CobroRecurrente = {
        cobro_id: `TG-${solicitud.id}`,
        empresa_id: empresa.empresa_id,
        cliente_id: cliente.cliente_id,
        descripcion_servicio: parseada.glosa,
        moneda: parseada.moneda,
        monto_neto: parseada.monto,
        cantidad: 1,
        frecuencia: 'MENSUAL',
        dia_emision: Number(fecha.slice(8, 10)),
        forma_pago: 'CONTADO',
        dias_vencimiento: 0,
        fecha_inicio: fecha,
        fecha_fin: fecha,
        activo: true,
      };
      const grupo: GrupoFacturable = {
        clave,
        empresaId: empresa.empresa_id,
        clienteId: cliente.cliente_id,
        periodo: periodoDe(fecha),
        fechaProgramada: fecha,
        cobros: [cobro],
      };
      const uf = parseada.moneda === 'UF' ? await deps.uf.obtenerValorUf(fecha) : null;
      const payload = construirPayload(grupo, empresa, cliente, uf?.valor ?? null);
      await deps.store.crearFactura(payload, hashPayload(payload));
      const origen = `solicitud ${solicitud.canal} #${solicitud.id} (interpretada por ${interprete})`;
      const detalle = uf ? `${origen}; UF ${uf.valor} (${uf.fecha}) de ${uf.url} consultada ${uf.consultadoEn}` : origen;
      await deps.store.registrarTransicion(clave, 'PENDIENTE_APROBACION', detalle);
      await deps.maestros.reflejarFactura(filaExcelDesdePayload(payload, 'PENDIENTE_APROBACION'));
      await solicitudes.marcarProcesada(solicitud.id, clave);
      logger.info({ facturaId: clave, solicitud: solicitud.id }, 'solicitud Telegram convertida en factura pendiente');
      resultado.procesadas.push(clave);
    } catch (error) {
      const mensaje = (error as Error).message;
      await solicitudes.marcarRechazada(solicitud.id, mensaje);
      await responderA(canal, solicitud, `⚠️ Solicitud rechazada:\n"${solicitud.texto}"\n\n${mensaje}`);
      logger.warn(`Solicitud Telegram #${solicitud.id} rechazada: ${mensaje}`);
      resultado.rechazadas.push(solicitud.id);
    }
  }
  return resultado;
}

export interface ResultadoEmitAprobadas {
  emitidas: string[];
  fallidas: string[];
}

/**
 * Ciclo nube (2/2): emite únicamente las facturas PENDIENTE_APROBACION cuya
 * aprobación remota existe y coincide con el hash actual del contenido. Cada
 * factura se procesa de forma independiente: un fallo no detiene a las demás,
 * y la fallida queda en el estado que el propio ejecutarEmit le asignó
 * (REQUIERE_REVISION / ERROR_REINTENTABLE), jamás re-emitible en caliente.
 */
export async function ejecutarEmitAprobadas(deps: Dependencias): Promise<ResultadoEmitAprobadas> {
  const resultado: ResultadoEmitAprobadas = { emitidas: [], fallidas: [] };
  for (const facturaId of await deps.store.listarFacturaIds()) {
    const fila = await deps.store.obtenerFactura(facturaId);
    if (fila?.estado !== 'PENDIENTE_APROBACION') continue;
    const aprobacion = await deps.store.obtenerAprobacion(facturaId);
    if (!aprobacion || aprobacion.payload_hash !== fila.payload_hash) continue;
    try {
      await ejecutarEmit(deps, facturaId);
      resultado.emitidas.push(facturaId);
    } catch (error) {
      logger.error(`Emisión de ${facturaId} falló: ${(error as Error).message}`);
      resultado.fallidas.push(facturaId);
    } finally {
      // Reusar el navegador entre facturas hacía fallar una de cada dos, de
      // forma estrictamente alternada: 5 de 11 y 2 de 4 el 25-08-2026, contra
      // 15 de 15 bien emitiendo de a una. `cerrar()` deja navegador y página
      // en null, así que la siguiente factura relanza y vuelve a autenticarse:
      // son exactamente las condiciones que nunca fallaron.
      //
      // Esto NO arregla la causa raíz, que sigue sin diagnosticar; la esquiva.
      // Cuesta ~20 s de login por factura, precio barato frente a repetir una
      // emisión a mano. El diagnóstico de `5b3171d` sigue puesto para cuando
      // el fallo vuelva a aparecer.
      //
      // El error se traga a propósito: una excepción en un `finally` reemplaza
      // el flujo y escapa del catch de arriba, y `cerrar()` lanza justo cuando
      // el navegador quedó mal — es decir, cuando una factura acaba de fallar.
      // Dejarlo propagar abortaría el lote y, peor, una factura ya emitida
      // quedaría fuera del resultado.
      try {
        await deps.sii.cerrar();
      } catch (error) {
        logger.warn(`No se pudo cerrar el navegador tras ${facturaId}: ${(error as Error).message}`);
      }
    }
  }
  return resultado;
}

export async function ejecutarRetryEmail(deps: Dependencias, facturaId: string): Promise<void> {
  const fila = await deps.store.obtenerFactura(facturaId);
  if (!fila) throw new Error(`Factura no encontrada: ${facturaId}`);
  if (!fila.folio_sii || !fila.pdf_path) {
    throw new Error('retry-email exige folio y PDF verificado; no invoca SiiAdapter');
  }
  if (fila.estado !== 'ERROR_REINTENTABLE' && fila.estado !== 'DESCARGADA') {
    throw new Error(`retry-email no aplica en estado ${fila.estado}`);
  }
  const payload = await payloadDesdeStore(deps, facturaId);
  try {
    const pdf = await deps.pdfs.obtener(fila.pdf_path);
    await deps.correo.enviarFactura({
      remitente: payload.remitente,
      destinatarios: payload.destinatarios,
      copia: payload.copia,
      asunto: `Factura ${fila.folio_sii} — ${payload.razon_social_emisor} — ${payload.periodo}`,
      cuerpo: `Estimados,\n\nAdjuntamos la factura electrónica N° ${fila.folio_sii} correspondiente al período ${payload.periodo}.\n\nSaludos,\n${payload.razon_social_emisor}`,
      nombreAdjunto: fila.pdf_path.split('/').pop() as string,
      pdf,
    });
    await deps.store.registrarIntentoCorreo(facturaId, true, 'reintento exitoso');
    await deps.store.registrarTransicion(facturaId, 'ENVIADA', 'correo enviado en reintento');
    await deps.maestros.actualizarFactura(facturaId, {
      estado: 'ENVIADA',
      folio_sii: fila.folio_sii,
      pdf_path: fila.pdf_path,
      fecha_envio: new Date().toISOString(),
      error: '',
    });
  } catch (error) {
    await deps.store.registrarIntentoCorreo(facturaId, false, (error as Error).message);
    throw error;
  }
}
