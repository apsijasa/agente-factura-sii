// tests/cli/comandos-maestros.test.ts
// Carga del libro a D1 y alta de empresas. El libro es de un solo emisor con
// clientes globales; D1 tiene clientes por empresa. La carga tiene que
// respetar lo que ya hay en D1: nunca pisar el receptor de otra empresa.
import { describe, expect, it, vi } from 'vitest';
import { ejecutarEmpresaNueva, ejecutarSyncMaestros } from '../../src/cli/comandos-maestros.js';
import { MaestrosD1 } from '../../src/store/maestros-d1.js';
import { crearCloudflareFalso } from '../store/cloudflare-falso.js';

const E1 = { empresa_id: 'E1', rut_emisor: '12.345.678-5', razon_social: 'Emisora SpA', email_remitente: 'f@e.cl', email_copia: 'c@e.cl', activo: 'TRUE' };
const E2 = { empresa_id: 'E2', rut_emisor: '76.543.210-3', razon_social: 'Segunda SpA', email_remitente: 'f@e2.cl', email_copia: 'c@e2.cl', activo: 'TRUE' };
const CLI1 = { cliente_id: 'CLI-001', razon_social: 'Cliente Ltda', nombre_carpeta: 'NCA', rut_cliente: '11.111.111-1', email_facturacion: 'pagos@cliente.cl', giro: '', direccion: '', comuna: '', ciudad: '', activo: 'TRUE' };
const CLI2 = { ...CLI1, cliente_id: 'CLI-002', rut_cliente: '22.222.222-2', razon_social: 'Otro Ltda' };
const cobro = (empresa: string, cliente: string, id = `C-${empresa}-${cliente}`) => ({
  cobro_id: id, empresa_id: empresa, cliente_id: cliente, descripcion_servicio: 'Asesoría', moneda: 'CLP', monto_neto: '1000', cantidad: '1',
  frecuencia: 'MENSUAL', dia_emision: '5', forma_pago: 'CONTADO', dias_vencimiento: '0', fecha_inicio: '2026-01-01', fecha_fin: '', activo: 'TRUE',
});
const clasif = { E1: { tipoVenta: 'Del Giro', tipoCompra: 'Del Giro' }, E2: { tipoVenta: 'Del Giro', tipoCompra: 'Del Giro' } };

function excelFalso(tablas: Record<string, Record<string, string>[]>) {
  return { leerTabla: vi.fn(async (n: string) => tablas[n] ?? []) } as never;
}

