// src/services/interprete-natural.ts
// Solicitudes de factura escritas como una frase: "factura al rut X por el
// servicio de Y por un monto de Z y envíala al correo W". Lee por palabras
// clave, en cualquier orden y sin IA: es determinista y se prueba en frío.
//
// Regla de diseño: ante la duda, rechazar explicando, nunca adivinar. Una
// lectura equivocada en silencio es una factura real con otro receptor u otro
// monto. Las dos revisiones de Codex del 30-11-2026 encontraron una docena de
// frases que engañaban a "el primer candidato que calce"; por eso el monto se
// busca con TODOS los patrones y más de un valor distinto es ambigüedad, y por
// eso cada hallazgo tiene su test en tests/services/interprete-natural.test.ts.
import { z } from 'zod';
import { esRutValido, normalizarRut } from '../domain/rut.js';
import { esCorreoValido, esquemaSolicitudPuntual } from '../domain/validacion.js';
import type { Moneda, ReceptorSolicitado, SolicitudFacturaPuntual } from '../domain/tipos.js';
import { parsearMonto, parsearSolicitudEstructurada, parsearSolicitudFactura } from './solicitudes.js';

/**
 * Un rechazo deliberado (monto negativo, moneda extranjera, total con IVA, más
 * de un monto o de un RUT, una tarifa, correo o RUT inválidos) NO es un fallo
 * de comprensión: es la validación de los bordes diciendo que no. El respaldo
 * con Claude (`interprete-claude.ts`) solo atiende los errores de "no entendí /
 * me falta"; un RechazoDeliberado se devuelve tal cual, sin consultar a nadie.
 * Codex (30-11-2026) demostró que sin esta distinción "-1000 pesos", "1000 USD"
 * y "total con IVA 1000" terminaban aceptados como 1000 CLP vía Claude.
 */
export class RechazoDeliberado extends Error {}

export const EJEMPLO_NATURAL =
  'Ejemplo: factura al rut 78123456-7 a nombre de Constructora Fulano SpA por el servicio de asesoría contable ' +
  'por un monto de 250000 y envíala al correo pagos@fulano.cl';

/** Más que esto no es una solicitud; además acota el costo de los regex. */
const LARGO_MAXIMO = 1000;
/** Lo ya reconocido se tapa con esta marca para que no confunda al resto. */
const MARCA = ' § ';

// ---------------------------------------------------------------- correo y RUT

/** El token completo alrededor de la "@"; se valida entero, nunca se recorta. */
const RE_TOKEN_CORREO = /[^\s<>()",;]+@[^\s<>()",;]+/;
const RE_RUT_CON_GUION = /\b\d{1,2}\.?\d{3}\.?\d{3}\s?-\s?[\dkK]\b/g;
/** Sin guion solo se acepta pegado a la palabra "rut": suelto sería un número cualquiera. */
const RE_RUT_SIN_GUION = /\brut\s*:?\s*(\d{7,8}[\dkK])\b/gi;
/** "revisión del rut X" habla DE un RUT; el del cliente se presenta con "al rut X" o "rut X". */
const RE_RUT_REFERIDO = /\b(?:del|el|su|ese|este|dicho)\s+rut\b\s*:?\s*$/i;

// ---------------------------------------------------------------- monto

const RE_MONEDA_EXTRANJERA = /\busd\b|us\$|u\$s|\bd[óo]lares?\b|\beuros?\b|\beur\b/i;
const RE_NEGATIVO = /(?:^|\s)[-−–]\s*\$?\s*\d/;
const RE_IVA = /\biva\b/i;
const RE_IVA_PERMITIDO = /\b(?:sin|m[áa]s|\+)\s*iva\b/i;
const RE_BRUTO_INTRODUCE = /\b(?:total|bruto)\b\s*(?:de|:|es)?\s*\$?\s*\d/i;
/** Lo que sigue a un monto cuando es una tarifa y no el total. */
const RE_TARIFA =
  /^\s*(?:(?:por|a|x)\s+)?(?:la\s+|el\s+|cada\s+|c\/\s*|\/\s*)?(?:hora|hr|h|d[ií]a|mes|unidad|persona|sesi[oó]n|visita|clase|c\/\s*u|cada\s+un[ao])\b/i;

