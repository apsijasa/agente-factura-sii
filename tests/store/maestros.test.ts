// tests/store/maestros.test.ts
// Las dos implementaciones del puerto IMaestros: el libro de OneDrive (con la
// clasificación SII desde config.emisores) y D1 vía el Worker real contra una
// D1 emulada. D1 es el modelo multi-emisor: clientes por empresa.
import { describe, expect, it, vi } from 'vitest';
import { MaestrosExcel } from '../../src/store/maestros-excel.js';
import { MaestrosD1 } from '../../src/store/maestros-d1.js';
import { crearCloudflareFalso } from './cloudflare-falso.js';
import type { Cliente, CobroRecurrente, Empresa } from '../../src/domain/tipos.js';

const filaEmpresa = { empresa_id: 'E1', rut_emisor: '12.345.678-5', razon_social: 'Emisora SpA', email_remitente: 'f@e.cl', email_copia: 'c@e.cl', activo: 'TRUE' };
const filaCliente = { cliente_id: 'CLI-001', razon_social: 'Cliente Ltda', nombre_carpeta: 'NCA', rut_cliente: '11.111.111-1', email_facturacion: 'pagos@cliente.cl', giro: 'Servicios', direccion: 'Calle 1', comuna: 'Prov', ciudad: 'Stgo', activo: 'TRUE' };
const filaCobro = { cobro_id: 'C1', empresa_id: 'E1', cliente_id: 'CLI-001', descripcion_servicio: 'Asesoría', moneda: 'UF', monto_neto: '33.5', cantidad: '1', frecuencia: 'MENSUAL', dia_emision: '5', forma_pago: 'CONTADO', dias_vencimiento: '0', fecha_inicio: '2026-01-01', fecha_fin: '', activo: 'TRUE' };

function excelFalso() {
  const tablas: Record<string, Record<string, string>[]> = {
    tblEmpresas: [filaEmpresa], tblClientes: [filaCliente], tblCobrosRecurrentes: [filaCobro], tblFacturas: [{ factura_id: 'X', folio_sii: '' }],
  };
  return {
    leerTabla: vi.fn(async (nombre: string) => tablas[nombre] ?? []),
    agregarFilaFacturas: vi.fn(async () => undefined),
    agregarFilaClientes: vi.fn(async () => undefined),
    actualizarFilaFacturas: vi.fn(async () => undefined),
  };
}

describe('MaestrosExcel', () => {
  const clasificaciones = { E1: { tipoVenta: 'Del Giro', tipoCompra: 'Del Giro', ciudadEmisor: 'Santiago' } };

  it('une cada empresa del libro con su clasificación SII de config.emisores', async () => {
    const m = new MaestrosExcel(excelFalso() as never, clasificaciones);
    const [e] = await m.listarEmpresas();
    expect(e).toMatchObject({ empresa_id: 'E1', rut_emisor: '12345678-5', tipo_venta: 'Del Giro', tipo_compra: 'Del Giro', ciudad_emisor: 'Santiago', activo: true });
    expect(m.origen).toBe('excel');
    expect(m.tieneEspejo).toBe(true);
  });

  it('lanza si una empresa ACTIVA del libro no tiene clasificación; una inactiva sin clasificación no bloquea', async () => {
    const m = new MaestrosExcel(excelFalso() as never, {});
    await expect(m.listarEmpresas()).rejects.toThrow(/clasificación SII para E1/);
    const excel = excelFalso();
    excel.leerTabla.mockImplementation(async (nombre: string) =>
      nombre === 'tblEmpresas' ? [filaEmpresa, { ...filaEmpresa, empresa_id: 'E9', rut_emisor: '76.543.210-3', activo: 'FALSE' }] : []);
    const empresas = await new MaestrosExcel(excel as never, clasificaciones).listarEmpresas();
    expect(empresas.map((e) => [e.empresa_id, e.activo])).toEqual([['E1', true], ['E9', false]]);
  });

  it('el libro no distingue empresa: listarClientes devuelve todos y agregarCliente escribe TRUE', async () => {
    const excel = excelFalso();
    const m = new MaestrosExcel(excel as never, clasificaciones);
    expect((await m.listarClientes('CUALQUIERA')).map((c) => c.cliente_id)).toEqual(['CLI-001']);
    const nuevo: Cliente = { ...(await m.listarClientes('E1'))[0]!, cliente_id: 'CLI-002', rut_cliente: '78123456-7' };
    await m.agregarCliente('E1', nuevo);
    expect(excel.agregarFilaClientes).toHaveBeenCalledWith(expect.objectContaining({ cliente_id: 'CLI-002', activo: 'TRUE' }));
  });

  it('el espejo es tblFacturas', async () => {
    const excel = excelFalso();
    const m = new MaestrosExcel(excel as never, clasificaciones);
    expect(await m.listarEspejo()).toEqual([{ factura_id: 'X', folio_sii: '' }]);
    await m.actualizarFactura('X', { estado: 'ENVIADA' });
    expect(excel.actualizarFilaFacturas).toHaveBeenCalledWith('X', { estado: 'ENVIADA' });
    expect((await m.listarCobros())[0]).toMatchObject({ cobro_id: 'C1', monto_neto: 33.5, fecha_fin: null });
  });
});

