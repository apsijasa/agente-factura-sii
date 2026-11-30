// src/cli/comandos-maestros.ts
// Comandos de administración de los maestros en D1: carga desde el libro de
// OneDrive (idempotente, sirve de sincronización mientras el libro siga
// siendo donde CTA edita) y alta de una empresa emisora nueva.
import type { ClasificacionEmisor } from '../domain/motor.js';
import type { Cliente, CobroRecurrente, Empresa } from '../domain/tipos.js';
import { esRutValido, normalizarRut } from '../domain/rut.js';
import { esCorreoValido, esEmpresaIdValido } from '../domain/validacion.js';
import type { ExcelAdapter } from '../adapters/excel/excel-adapter.js';
import { MaestrosExcel } from '../store/maestros-excel.js';
import type { MaestrosD1 } from '../store/maestros-d1.js';
import { logger } from '../services/logger.js';

export interface ResultadoSync {
  empresas: number;
  clientes: number;
  cobros: number;
  /** Lo que no se cargó y por qué (clientes sin empresa, receptores distintos ya en D1). */
  omitidos: string[];
}

/**
 * A qué empresas de D1 pertenece cada cliente del libro. El libro no lo dice
 * (tblClientes es global), así que se deduce de los cobros: un cliente va
 * bajo cada empresa que le cobra. Sin cobros, solo si el libro tiene UNA
 * empresa activa; con varias no se adivina y se informa.
 */
function empresasDeCadaCliente(empresas: Empresa[], clientes: Cliente[], cobros: CobroRecurrente[]): Map<string, Set<string>> {
  const activas = empresas.filter((e) => e.activo).map((e) => e.empresa_id);
  const porCliente = new Map<string, Set<string>>(clientes.map((c) => [c.cliente_id, new Set<string>()]));
  for (const c of cobros) porCliente.get(c.cliente_id)?.add(c.empresa_id);
  if (activas.length === 1) for (const conjunto of porCliente.values()) conjunto.add(activas[0] as string);
  return porCliente;
}

function validarRelaciones(empresas: Empresa[], clientes: Cliente[], cobros: CobroRecurrente[]): void {
  const idsEmpresa = new Set(empresas.map((e) => e.empresa_id));
  const idsCliente = new Set(clientes.map((c) => c.cliente_id));
  const problemas = cobros.flatMap((c) => [
    ...(idsEmpresa.has(c.empresa_id) ? [] : [`cobro ${c.cobro_id}: empresa ${c.empresa_id} no está en tblEmpresas`]),
    ...(idsCliente.has(c.cliente_id) ? [] : [`cobro ${c.cobro_id}: cliente ${c.cliente_id} no está en tblClientes`]),
  ]);
  if (problemas.length > 0) throw new Error(`El libro tiene relaciones rotas; no se cargó nada:\n- ${problemas.join('\n- ')}`);
}

/** Carga un cliente bajo una empresa, salvo que D1 ya tenga ahí otro receptor con ese cliente_id. */
async function cargarCliente(d1: MaestrosD1, empresaId: string, c: Cliente, omitidos: string[]): Promise<boolean> {
  const existente = (await d1.listarClientes(empresaId)).find((x) => x.cliente_id === c.cliente_id);
  if (existente && existente.rut_cliente !== c.rut_cliente) {
    omitidos.push(`${empresaId}/${c.cliente_id}: en D1 es otro receptor (RUT distinto); no se sobrescribe`);
    return false;
  }
  await d1.guardarCliente(empresaId, c);
  return true;
}

/**
 * Copia empresas, clientes y cobros del libro a D1 con upserts: correr dos
 * veces deja lo mismo. Valida las relaciones del libro ANTES de escribir, y
 * nunca pisa un receptor que D1 ya tiene con otro RUT bajo el mismo
 * cliente_id: en esa empresa ese código es de otra persona (los clientes de
 * D1 son por empresa) y se omite informándolo.
 */
export async function ejecutarSyncMaestros(
  excel: ExcelAdapter,
  clasificaciones: Record<string, ClasificacionEmisor>,
  d1: MaestrosD1,
): Promise<ResultadoSync> {
  const libro = new MaestrosExcel(excel, clasificaciones);
  const [empresas, clientes, cobros] = await Promise.all([libro.listarEmpresas(), libro.listarClientes(''), libro.listarCobros()]);
  validarRelaciones(empresas, clientes, cobros);
  const destino = empresasDeCadaCliente(empresas, clientes, cobros);
  const omitidos: string[] = [];
  for (const e of empresas) await d1.guardarEmpresa(e);
  let cargados = 0;
  for (const c of clientes) {
    const empresasDelCliente = destino.get(c.cliente_id) ?? new Set<string>();
    if (empresasDelCliente.size === 0) {
      omitidos.push(`${c.cliente_id}: sin cobros y con varias empresas activas, no se sabe a cuál pertenece`);
      continue;
    }
    for (const empresaId of empresasDelCliente) {
      if (await cargarCliente(d1, empresaId, c, omitidos)) cargados += 1;
    }
  }
  for (const c of cobros) await d1.guardarCobro(c);
  const resultado = { empresas: empresas.length, clientes: cargados, cobros: cobros.length, omitidos };
  logger.info(resultado, 'maestros sincronizados desde el libro a D1');
  return resultado;
}

export interface DatosEmpresaNueva {
  empresa_id: string;
  rut: string;
  razon_social: string;
  email_remitente: string;
  email_copia: string;
  tipo_venta: string;
  tipo_compra: string;
  ciudad_emisor: string | null;
}

/**
 * Alta de una empresa emisora en D1. Queda activa, pero emitir por ella exige
 * además que la persona de CTA esté autorizada en el SII para esa empresa y
 * un `preview-sii` que calce; la salida lo recuerda.
 */
export async function ejecutarEmpresaNueva(d1: MaestrosD1, datos: DatosEmpresaNueva): Promise<Empresa> {
  if (!esEmpresaIdValido(datos.empresa_id)) {
    throw new Error(`empresa_id inválido: "${datos.empresa_id}" (solo letras, números, guion y guion bajo, ej. EMP-002)`);
  }
  const rut = normalizarRut(datos.rut);
  if (!rut || !esRutValido(rut)) throw new Error(`RUT inválido: "${datos.rut}"`);
  if ((await d1.listarEmpresas()).some((e) => e.empresa_id === datos.empresa_id || e.rut_emisor === rut)) {
    throw new Error(`Ya existe una empresa con ese empresa_id o ese RUT; use sync-maestros o edite la existente.`);
  }
  const empresa: Empresa = {
    empresa_id: datos.empresa_id,
    rut_emisor: rut,
    razon_social: datos.razon_social.trim(),
    email_remitente: datos.email_remitente.trim(),
    email_copia: datos.email_copia.trim(),
    tipo_venta: datos.tipo_venta.trim(),
    tipo_compra: datos.tipo_compra.trim(),
    ciudad_emisor: datos.ciudad_emisor?.trim() || null,
    activo: true,
  };
  if (!empresa.razon_social || !empresa.tipo_venta || !empresa.tipo_compra) {
    throw new Error('razón social, tipo de venta y tipo de compra son obligatorios');
  }
  for (const correo of [empresa.email_remitente, empresa.email_copia]) {
    if (!esCorreoValido(correo)) throw new Error(`Correo inválido: "${correo}"`);
  }
  await d1.guardarEmpresa(empresa);
  logger.info({ empresaId: empresa.empresa_id }, 'empresa emisora dada de alta en D1');
  return empresa;
}