describe('ejecutarSyncMaestros', () => {
  it('carga cada cliente bajo las empresas que le cobran y, si hay una sola activa, también bajo ella', async () => {
    const cf = crearCloudflareFalso();
    const d1 = new MaestrosD1(cf.api);
    const excel = excelFalso({ tblEmpresas: [E1], tblClientes: [CLI1, CLI2], tblCobrosRecurrentes: [cobro('E1', 'CLI-001')] });
    const r = await ejecutarSyncMaestros(excel, clasif, d1);
    expect(r).toMatchObject({ empresas: 1, clientes: 2, cobros: 1, omitidos: [] });
    expect((await d1.listarClientes('E1')).map((c) => c.cliente_id)).toEqual(['CLI-001', 'CLI-002']);
    // Repetir no duplica ni cambia nada.
    expect(await ejecutarSyncMaestros(excel, clasif, d1)).toMatchObject({ clientes: 2, omitidos: [] });
  });

  it('con dos empresas activas, un cliente sin cobros no se asigna a ninguna y se informa', async () => {
    const d1 = new MaestrosD1(crearCloudflareFalso().api);
    const excel = excelFalso({ tblEmpresas: [E1, E2], tblClientes: [CLI1, CLI2], tblCobrosRecurrentes: [cobro('E2', 'CLI-001')] });
    const r = await ejecutarSyncMaestros(excel, clasif, d1);
    expect((await d1.listarClientes('E2')).map((c) => c.cliente_id)).toEqual(['CLI-001']);
    expect(await d1.listarClientes('E1')).toEqual([]);
    expect(r.omitidos.join(' ')).toMatch(/CLI-002/);
  });

  // Hallazgo de Codex (30-11-2026): el upsert ciego pisaba RUT, razón social y
  // correo de un receptor que otra empresa ya tenía con ese cliente_id.
  it('nunca sobrescribe un cliente que en D1 tiene otro RUT: lo omite y lo informa', async () => {
    const d1 = new MaestrosD1(crearCloudflareFalso().api);
    const excel = excelFalso({ tblEmpresas: [E1], tblClientes: [CLI1], tblCobrosRecurrentes: [cobro('E1', 'CLI-001')] });
    await d1.guardarEmpresa({ ...E1, rut_emisor: '12345678-5', activo: true, tipo_venta: 'Del Giro', tipo_compra: 'Del Giro', ciudad_emisor: null });
    await d1.guardarCliente('E1', { ...CLI1, rut_cliente: '33333333-3', razon_social: 'Dueño Original', activo: true });
    const r = await ejecutarSyncMaestros(excel, clasif, d1);
    expect(r.omitidos.join(' ')).toMatch(/CLI-001/);
    expect((await d1.listarClientes('E1'))[0]).toMatchObject({ rut_cliente: '33333333-3', razon_social: 'Dueño Original' });
  });

  it('valida las relaciones del libro antes de escribir: un cobro huérfano no deja cambios parciales', async () => {
    const d1 = new MaestrosD1(crearCloudflareFalso().api);
    const excel = excelFalso({ tblEmpresas: [E1], tblClientes: [CLI1], tblCobrosRecurrentes: [cobro('E1', 'CLI-404')] });
    await expect(ejecutarSyncMaestros(excel, clasif, d1)).rejects.toThrow(/CLI-404/);
    expect(await d1.listarEmpresas()).toEqual([]);
  });

  it('una empresa inactiva con cobros se carga igual (con sus clientes), para no romper la FK', async () => {
    const d1 = new MaestrosD1(crearCloudflareFalso().api);
    const excel = excelFalso({ tblEmpresas: [{ ...E1, activo: 'FALSE' }], tblClientes: [CLI1], tblCobrosRecurrentes: [cobro('E1', 'CLI-001')] });
    const r = await ejecutarSyncMaestros(excel, clasif, d1);
    expect(r).toMatchObject({ empresas: 1, cobros: 1 });
    expect((await d1.listarEmpresas())[0]?.activo).toBe(false);
  });
});

describe('ejecutarEmpresaNueva', () => {
  const datos = { empresa_id: 'EMP-002', rut: '76.543.210-3', razon_social: 'Segunda SpA', email_remitente: 'f@e2.cl', email_copia: 'c@e2.cl', tipo_venta: 'Del Giro', tipo_compra: 'Del Giro', ciudad_emisor: null };

  it('da de alta con el RUT normalizado y rechaza duplicados por id o por RUT', async () => {
    const d1 = new MaestrosD1(crearCloudflareFalso().api);
    const e = await ejecutarEmpresaNueva(d1, datos);
    expect(e.rut_emisor).toBe('76543210-3');
    await expect(ejecutarEmpresaNueva(d1, { ...datos, empresa_id: 'EMP-003' })).rejects.toThrow(/Ya existe/);
  });

  it('rechaza correos inválidos antes de escribir', async () => {
    const d1 = new MaestrosD1(crearCloudflareFalso().api);
    await expect(ejecutarEmpresaNueva(d1, { ...datos, email_remitente: 'no-es-correo' })).rejects.toThrow(/correo/i);
    await expect(ejecutarEmpresaNueva(d1, { ...datos, email_copia: 'x@' })).rejects.toThrow(/correo/i);
    expect(await d1.listarEmpresas()).toEqual([]);
  });
});