// Piezas de los patrones. El número exige leerse completo (nada de quedarse
// con "300" de "300 000") y no puede ser una cantidad ("10 horas", "1 mes").
const NUMERO = String.raw`(?<numero>\d{1,3}(?:[ .]\d{3})+(?:,\d+)?|\d+(?:[.,]\d+)?)(?!\d|[.,]\d)`;
const NO_CANTIDAD = String.raw`(?!\s*(?:(?:millones|mill[óo]n|mil)\s+)?(?:horas?|hrs?|h|d[ií]as?|mes(?:es)?|semanas?|unidades?|personas?|sesi[oó]n(?:es)?|visitas?|clases?|a[ñn]os?)\b)`;
const MULT = String.raw`(?:\s*(?<mult>millones|mill[óo]n|mil|k)\b)?`;
const ANTES = String.raw`(?<antes>uf|clp|\$)?\s*`;
const DESPUES = String.raw`(?:\s+de)?\s*(?<despues>uf|pesos|clp)?`;
const PATRONES_MONTO: readonly RegExp[] = [
  new RegExp(String.raw`(?:\bpor\s+(?:un|el)\s+)?\b(?:monto|valor)(?:\s+neto)?\s*(?::|de|es|por|aprox\.?)?\s*(?:de\s+)?${ANTES}${NUMERO}${NO_CANTIDAD}${MULT}${DESPUES}`, 'gi'),
  new RegExp(String.raw`(?:\bpor\s+)?\$\s*${NUMERO}${NO_CANTIDAD}${MULT}${DESPUES}`, 'gi'),
  new RegExp(String.raw`(?:\bpor\s+)?(?<![\d.,-])${NUMERO}${MULT}(?:\s+de)?\s*(?<despues>uf|pesos|clp)\b`, 'gi'),
  new RegExp(String.raw`(?:\bpor\s+)?\b(?<antes>uf|clp)\s*${NUMERO}${NO_CANTIDAD}${MULT}`, 'gi'),
  new RegExp(String.raw`\bpor\s+${NUMERO}${NO_CANTIDAD}${MULT}${DESPUES}`, 'gi'),
];
const FACTORES: Record<string, number> = { k: 1_000, mil: 1_000, millon: 1_000_000, millón: 1_000_000, millones: 1_000_000 };

// ---------------------------------------------------------------- campos libres

const INICIOS_NOMBRE: readonly RegExp[] = [
  /\ba\s+nombre\s+de\b/i,
  /\braz[óo]n\s+social\s*:?/i,
  /\b(?:al\s+|para\s+el\s+)?cliente\s*:?/i,
];
const INICIO_CLIENTE = 2;
const INICIOS_GLOSA: readonly RegExp[] = [
  /\b(?:por\s+)?(?:el\s+|los\s+)?servicios?\s+de\b/i,
  /\b(?:por\s+)?concepto\s+de\b/i,
  /\b(?:glosa|detalle|descripci[óo]n|servicios?)\s*:?/i,
  /\bpor\b/i,
];
// Dónde termina cada campo libre. La razón social tiene límites estrechos
// porque los nombres traen "Servicios de …"; la glosa no se corta en palabras
// normales como "valor" (el monto ya quedó enmascarado antes).
const RE_LIMITE_NOMBRE = /§|\bpor\b|\bal\s+correo\b|\bcorreo\b|\by\s+env[ií]a|\benv[ií]a|\bm[áa]nda|\bal\s+rut\b|\brut\b|[.;]\s|$/i;
const RE_LIMITE_GLOSA =
  /§|\by\s+env[ií]a|\benv[ií]a|\bm[áa]nda|\bal\s+correo\b|\bcorreo\b|\ba\s+nombre\s+de\b|\braz[óo]n\s+social\b|\bal\s+rut\b|\brut\b|\bcliente\b|[.;]\s|$/i;

type MontoLeido = { moneda: Moneda; monto: number };

interface Campos {
  rut: string | null;
  email: string | null;
  monto: MontoLeido | null;
  nombre: string | null;
  nombreEsCliente: boolean;
  glosa: string | null;
}

const enmascarar = (texto: string, desde: number, hasta: number): string =>
  `${texto.slice(0, desde)}${MARCA}${texto.slice(hasta)}`;

function limpiarValor(valor: string): string {
  return valor
    .replace(/^[\s:\-–]+/, '')
    .replace(/[\s,.;:]+$/, '')
    .replace(/\s+(?:y|e)$/i, '')
    .trim();
}

