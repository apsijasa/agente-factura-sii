// src/services/solicitudes.ts
// Facturas puntuales solicitadas por Telegram: parseo del comando /factura y
// resolución del cliente contra el maestro del Excel. El webhook guarda el
// texto crudo; aquí vive TODA la interpretación (testeada), y los errores son
// mensajes pensados para leerse en el propio chat.
import { z } from 'zod';
import { esRutValido, normalizarRut } from '../domain/rut.js';
import { esCorreoValido, esquemaSolicitudPuntual, parsearDestinatarios } from '../domain/validacion.js';
import type { Cliente, Moneda, ReceptorSolicitado, SolicitudFacturaPuntual } from '../domain/tipos.js';

export interface SolicitudClienteParseada {
  rut: string;
  email: string;
  razonSocial: string;
}

const FORMATO =
  'Formato: /factura <cliente> <monto> <descripción>\n' +
  'o bien:  /factura <rut> <correo> "<razón social>" <monto> <descripción>\n' +
  'Ejemplos: /factura CLI-022 250000 Asesoría contable · /factura "SOCIEDAD PM" 33,5UF Consultoría · ' +
  '/factura 78123456-7 pagos@fulano.cl "Constructora Fulano SpA" 250000 Asesoría puntual';

interface Corte {
  valor: string;
  resto: string;
}

/** Un valor entre comillas (rectas o tipográficas) al inicio del texto, o null. */
function tomarEntreComillas(texto: string): Corte | null {
  const m = /^"([^"]+)"\s*(.*)$/s.exec(texto) ?? /^“([^”]+)”\s*(.*)$/s.exec(texto);
  return m ? { valor: (m[1] as string).trim(), resto: (m[2] as string).trim() } : null;
}

function tomarToken(texto: string): Corte {
  const [valor = '', ...demas] = texto.trim().split(/\s+/);
  return { valor, resto: demas.join(' ') };
}

/**
 * Tras el RUT pueden venir, en cualquier orden, un correo y una razón social
 * entre comillas. Lo primero que no sea ninguna de las dos cosas es el monto.
 */
function parsearDatosDelRut(rut: string, texto: string): { receptor: ReceptorSolicitado; resto: string } {
  let email: string | null = null;
  let razonSocial: string | null = null;
  let resto = texto;
  for (;;) {
    const comillas = tomarEntreComillas(resto);
    if (comillas && razonSocial === null) {
      razonSocial = comillas.valor;
      resto = comillas.resto;
      continue;
    }
    const token = tomarToken(resto);
    if (token.valor.includes('@') && email === null) {
      if (!esCorreoValido(token.valor)) throw new Error(`Correo inválido: "${token.valor}".\n${FORMATO}`);
      email = token.valor;
      resto = token.resto;
      continue;
    }
    return { receptor: { tipo: 'rut', rut, email, razonSocial }, resto };
  }
}

/**
 * El receptor es un RUT solo si el primer token normaliza como RUT; un
 * cliente_id (`CLI-022`) o un nombre entre comillas nunca lo hacen. Un RUT con
 * dígito verificador malo se rechaza aquí: no existe, y uno que sí exista le
 * facturaría a un desconocido.
 */
function parsearReceptor(texto: string): { receptor: ReceptorSolicitado; resto: string } {
  const comillas = tomarEntreComillas(texto);
  if (comillas) return { receptor: { tipo: 'existente', clienteTexto: comillas.valor, email: null }, resto: comillas.resto };
  const token = tomarToken(texto);
  if (!token.valor) throw new Error(`Falta el cliente.\n${FORMATO}`);
  const rut = normalizarRut(token.valor);
  if (!rut) return { receptor: { tipo: 'existente', clienteTexto: token.valor, email: null }, resto: token.resto };
  if (!esRutValido(rut)) {
    throw new Error(`RUT inválido (dígito verificador no calza): "${token.valor}".\n${FORMATO}`);
  }
  return parsearDatosDelRut(rut, token.resto);
}

