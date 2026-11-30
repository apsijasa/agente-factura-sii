// src/store/maestros-d1.ts
// Maestros en Cloudflare D1 (vía la API privada del Worker): la fuente de
// verdad de la plataforma multi-emisor. Los clientes viven POR EMPRESA
// (PK empresa_id + cliente_id): CLI-001 de una empresa no es CLI-001 de otra.
// No hay espejo de facturas: invoice_runs es la vista.
import { z } from 'zod';
import type { FilaFacturasExcel } from '../adapters/excel/excel-adapter.js';
import { normalizarRut } from '../domain/rut.js';
import { esquemaCliente, esquemaCobro, esquemaEmpresa } from '../domain/validacion.js';
import type { Cliente, CobroRecurrente, Empresa } from '../domain/tipos.js';
import type { ApiCloudflare } from './api-cloudflare.js';
import type { IMaestros } from './maestros.js';

// Las filas de D1 se validan con los MISMOS esquemas del dominio que el libro
// (RUT, fechas de calendario, CONTADO ⇒ 0 días, CLP entero…): un dato que el
// libro rechazaría tampoco llega a prepare desde D1. Para eso se presentan
// como filas "de libro": activo como TRUE/FALSE y fecha_fin vacía en vez de NULL.
const activoD1 = z.number().int().transform((n) => n !== 0);
const comoFila = (r: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === null || v === undefined ? '' : String(v)]));
const filaEmpresaD1 = z.object({
  rut: z.string(), tipo_venta: z.string(), tipo_compra: z.string(), ciudad_emisor: z.string().nullable(), activo: activoD1,
});

const rutNormalizado = (v: string): string => normalizarRut(v) ?? v;

export class MaestrosD1 implements IMaestros {
  readonly origen = 'd1' as const;
  readonly tieneEspejo = false;

  constructor(private readonly api: ApiCloudflare) {}

  async listarEmpresas(): Promise<Empresa[]> {
    const { results } = await this.api.consulta('empresas');
    return results.map((r) => {
      const extra = filaEmpresaD1.parse(r);
      const base = esquemaEmpresa.parse({ ...comoFila(r), rut_emisor: extra.rut, activo: extra.activo ? 'TRUE' : 'FALSE' });
      return { ...base, tipo_venta: extra.tipo_venta, tipo_compra: extra.tipo_compra, ciudad_emisor: extra.ciudad_emisor };
    });
  }

  async listarClientes(empresaId: string): Promise<Cliente[]> {
    const { results } = await this.api.consulta('clientes_de_empresa', [empresaId]);
    return results.map((r) => {
      const fila = comoFila(r);
      return esquemaCliente.parse({ ...fila, rut_cliente: fila['rut'], activo: activoD1.parse(r['activo']) ? 'TRUE' : 'FALSE' });
    });
  }

  async listarCobros(): Promise<CobroRecurrente[]> {
    const { results } = await this.api.consulta('cobros');
    return results.map((r) => esquemaCobro.parse({ ...comoFila(r), activo: activoD1.parse(r['activo']) ? 'TRUE' : 'FALSE' }));
  }

  /** Alta estricta: un cliente_id o un RUT repetido en la misma empresa falla. */
  async agregarCliente(empresaId: string, c: Cliente): Promise<void> {
    await this.api.consulta('insertar_cliente', [empresaId, c.cliente_id, rutNormalizado(c.rut_cliente), c.razon_social, c.nombre_carpeta, c.email_facturacion, c.giro, c.direccion, c.comuna, c.ciudad, c.activo ? 1 : 0]);
  }

  /** Alta o actualización de una empresa (sync desde el libro, `empresa-nueva`). */
  async guardarEmpresa(e: Empresa): Promise<void> {
    await this.api.consulta('guardar_empresa', [e.empresa_id, rutNormalizado(e.rut_emisor), e.razon_social, e.email_remitente, e.email_copia, e.tipo_venta, e.tipo_compra, e.ciudad_emisor, e.activo ? 1 : 0]);
  }

  async guardarCliente(empresaId: string, c: Cliente): Promise<void> {
    await this.api.consulta('guardar_cliente', [empresaId, c.cliente_id, rutNormalizado(c.rut_cliente), c.razon_social, c.nombre_carpeta, c.email_facturacion, c.giro, c.direccion, c.comuna, c.ciudad, c.activo ? 1 : 0]);
  }

  async guardarCobro(c: CobroRecurrente): Promise<void> {
    await this.api.consulta('guardar_cobro', [
      c.cobro_id, c.empresa_id, c.cliente_id, c.descripcion_servicio, c.moneda, c.monto_neto, c.cantidad, c.frecuencia,
      c.dia_emision, c.forma_pago, c.dias_vencimiento, c.fecha_inicio, c.fecha_fin, c.activo ? 1 : 0,
    ]);
  }

  // Sin espejo: invoice_runs ya tiene todo y el panel lo lee de ahí.
  async reflejarFactura(fila: FilaFacturasExcel): Promise<void> {
    void fila;
  }
  async actualizarFactura(facturaId: string, cambios: Partial<FilaFacturasExcel>): Promise<void> {
    void facturaId;
    void cambios;
  }
  async listarEspejo(): Promise<Record<string, string>[]> {
    return [];
  }
}