function extraerCorreo(texto: string): { email: string | null; texto: string } {
  const m = RE_TOKEN_CORREO.exec(texto);
  if (!m) return { email: null, texto };
  const email = m[0].replace(/[.,;:]+$/, '');
  if (!esCorreoValido(email)) throw new RechazoDeliberado(`Correo inválido: "${email}".\n${EJEMPLO_NATURAL}`);
  return { email, texto: enmascarar(texto, m.index, m.index + m[0].length) };
}

function normalizarRutSuelto(crudo: string): string | null {
  const directo = normalizarRut(crudo);
  if (directo) return directo;
  const limpio = crudo.replace(/[.\s]/g, '');
  return normalizarRut(`${limpio.slice(0, -1)}-${limpio.slice(-1)}`);
}

function extraerRut(texto: string): { rut: string | null; texto: string } {
  const conGuion = [...texto.matchAll(RE_RUT_CON_GUION)].map((m) => ({ crudo: m[0], indice: m.index }));
  // Los sin guion se buscan con los otros ya tapados (mismo largo, mismos
  // índices): si no, "78123456-7" también cuenta como "78123456".
  const tapado = texto.replace(RE_RUT_CON_GUION, (m) => ' '.repeat(m.length));
  const sinGuion = [...tapado.matchAll(RE_RUT_SIN_GUION)].map((m) => ({
    crudo: m[1] as string,
    indice: m.index + m[0].lastIndexOf(m[1] as string),
  }));
  const ocurrencias = [...conGuion, ...sinGuion];
  if (ocurrencias.length > 1) {
    const lista = ocurrencias.map((o) => o.crudo).join(' y ');
    throw new RechazoDeliberado(`Hay más de un RUT en el mensaje (${lista}); deja solo el del cliente.\n${EJEMPLO_NATURAL}`);
  }
  const unica = ocurrencias[0];
  if (!unica) return { rut: null, texto };
  const rut = normalizarRutSuelto(unica.crudo);
  if (!rut || !esRutValido(rut)) {
    throw new RechazoDeliberado(`RUT inválido (dígito verificador no calza): "${unica.crudo}".\n${EJEMPLO_NATURAL}`);
  }
  if (RE_RUT_REFERIDO.test(texto.slice(Math.max(0, unica.indice - 16), unica.indice))) {
    throw new RechazoDeliberado(
      `El RUT ${rut} parece parte de la descripción ("… del rut …"). Indica el del cliente con "al rut ${rut}".\n${EJEMPLO_NATURAL}`,
    );
  }
  return { rut, texto: enmascarar(texto, unica.indice, unica.indice + unica.crudo.length) };
}

/** "1.250.000" y "300 000" son miles; "1,5" y "1.5" decimales. */
function aNumero(crudo: string): number {
  const compacto = crudo.replace(/\s/g, '');
  if (/^\d{1,3}(?:[ .]\d{3})+(?:,\d+)?$/.test(crudo)) return Number(compacto.replace(/\./g, '').replace(',', '.'));
  return Number(compacto.replace(',', '.'));
}

function montoDesde(g: Record<string, string | undefined>): MontoLeido {
  const numero = g['numero'] as string;
  const unidad = (g['despues'] ?? g['antes'] ?? '').toUpperCase();
  const esUf = unidad === 'UF';
  if (esUf && /^\d{1,3}\.\d{3}$/.test(numero)) {
    throw new RechazoDeliberado(`En UF usa coma para los decimales ("${numero.replace('.', ',')} UF"): con punto no sé si "${numero}" es mil o uno coma.\n${EJEMPLO_NATURAL}`);
  }
  const factor = g['mult'] ? (FACTORES[g['mult'].toLowerCase()] ?? 1) : 1;
  const valor = aNumero(numero) * factor;
  if (esUf) return parsearMonto(`${valor}UF`);
  if (!Number.isInteger(valor)) {
    throw new RechazoDeliberado(`El monto en pesos debe ser entero, sin decimales: "${numero}${g['mult'] ? ` ${g['mult']}` : ''}".\n${EJEMPLO_NATURAL}`);
  }
  return parsearMonto(String(valor));
}

