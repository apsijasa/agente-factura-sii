// src/services/interprete-claude.ts
// Respaldo con Claude para las frases que las reglas no entienden ("me haces
// una facturita para … son 250 lucas por …"). Claude solo EXTRAE campos con
// salida estructurada; aquí se comprueba que cada dato extraído aparezca
// literalmente en el mensaje (un RUT, un correo o un monto inventado se
// rechazan), el resultado pasa por el mismo esquema Zod que los otros canales,
// y después viene la aprobación humana de siempre. Claude jamás emite.
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
// El helper zodOutputFormat del SDK espera esquemas de zod v4; el resto del
// proyecto sigue en v3 (zod 3.25 trae ambas entradas).
import { z } from 'zod/v4';
import { normalizarRut } from '../domain/rut.js';
import { esquemaSolicitudPuntual } from '../domain/validacion.js';
import type { ReceptorSolicitado, SolicitudFacturaPuntual } from '../domain/tipos.js';
import { RechazoDeliberado, interpretarSolicitud, rechazarMontosQueNoSonNeto } from './interprete-natural.js';
import { logger } from './logger.js';

/** Lo que Claude devuelve: campos sueltos o null; nunca una decisión. */
export const esquemaExtraccion = z.object({
  es_solicitud_de_factura: z.boolean(),
  rut: z.string().nullable(),
  cliente_codigo: z.string().nullable(),
  razon_social: z.string().nullable(),
  email: z.string().nullable(),
  monto: z.number().nullable(),
  moneda: z.enum(['CLP', 'UF']).nullable(),
  glosa: z.string().nullable(),
});
export type Extraccion = z.infer<typeof esquemaExtraccion>;

export interface ExtractorSolicitud {
  extraer(texto: string): Promise<Extraccion | null>;
}

const INSTRUCCIONES =
  'Extraes los datos de una solicitud de factura electrónica chilena escrita en lenguaje coloquial. ' +
  'Devuelve solo lo que el mensaje dice de forma explícita; lo que no esté, null. No inventes ni completes. ' +
  'rut: el RUT del cliente a facturar, tal como aparece. cliente_codigo: un código como CLI-022 si lo nombra en vez del RUT. ' +
  'razon_social: el nombre de la empresa o persona a la que se factura, si lo dice. email: el correo al que enviar el PDF. ' +
  'monto: el monto NETO en número (sin IVA); "250 lucas" es 250000, "1,5 millones" es 1500000, "33,5 UF" es 33.5. ' +
  'moneda: UF si el monto es en UF, CLP en cualquier otro caso con monto. glosa: la descripción del servicio, breve. ' +
  'es_solicitud_de_factura: false si el mensaje no pide emitir una factura.';

/** Extractor real: una llamada a Claude con salida estructurada. */
export function crearExtractorClaude(cliente = new Anthropic()): ExtractorSolicitud {
  return {
    async extraer(texto) {
      const respuesta = await cliente.messages.parse({
        model: 'claude-opus-5-5',
        max_tokens: 1024,
        output_config: { effort: 'low', format: zodOutputFormat(esquemaExtraccion) },
        system: INSTRUCCIONES,
        messages: [{ role: 'user', content: texto }],
      });
      if (respuesta.stop_reason === 'refusal' || !respuesta.parsed_output) {
        logger.warn({ stop: respuesta.stop_reason }, 'Claude no devolvió una extracción utilizable');
        return null;
      }
      return respuesta.parsed_output;
    },
  };
}

const MULTIPLICADORES = String.raw`(?:mil|k|lucas?|mill[oó]n(?:es)?|palos?)`;
const esc = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * El monto tal como se escribe en Chile: 300000, 300.000, 300 mil, 300k, 250
 * lucas, 1,5 millones, 0,5 millones, 33,5 UF, mil, un millón. Un número "a
 * secas" no vale si en el texto va seguido de un multiplicador: "250" no es lo
 * que dice "250 lucas". Y la palabra sola ("mil") vale 1000 solo si NO viene
 * precedida de una cifra: "300 mil" no contiene "mil pesos" (Codex 30-11-2026).
 */
export function montoApareceEnTexto(monto: number, texto: string): boolean {
  const t = texto.toLowerCase();
  const formas = (n: number): string[] => {
    const entero = Number.isInteger(n) ? String(n) : null;
    const conPuntos = entero ? entero.replace(/\B(?=(\d{3})+(?!\d))/g, '.') : null;
    const decimalComa = Number.isInteger(n) ? null : String(n).replace('.', ',');
    return [entero, conPuntos, decimalComa, Number.isInteger(n) ? null : String(n)].filter((x): x is string => Boolean(x));
  };
  const aSecas = (f: string) => new RegExp(`(^|[^\\d.,])${esc(f)}(?![\\d.,])(?!\\s*${MULTIPLICADORES}\\b)`);
  if (formas(monto).some((f) => aSecas(f).test(t))) return true;
  for (const [factor, palabras] of [[1_000, ['mil', 'k', 'lucas', 'luca']], [1_000_000, ['millón', 'millon', 'millones', 'palos', 'palo']]] as const) {
    const base = monto / factor;
    if (base <= 0 || !/^\d{1,3}(\.\d+)?$/.test(String(base))) continue;
    // La cifra antes de la palabra, con "," o "." como decimal. Para 1, además
    // la palabra sola o con artículo ("mil", "un millón"), nunca tras una cifra.
    const cifras = formas(base).map((b) => `${esc(b).replace('\\.', '[.,]')}\\s*`);
    if (base === 1) cifras.push('(?:una?\\s+)?');
    for (const c of cifras) {
      for (const p of palabras) {
        if (new RegExp(`(^|[^\\d.,\\s])\\s*${c}${p}\\b`).test(t)) return true;
      }
    }
  }
  return false;
}