const empresa: Empresa = {
  empresa_id: 'EMP-001', rut_emisor: '12345678-5', razon_social: 'Emisora SpA', email_remitente: 'f@e.cl', email_copia: 'c@e.cl',
  tipo_venta: 'Del Giro', tipo_compra: 'Del Giro', ciudad_emisor: 'Santiago', activo: true,
};
const otra: Empresa = { ...empresa, empresa_id: 'EMP-002', rut_emisor: '76543210-3', razon_social: 'Segunda SpA', ciudad_emisor: null };
const cliente: Cliente = {
  cliente_id: 'CLI-001', razon_social: 'Cliente Ltda', nombre_carpeta: 'NCA', rut_cliente: '11111111-1',
  email_facturacion: 'pagos@cliente.cl', giro: '', direccion: '', comuna: '', ciudad: '', activo: true,
};
const cobro: CobroRecurrente = {
  cobro_id: 'C1', empresa_id: 'EMP-001', cliente_id: 'CLI-001', descripcion_servicio: 'Asesoría', moneda: 'UF', monto_neto: 33.5,
  cantidad: 1, frecuencia: 'MENSUAL', dia_emision: 5, forma_pago: 'CONTADO', dias_vencimiento: 0, fecha_inicio: '2026-01-01', fecha_fin: null, activo: true,
};

describe('MaestrosD1', () => {
  it('guardarEmpresa es un upsert idempotente y activo vuelve como booleano', async () => {
    const m = new MaestrosD1(crearCloudflareFalso().api);
    await m.guardarEmpresa(empresa);
    await m.guardarEmpresa({ ...empresa, razon_social: 'Emisora Renombrada SpA', activo: false });
    const empresas = await m.listarEmpresas();
    expect(empresas).toHaveLength(1);
    expect(empresas[0]).toMatchObject({ empresa_id: 'EMP-001', razon_social: 'Emisora Renombrada SpA', activo: false, ciudad_emisor: 'Santiago' });
    expect(m.origen).toBe('d1');
    expect(m.tieneEspejo).toBe(false);
  });

  it('los clientes son por empresa: el mismo cliente_id y el mismo RUT pueden existir en dos emisores', async () => {
    const m = new MaestrosD1(crearCloudflareFalso().api);
    await m.guardarEmpresa(empresa);
    await m.guardarEmpresa(otra);
    await m.agregarCliente('EMP-001', cliente);
    await m.agregarCliente('EMP-002', { ...cliente, razon_social: 'El mismo, visto desde otra empresa' });
    expect((await m.listarClientes('EMP-001'))[0]).toMatchObject({ cliente_id: 'CLI-001', rut_cliente: '11111111-1', razon_social: 'Cliente Ltda' });
    expect((await m.listarClientes('EMP-002'))[0]).toMatchObject({ razon_social: 'El mismo, visto desde otra empresa' });
    expect(await m.listarClientes('EMP-009')).toEqual([]);
  });

  it('en la misma empresa, un cliente_id o un RUT repetido falla en vez de duplicarse', async () => {
    const m = new MaestrosD1(crearCloudflareFalso().api);
    await m.guardarEmpresa(empresa);
    await m.agregarCliente('EMP-001', cliente);
    await expect(m.agregarCliente('EMP-001', { ...cliente, rut_cliente: '22222222-2' })).rejects.toThrow();
    await expect(m.agregarCliente('EMP-001', { ...cliente, cliente_id: 'CLI-002' })).rejects.toThrow();
    expect(await m.listarClientes('EMP-001')).toHaveLength(1);
  });

  it('guardarCobro/listarCobros devuelven cobros tipados (números, fecha_fin null, moneda)', async () => {
    const m = new MaestrosD1(crearCloudflareFalso().api);
    await m.guardarEmpresa(empresa);
    await m.guardarCliente('EMP-001', cliente);
    await m.guardarCobro(cobro);
    await m.guardarCobro({ ...cobro, monto_neto: 40 });
    const cobros = await m.listarCobros();
    expect(cobros).toHaveLength(1);
    expect(cobros[0]).toEqual({ ...cobro, monto_neto: 40 });
  });

  // D1 valida con los mismos esquemas del dominio que el libro: un cobro con
  // dias_vencimiento negativo o una fecha inválida no llega a prepare.
  it('las filas de D1 pasan por los esquemas del dominio', async () => {
    const cf = crearCloudflareFalso();
    const m = new MaestrosD1(cf.api);
    await m.guardarEmpresa(empresa);
    await m.guardarCliente('EMP-001', cliente);
    cf.db.prepare(`INSERT INTO cobros_recurrentes (cobro_id, empresa_id, cliente_id, descripcion_servicio, moneda, monto_neto, cantidad, frecuencia, dia_emision, forma_pago, dias_vencimiento, fecha_inicio, fecha_fin, activo)
      VALUES ('C9', 'EMP-001', 'CLI-001', 'x', 'CLP', 1000, 1, 'MENSUAL', 5, 'CREDITO', -10, '', NULL, 1)`).run();
    await expect(m.listarCobros()).rejects.toThrow();
  });

  it('normaliza el RUT al escribir, así el índice único por empresa no se engaña con puntos', async () => {
    const m = new MaestrosD1(crearCloudflareFalso().api);
    await m.guardarEmpresa({ ...empresa, rut_emisor: '12.345.678-5' });
    expect((await m.listarEmpresas())[0]?.rut_emisor).toBe('12345678-5');
    await m.agregarCliente('EMP-001', cliente);
    await expect(m.agregarCliente('EMP-001', { ...cliente, cliente_id: 'CLI-002', rut_cliente: '11.111.111-1' })).rejects.toThrow();
  });

  it('sin espejo: reflejar y actualizar no hacen nada y listarEspejo es vacío', async () => {
    const m = new MaestrosD1(crearCloudflareFalso().api);
    await m.reflejarFactura({} as never);
    await m.actualizarFactura('X', { estado: 'ENVIADA' });
    expect(await m.listarEspejo()).toEqual([]);
  });
});