export function rechazarMontosQueNoSonNeto(texto: string): void {
  if (RE_MONEDA_EXTRANJERA.test(texto)) {
    throw new RechazoDeliberado(`Solo se factura en pesos o UF; no entiendo montos en otra moneda.\n${EJEMPLO_NATURAL}`);
  }
  if (RE_NEGATIVO.test(texto)) {
    throw new RechazoDeliberado(`Veo un monto negativo; una factura no puede tener monto negativo.\n${EJEMPLO_NATURAL}`);
  }
  if ((RE_IVA.test(texto) && !RE_IVA_PERMITIDO.test(texto)) || RE_BRUTO_INTRODUCE.test(texto)) {
    throw new RechazoDeliberado(
      'El monto debe ser el NETO, sin IVA (el agente agrega el 19 %). Si tienes el total con IVA, divídelo por 1,19 y ' +
        `manda el neto con "por un monto de …".\n${EJEMPLO_NATURAL}`,
    );
  }
}

interface Candidato extends MontoLeido {
  desde: number;
  hasta: number;
}

/**
 * El monto necesita una pista ("monto", "$", "UF"/"pesos" o "por <número>");
 * sin pista no se toma ningún número suelto. Se buscan TODOS los candidatos:
 * más de un valor distinto ("300000, perdón, 350000") es ambigüedad, y un
 * número seguido de "la hora" es una tarifa, no el total.
 */
function extraerMonto(texto: string): { monto: MontoLeido | null; texto: string } {
  rechazarMontosQueNoSonNeto(texto);
  const candidatos: Candidato[] = [];
  for (const patron of PATRONES_MONTO) {
    for (const m of texto.matchAll(patron)) {
      const hasta = m.index + m[0].length;
      if (RE_TARIFA.test(texto.slice(hasta))) {
        throw new RechazoDeliberado(`"${m[0].trim()}${texto.slice(hasta).match(RE_TARIFA)?.[0] ?? ''}" parece una tarifa, no el total: manda el monto neto completo.\n${EJEMPLO_NATURAL}`);
      }
      candidatos.push({ ...montoDesde(m.groups ?? {}), desde: m.index, hasta });
    }
  }
  const distintos = [...new Map(candidatos.map((c) => [`${c.moneda}:${c.monto}`, c])).values()];
  if (distintos.length > 1) {
    const lista = distintos.map(formatearMonto).join(' y ');
    throw new RechazoDeliberado(`Veo más de un monto (${lista}); deja solo uno.\n${EJEMPLO_NATURAL}`);
  }
  const unico = distintos[0];
  if (!unico) return { monto: null, texto };
  return { monto: { moneda: unico.moneda, monto: unico.monto }, texto: enmascararTramos(texto, candidatos) };
}

/** Tapa varios tramos (que pueden solaparse: "$300.000" cae dentro de "monto de $300.000") de atrás hacia adelante. */
function enmascararTramos(texto: string, tramos: readonly { desde: number; hasta: number }[]): string {
  const ordenados = [...tramos].sort((a, b) => a.desde - b.desde);
  const fusionados: { desde: number; hasta: number }[] = [];
  for (const t of ordenados) {
    const ultimo = fusionados[fusionados.length - 1];
    if (ultimo && t.desde <= ultimo.hasta) ultimo.hasta = Math.max(ultimo.hasta, t.hasta);
    else fusionados.push({ ...t });
  }
  return fusionados.reduceRight((acc, t) => enmascarar(acc, t.desde, t.hasta), texto);
}

/** Captura el texto libre que sigue al primer inicio que calce, hasta el siguiente límite. */
function capturarCampo(
  texto: string,
  inicios: readonly RegExp[],
  limite: RegExp,
): { valor: string | null; indice: number; texto: string } {
  for (const [indice, inicio] of inicios.entries()) {
    const m = inicio.exec(texto);
    if (!m) continue;
    const desde = m.index + m[0].length;
    const corte = limite.exec(texto.slice(desde));
    const hasta = desde + (corte?.index ?? texto.length - desde);
    const valor = limpiarValor(texto.slice(desde, hasta));
    if (!valor) continue;
    return { valor, indice, texto: enmascarar(texto, m.index, hasta) };
  }
  return { valor: null, indice: -1, texto };
}