/** Los RUT que de verdad están escritos en el mensaje, normalizados. */
function rutsDelTexto(texto: string): Set<string> {
  const ruts = new Set<string>();
  for (const token of texto.split(/[^\dkK.-]+/i)) {
    const conGuion = token.includes('-') ? token : token.replace(/^(\d+)([\dkK])$/i, '$1-$2');
    const rut = normalizarRut(conGuion);
    if (rut) ruts.add(rut);
  }
  return ruts;
}

const CARACTERES_CORREO = String.raw`[A-Za-z0-9._%+-]`;
const CARACTERES_CODIGO = String.raw`[A-Za-z0-9-]`;

/**
 * Cada identificador extraído tiene que estar escrito ENTERO en el mensaje,
 * con sus límites: "pagosprivado@x.cl" no es "pagos.privado@x.cl", "CLI-022"
 * no está en "CLI-0220" y "78123456-7" no está dentro de "178123456-7". Una
 * comparación laxa de subcadenas aceptaba esos tres (Codex 30-11-2026).
 */
function exigirPresente(nombre: string, valor: string | null, texto: string, presente: (v: string) => boolean): void {
  if (valor === null) return;
  if (!presente(valor)) {
    throw new Error(`Claude extrajo un ${nombre} que no aparece en el mensaje ("${valor}"); por seguridad no se usa.`);
  }
}

function tokenEntero(valor: string, texto: string, clase: string): boolean {
  return new RegExp(`(^|[^${clase.slice(1, -1)}])${esc(valor)}(?!${clase})`, 'i').test(texto);
}

function receptorDesde(e: Extraccion): ReceptorSolicitado {
  if (e.rut) return { tipo: 'rut', rut: e.rut, email: e.email, razonSocial: e.razon_social };
  if (e.cliente_codigo) return { tipo: 'existente', clienteTexto: e.cliente_codigo, email: e.email };
  throw new Error('Claude no encontró ni RUT ni código de cliente en el mensaje.');
}

/**
 * Primero las reglas (determinista); si no entienden y hay extractor, Claude.
 * El error que vuelve al chat es el de las reglas, que explica qué falta.
 */
export async function interpretarConRespaldo(
  texto: string,
  extractor: ExtractorSolicitud | null,
): Promise<{ solicitud: SolicitudFacturaPuntual; interprete: 'reglas' | 'claude' }> {
  let errorReglas: Error;
  try {
    return { solicitud: interpretarSolicitud(texto), interprete: 'reglas' };
  } catch (error) {
    errorReglas = error as Error;
  }
  // Un rechazo deliberado de las reglas no se reabre: Claude solo entra cuando
  // las reglas no ENTENDIERON. Y las guardas de texto (negativo, otra moneda,
  // total con IVA) se vuelven a correr por si las reglas fallaron antes de llegar.
  if (errorReglas instanceof RechazoDeliberado || !extractor) throw errorReglas;
  rechazarMontosQueNoSonNeto(texto);
  const e = await extractor.extraer(texto);
  if (!e || !e.es_solicitud_de_factura) throw errorReglas;

  const ruts = rutsDelTexto(texto);
  exigirPresente('RUT', e.rut, texto, (v) => {
    const rut = normalizarRut(v);
    return rut !== null && ruts.has(rut);
  });
  exigirPresente('correo', e.email, texto, (v) => tokenEntero(v, texto, CARACTERES_CORREO));
  exigirPresente('código de cliente', e.cliente_codigo, texto, (v) => tokenEntero(v, texto, CARACTERES_CODIGO));
  if (e.monto !== null && !montoApareceEnTexto(e.monto, texto)) {
    throw new Error(`Claude extrajo un monto que no aparece en el mensaje (${e.monto}); por seguridad no se usa.`);
  }
  // La moneda también tiene que estar escrita: UF solo si el mensaje dice UF.
  const diceUf = /\d\s*uf\b/i.test(texto) || /\buf\s*\d/i.test(texto);
  if ((e.moneda === 'UF') !== diceUf) {
    throw new Error(`Claude extrajo la moneda ${e.moneda ?? 'CLP'} pero el mensaje ${diceUf ? 'habla de UF' : 'no menciona UF'}; por seguridad no se usa.`);
  }
  if (e.monto === null || !e.glosa) throw errorReglas;

  const solicitud = esquemaSolicitudPuntual.parse({
    receptor: receptorDesde(e),
    moneda: e.moneda ?? 'CLP',
    monto: e.monto,
    glosa: e.glosa,
  });
  logger.info({ interprete: 'claude' }, 'solicitud interpretada por Claude tras fallar las reglas');
  return { solicitud, interprete: 'claude' };
}
