// src/domain/validacion.ts
import { z } from 'zod';
import { esRutValido, normalizarRut } from './rut.js';

const VERDADEROS = new Set(['true', 'verdadero', '1', 'si', 'sí']);
const FALSOS = new Set(['false', 'falso', '0', 'no']);

export function parsearBooleano(valor: string): boolean {
  const v = valor.trim().toLowerCase();
  if (VERDADEROS.has(v)) return true;
  if (FALSOS.has(v)) return false;
  throw new Error(`Valor booleano no reconocido: "${valor}"`);
}

const RE_CORREO = /^[^\s@;]+@[^\s@;]+\.[^\s@;]+$/;

export function esCorreoValido(valor: string): boolean {
  return RE_CORREO.test(valor.trim());
}

export function parsearDestinatarios(campo: string): string[] {
  const correos = campo
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  if (correos.length === 0) throw new Error('Se requiere al menos un correo válido');
  for (const correo of correos) {
    if (!RE_CORREO.test(correo)) throw new Error(`Correo inválido: "${correo}"`);
  }
  return correos;
}

const rutValidado = z.string().transform((v, ctx) => {
  if (!esRutValido(v)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `RUT inválido: "${v}"` });
    return z.NEVER;
  }
  return normalizarRut(v) as string;
});

const booleano = z.string().transform((v, ctx) => {
  try {
    return parsearBooleano(v);
  } catch (error) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: error instanceof Error ? error.message : `Valor booleano no reconocido: "${v}"`,
    });
    return z.NEVER;
  }
});
const correo = z.string().regex(RE_CORREO, 'Correo inválido');

function esFechaDeCalendario(v: string): boolean {
  const fecha = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(fecha.getTime()) && fecha.toISOString().slice(0, 10) === v;
}

const fechaIso = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha debe ser AAAA-MM-DD')
  .refine(esFechaDeCalendario, 'Fecha inexistente en el calendario');
const idNoVacio = z.string().trim().min(1);

/**
 * El empresa_id entra en rutas de PDF, claves de R2 y carpetas de evidencia.
 * Se exige un identificador plano (EMP-001) en el borde: sanearlo después
 * haría que "E/1" y "E1" compartieran carpeta y se pisaran los PDFs.
 */
const RE_EMPRESA_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
export function esEmpresaIdValido(valor: string): boolean {
  return RE_EMPRESA_ID.test(valor);
}
const idEmpresa = z
  .string()
  .trim()
  .refine(esEmpresaIdValido, 'empresa_id solo admite letras, números, guion y guion bajo (ej. EMP-001)');

const celdaNumerica = z.union([
  z.number(),
  z.string().trim().min(1, 'Celda numérica vacía'),
]);
const numeroDeCelda = (esquema: z.ZodNumber) => celdaNumerica.pipe(z.coerce.number()).pipe(esquema);

export const esquemaEmpresa = z.object({
  empresa_id: idEmpresa,
  rut_emisor: rutValidado,
  razon_social: idNoVacio,
  email_remitente: correo,
  email_copia: correo,
  activo: booleano,
});

export const esquemaCliente = z.object({
  cliente_id: idNoVacio,
  razon_social: idNoVacio,
  nombre_carpeta: idNoVacio,
  rut_cliente: rutValidado,
  email_facturacion: z.string().refine((v) => {
    try { parsearDestinatarios(v); return true; } catch { return false; }
  }, 'email_facturacion debe contener correos válidos separados por ;'),
  giro: z.string(),
  direccion: z.string(),
  comuna: z.string(),
  ciudad: z.string(),
  activo: booleano,
});

export const esquemaCobro = z
  .object({
    cobro_id: idNoVacio,
    empresa_id: idEmpresa,
    cliente_id: idNoVacio,
    descripcion_servicio: idNoVacio,
    moneda: z.enum(['CLP', 'UF']),
    monto_neto: numeroDeCelda(z.number().positive()),
    cantidad: numeroDeCelda(z.number().positive()),
    frecuencia: z.literal('MENSUAL'),
    dia_emision: numeroDeCelda(z.number().int().min(1).max(28)),
    forma_pago: z.enum(['CONTADO', 'CREDITO']),
    dias_vencimiento: numeroDeCelda(z.number().int().min(0)),
    fecha_inicio: fechaIso,
    fecha_fin: z
      .string()
      .transform((v) => (v.trim() === '' ? null : v))
      .pipe(fechaIso.nullable()),
    activo: booleano,
  })
  .superRefine((c, ctx) => {
    if (c.forma_pago === 'CONTADO' && c.dias_vencimiento !== 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'CONTADO exige dias_vencimiento = 0' });
    }
    if (c.moneda === 'CLP' && !Number.isInteger(c.monto_neto)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'monto_neto CLP debe ser entero' });
    }
  });

export type EmpresaValidada = z.output<typeof esquemaEmpresa>;
export type ClienteValidado = z.output<typeof esquemaCliente>;
export type CobroValidado = z.output<typeof esquemaCobro>;

/**
 * Borde común de las solicitudes de factura puntual, venga de donde venga
 * (Telegram hoy; WhatsApp y el panel web después). Las mismas reglas que
 * `esquemaCobro` donde aplican: CLP entero, monto positivo.
 */
export const esquemaSolicitudPuntual = z
  .object({
    receptor: z.discriminatedUnion('tipo', [
      z.object({ tipo: z.literal('existente'), clienteTexto: idNoVacio, email: correo.nullable() }),
      z.object({
        tipo: z.literal('rut'),
        rut: rutValidado,
        email: correo.nullable(),
        razonSocial: z.string().trim().min(3, 'La razón social debe tener al menos 3 caracteres').nullable(),
      }),
    ]),
    moneda: z.enum(['CLP', 'UF']),
    monto: z.number().finite('El monto debe ser finito').positive('El monto debe ser positivo'),
    glosa: z.string().trim().min(3, 'La descripción debe tener al menos 3 caracteres'),
  })
  .superRefine((s, ctx) => {
    if (s.moneda === 'CLP' && !Number.isInteger(s.monto)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'El monto CLP debe ser entero (sin decimales)' });
    }
  });

export type SolicitudPuntualValidada = z.output<typeof esquemaSolicitudPuntual>;
