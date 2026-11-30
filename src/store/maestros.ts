// src/store/maestros.ts
// Puerto de los datos maestros (empresas emisoras, clientes/receptores y
// cobros recurrentes) y del espejo legible de facturas. Dos implementaciones:
// el libro de OneDrive (modo local y transición) y Cloudflare D1 (la
// plataforma multi-emisor). La lógica de negocio depende del puerto, nunca
// del libro ni de D1 directamente.
import type { FilaFacturasExcel } from '../adapters/excel/excel-adapter.js';
import type { Cliente, CobroRecurrente, Empresa } from '../domain/tipos.js';

export type OrigenMaestros = 'excel' | 'd1';

export interface IMaestros {
  readonly origen: OrigenMaestros;
  /**
   * El libro tiene tblFacturas, un espejo que el agente mantiene y con el que
   * se reconcilia; en D1 invoice_runs ya es la vista y no hay espejo.
   */
  readonly tieneEspejo: boolean;
  listarEmpresas(): Promise<Empresa[]>;
  /** Clientes de una empresa. El libro no distingue empresa: devuelve todos. */
  listarClientes(empresaId: string): Promise<Cliente[]>;
  listarCobros(): Promise<CobroRecurrente[]>;
  agregarCliente(empresaId: string, cliente: Cliente): Promise<void>;
  reflejarFactura(fila: FilaFacturasExcel): Promise<void>;
  actualizarFactura(facturaId: string, cambios: Partial<FilaFacturasExcel>): Promise<void>;
  listarEspejo(): Promise<Record<string, string>[]>;
}