export function parsearMonto(montoCrudo: string): { moneda: Moneda; monto: number } {
  const esUf = /uf$/i.test(montoCrudo);
  const numeroCrudo = montoCrudo.replace(/uf$/i, '').replace(/^\$/, '');
  let monto: number;
  let moneda: Moneda;
  if (esUf) {
    moneda = 'UF';
    monto = Number(numeroCrudo.replace(/\./g, (m, i: number) =>
      // En UF el separador decimal puede ser coma o punto; no hay miles.
      i === numeroCrudo.lastIndexOf('.') ? '.' : m,
    ).replace(',', '.'));
  } else {
    moneda = 'CLP';
    if (/[,]/.test(numeroCrudo) && !/^\d{1,3}(\.\d{3})*$/.test(numeroCrudo)) {
      throw new Error(`El monto CLP debe ser entero (sin decimales): "${montoCrudo}".\n${FORMATO}`);
    }
    monto = Number(numeroCrudo.replace(/\./g, ''));
    if (!Number.isInteger(monto)) {
      throw new Error(`El monto CLP debe ser entero (sin decimales): "${montoCrudo}".\n${FORMATO}`);
    }
  }
  if (!Number.isFinite(monto) || monto <= 0) {
    throw new Error(`Monto inválido: "${montoCrudo}". Debe ser un número positivo (neto, sin IVA).\n${FORMATO}`);
  }
  return { moneda, monto };
}

export function parsearSolicitudFactura(texto: string): SolicitudFacturaPuntual {
  const limpio = texto.trim();
  if (!limpio.startsWith('/factura')) {
    throw new Error(`La solicitud debe comenzar con /factura.\n${FORMATO}`);
  }
  const { receptor, resto } = parsearReceptor(limpio.slice('/factura'.length).trim());

  const [montoCrudo, ...glosaPartes] = resto.split(/\s+/);
  const glosa = glosaPartes.join(' ').trim();
  if (!montoCrudo) throw new Error(`Falta el monto.\n${FORMATO}`);
  if (glosa.length < 3) {
    throw new Error(`Falta la descripción del servicio (será la glosa de la factura).\n${FORMATO}`);
  }
  const { moneda, monto } = parsearMonto(montoCrudo);

  // El esquema es el borde común de todos los canales; aquí ya validamos con
  // mensajes de chat, así que solo debería fallar si los dos se desalinean.
  try {
    return esquemaSolicitudPuntual.parse({ receptor, moneda, monto, glosa });
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new Error(`${error.issues.map((i) => i.message).join('; ')}.\n${FORMATO}`);
    }
    throw error;
  }
}

/**
 * Solicitud estructurada (la manda el panel de Control Contable como JSON en
 * `texto`). No hay nada que interpretar: los campos vienen sueltos y pasan por
 * el mismo esquema del dominio que los otros canales (RUT con dígito
 * verificador, correo, monto, glosa). Así una glosa que contenga un correo o
 * una razón social con "por" no cambian el destinatario ni se truncan.
 */
export function parsearSolicitudEstructurada(texto: string): SolicitudFacturaPuntual {
  let crudo: unknown;
  try {
    crudo = JSON.parse(texto);
  } catch {
    throw new Error('La solicitud estructurada no es JSON válido.');
  }
  if (crudo === null || typeof crudo !== 'object' || Array.isArray(crudo)) {
    throw new Error('La solicitud estructurada debe ser un objeto.');
  }
  try {
    return esquemaSolicitudPuntual.parse(crudo);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new Error(`Solicitud estructurada inválida: ${error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}.`);
    }
    throw error;
  }
}