function extraerNombre(texto: string): ReturnType<typeof capturarCampo> {
  const formas = INICIOS_NOMBRE.filter((re) => re.test(texto)).length;
  if (formas > 1) {
    throw new RechazoDeliberado(`Indicaste al cliente de dos formas distintas ("cliente …", "a nombre de …"); deja solo una.\n${EJEMPLO_NATURAL}`);
  }
  return capturarCampo(texto, INICIOS_NOMBRE, RE_LIMITE_NOMBRE);
}

function leerCampos(original: string): Campos {
  const c = extraerCorreo(original);
  const r = extraerRut(c.texto);
  const m = extraerMonto(r.texto);
  const n = extraerNombre(m.texto);
  const g = capturarCampo(n.texto, INICIOS_GLOSA, RE_LIMITE_GLOSA);
  return {
    rut: r.rut,
    email: c.email,
    monto: m.monto,
    nombre: n.valor,
    nombreEsCliente: n.indice === INICIO_CLIENTE,
    glosa: g.valor,
  };
}

function formatearMonto({ moneda, monto }: MontoLeido): string {
  if (moneda === 'UF') return `${monto} UF`;
  return `$${String(monto).replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
}

function errorDeCampos(campos: Campos, faltan: string[]): Error {
  const entendido = [
    campos.rut && `RUT ${campos.rut}`,
    campos.nombre && (campos.nombreEsCliente ? `cliente ${campos.nombre}` : `a nombre de ${campos.nombre}`),
    campos.glosa && `servicio "${campos.glosa}"`,
    campos.monto && `monto ${formatearMonto(campos.monto)}`,
    campos.email && `correo ${campos.email}`,
  ].filter((x): x is string => Boolean(x));
  const cabecera = entendido.length > 0 ? `Entendí: ${entendido.join(' · ')}.\n` : 'No entendí la solicitud.\n';
  return new Error(`${cabecera}Me falta: ${faltan.join(' y ')}.\n${EJEMPLO_NATURAL}`);
}

function receptorDesde(campos: Campos): ReceptorSolicitado {
  if (campos.rut && campos.nombreEsCliente) {
    throw new RechazoDeliberado(
      `Dijiste "cliente ${campos.nombre}" y también un RUT (${campos.rut}); usa uno de los dos para que no haya duda ` +
        `de a quién se factura.\n${EJEMPLO_NATURAL}`,
    );
  }
  if (campos.rut) return { tipo: 'rut', rut: campos.rut, email: campos.email, razonSocial: campos.nombre };
  return { tipo: 'existente', clienteTexto: campos.nombre as string, email: campos.email };
}

export function interpretarSolicitudNatural(texto: string): SolicitudFacturaPuntual {
  if (texto.length > LARGO_MAXIMO) {
    throw new RechazoDeliberado(`El mensaje es demasiado largo (${texto.length} caracteres); una solicitud cabe en una o dos líneas.\n${EJEMPLO_NATURAL}`);
  }
  const campos = leerCampos(texto.trim());
  const faltan: string[] = [];
  if (!campos.rut && !campos.nombre) faltan.push('el RUT del cliente (o "cliente <código>" si ya está en el libro)');
  if (!campos.glosa) faltan.push('el servicio ("por el servicio de …")');
  if (!campos.monto) faltan.push('el monto neto ("por un monto de …")');
  if (faltan.length > 0) throw errorDeCampos(campos, faltan);

  const receptor = receptorDesde(campos);
  const { moneda, monto } = campos.monto as MontoLeido;
  try {
    return esquemaSolicitudPuntual.parse({ receptor, moneda, monto, glosa: campos.glosa });
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new Error(`${error.issues.map((i) => i.message).join('; ')}.\n${EJEMPLO_NATURAL}`);
    }
    throw error;
  }
}

/**
 * `/factura …` conserva el parser estricto; un JSON es una solicitud
 * estructurada (panel web) y no se interpreta; cualquier otro texto es una
 * frase. Una estructurada inválida es un rechazo deliberado: Claude no la toca.
 */
export function interpretarSolicitud(texto: string): SolicitudFacturaPuntual {
  const limpio = texto.trim();
  if (limpio.startsWith('/factura')) return parsearSolicitudFactura(limpio);
  if (limpio.startsWith('{')) {
    try {
      return parsearSolicitudEstructurada(limpio);
    } catch (error) {
      throw new RechazoDeliberado((error as Error).message);
    }
  }
  return interpretarSolicitudNatural(limpio);
}
