// src/store/maestros-excel.ts
// Maestros en el libro de OneDrive (tblEmpresas, tblClientes,
// tblCobrosRecurrentes) más el espejo tblFacturas. La clasificación SII del
// emisor (tipo de venta/compra, ciudad) no está en el libro: viene de
// `config.emisores`, indexada por empresa_id, y aquí se une a cada empresa.
import type { ExcelAdapter, FilaFacturasExcel } from '../adapters/excel/excel-adapter.js';
import type { ClasificacionEmisor } from '../domain/motor.js';
import type { Cliente, CobroRecurrente, Empresa } from '../domain/tipos.js';
import { esquemaCliente, esquemaCobro, esquemaEmpresa } from '../domain/validacion.js';
import type { IMaestros } from './maestros.js';

export class MaestrosExcel implements IMaestros {
  readonly origen = 'excel' as const;
  readonly tieneEspejo = true;

  constructor(
    private readonly excel: ExcelAdapter,
    private readonly clasificaciones: Record<string, ClasificacionEmisor>,
  ) {}

  async listarEmpresas(): Promise<Empresa[]> {
    const filas = (await this.excel.leerTabla('tblEmpresas')).map((f) => esquemaEmpresa.parse(f));
    return filas.map((fila) => {
      const clasificacion = this.clasificaciones[fila.empresa_id];
      // Una empresa inactiva sin clasificación no bloquea a las demás: solo se
      // exige a las que pueden emitir.
      if (!clasificacion && fila.activo) {
        throw new Error(`Sin clasificación SII para ${fila.empresa_id} en config.emisores (tipoVenta, tipoCompra, ciudadEmisor)`);
      }
      return {
        ...fila,
        tipo_venta: clasificacion?.tipoVenta ?? '',
        tipo_compra: clasificacion?.tipoCompra ?? '',
        ciudad_emisor: clasificacion?.ciudadEmisor ?? null,
      };
    });
  }

  // tblClientes no tiene columna empresa_id: el libro es de un solo emisor.
  async listarClientes(empresaId: string): Promise<Cliente[]> {
    void empresaId; // el libro no distingue empresa
    return (await this.excel.leerTabla('tblClientes')).map((f) => esquemaCliente.parse(f));
  }

  async listarCobros(): Promise<CobroRecurrente[]> {
    return (await this.excel.leerTabla('tblCobrosRecurrentes')).map((f) => esquemaCobro.parse(f));
  }

  async agregarCliente(empresaId: string, cliente: Cliente): Promise<void> {
    void empresaId; // el libro no distingue empresa
    await this.excel.agregarFilaClientes({ ...cliente, activo: cliente.activo ? 'TRUE' : 'FALSE' });
  }

  async reflejarFactura(fila: FilaFacturasExcel): Promise<void> {
    await this.excel.agregarFilaFacturas(fila);
  }

  async actualizarFactura(facturaId: string, cambios: Partial<FilaFacturasExcel>): Promise<void> {
    await this.excel.actualizarFilaFacturas(facturaId, cambios);
  }

  async listarEspejo(): Promise<Record<string, string>[]> {
    return this.excel.leerTabla('tblFacturas');
  }
}