export function resolverCliente(clientes: Cliente[], clienteTexto: string): Cliente {
  const activos = clientes.filter((c) => c.activo);
  const buscado = clienteTexto.trim().toLowerCase();
  const porId = activos.find((c) => c.cliente_id.toLowerCase() === buscado);
  if (porId) return porId;
  const porNombre = activos.filter((c) => c.razon_social.toLowerCase().includes(buscado));
  if (porNombre.length === 1) return porNombre[0] as Cliente;
  if (porNombre.length > 1) {
    const candidatos = porNombre.map((c) => `${c.cliente_id} (${c.razon_social})`).join(', ');
    throw new Error(`Cliente ambiguo: "${clienteTexto}" coincide con ${candidatos}. Use el cliente_id exacto.`);
  }
  throw new Error(
    `Cliente no encontrado: "${clienteTexto}". Use el cliente_id (ej. CLI-022) o parte única de la razón social ` +
      'de un cliente ACTIVO de tblClientes.',
  );
}
const FORMATO_CLIENTE =
  'Formato: /cliente-nuevo <rut> <correo> <razón social>\n' +
  'Ejemplo: /cliente-nuevo 78123456-7 pagos@fulano.cl Constructora Fulano SpA';

/**
 * Alta de un cliente puntual desde Telegram. Solo pide los tres datos que el
 * padrón del SII NO puede dar: el RUT (para buscarlo), el correo (para enviar
 * el PDF) y la razón social (para que el operador vea a quién le factura en el
 * mensaje de aprobación, antes de que exista documento alguno).
 *
 * Giro, dirección, comuna y ciudad se dejan vacíos a propósito: el formulario
 * del SII los precarga desde el RUT al emitir (`sii-adapter.ts`, el blur del
 * DV), y el libro solo los usa como respaldo.
 */
export function parsearSolicitudCliente(texto: string): SolicitudClienteParseada {
  const limpio = texto.trim();
  if (!limpio.startsWith('/cliente-nuevo')) {
    throw new Error(`La solicitud debe comenzar con /cliente-nuevo.\n${FORMATO_CLIENTE}`);
  }
  const [rutCrudo, emailCrudo, ...resto] = limpio.slice('/cliente-nuevo'.length).trim().split(/\s+/);

  if (!rutCrudo) throw new Error(`Falta el RUT.\n${FORMATO_CLIENTE}`);
  // El dígito verificador es la única defensa contra un dedazo antes de emitir:
  // un RUT mal tipeado que igual exista le factura a un desconocido.
  const rut = normalizarRut(rutCrudo);
  if (!rut || !esRutValido(rut)) {
    throw new Error(`RUT inválido (dígito verificador no calza): "${rutCrudo}".\n${FORMATO_CLIENTE}`);
  }

  if (!emailCrudo) throw new Error(`Falta el correo de facturación.\n${FORMATO_CLIENTE}`);
  try {
    parsearDestinatarios(emailCrudo);
  } catch {
    throw new Error(`Correo inválido: "${emailCrudo}".\n${FORMATO_CLIENTE}`);
  }

  const razonSocial = resto.join(' ').trim();
  if (razonSocial.length < 3) {
    throw new Error(`Falta la razón social del cliente.\n${FORMATO_CLIENTE}`);
  }

  return { rut, email: emailCrudo, razonSocial };
}

const RE_CLIENTE_ID = /^CLI-(\d+)$/i;

/** Siguiente correlativo libre de tblClientes, conservando el ancho (CLI-032). */
export function siguienteClienteId(existentes: string[]): string {
  const numeros = existentes
    .map((id) => RE_CLIENTE_ID.exec(id.trim()))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => Number(m[1]));
  const siguiente = (numeros.length === 0 ? 0 : Math.max(...numeros)) + 1;
  return `CLI-${String(siguiente).padStart(3, '0')}`;
}

/**
 * Nombre de carpeta para los PDFs del cliente. Va a parar a la clave de R2
 * (`facturas/<empresa>/<carpeta>/AAAA/MM/...`), y el Worker rechaza claves con '/' o
 * '..' — una razón social sin sanear haría fallar la subida justo después de
 * tener folio, que es el peor momento para fallar.
 */
export function carpetaDesdeRazonSocial(razonSocial: string): string {
  const limpio = razonSocial
    .replace(/[/\\]/g, ' ')
    .replace(/\.{2,}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return limpio || 'SIN NOMBRE';
}
