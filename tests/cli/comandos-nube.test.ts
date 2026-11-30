// tests/cli/comandos-nube.test.ts
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ejecutarEmitAprobadas, ejecutarNotify, ejecutarPrepare } from '../../src/cli/comandos.js';
import { AuditStore } from '../../src/store/audit-store.js';
import { AlmacenPdfLocal } from '../../src/services/almacen-pdf.js';
import { AprobacionRemota } from '../../src/services/aprobacion.js';
import { verificarToken } from '../../src/services/token-aprobacion.js';
import type { Dependencias } from '../../src/cli/comandos.js';
import { MaestrosExcel } from '../../src/store/maestros-excel.js';
import type { CanalNotificacion } from '../../src/services/notificador.js';

const filasEmpresas = [
  { empresa_id: 'E1', rut_emisor: '12.345.678-5', razon_social: 'Emisora SpA', email_remitente: 'f@e.cl', email_copia: 'c@e.cl', activo: 'TRUE' },
];
const filasClientes = [
  { cliente_id: 'CL1', razon_social: 'Cliente Ltda', nombre_carpeta: 'NCA', rut_cliente: '11.111.111-1', email_facturacion: 'pagos@cliente.cl', giro: 'Servicios', direccion: 'Calle 1', comuna: 'Prov', ciudad: 'Stgo', activo: 'TRUE' },
];
const filasCobros = [
  { cobro_id: 'C1', empresa_id: 'E1', cliente_id: 'CL1', descripcion_servicio: 'Asesoría', moneda: 'CLP', monto_neto: '100000', cantidad: '1', frecuencia: 'MENSUAL', dia_emision: '5', forma_pago: 'CONTADO', dias_vencimiento: '0', fecha_inicio: '2026-01-01', fecha_fin: '', activo: 'TRUE' },
];

const FACTURA = 'RECURRENT:E1:CL1:2026-07';
const SECRETO = 'secreto-de-prueba';

function depsNube(): Dependencias {
  const store = new AuditStore(':memory:');
  const tablas: Record<string, Record<string, string>[]> = {
    tblEmpresas: filasEmpresas,
    tblClientes: filasClientes,
    tblCobrosRecurrentes: filasCobros,
    tblFacturas: [],
  };
  const excel = {
    leerTabla: vi.fn(async (nombre: string) => tablas[nombre] ?? []),
    agregarFilaFacturas: vi.fn(async () => undefined),
    actualizarFilaFacturas: vi.fn(async () => undefined),
  };
  return {
    store,
    maestros: new MaestrosExcel(excel as never, { E1: { tipoVenta: 'Del Giro', tipoCompra: 'Del Giro' } }),
    uf: { obtenerValorUf: vi.fn() } as never,
    sii: {
      abrirYPreparar: vi.fn(),
      extraerPreview: vi.fn(async () => ({ totales: { netoClp: 100000, ivaClp: 19000, totalClp: 119000 }, coinciden: true, diferencias: [] })),
      emitirUnaVez: vi.fn(async () => ({ folio: '77', pdf: Buffer.from('%PDF-1.4\n%%EOF\n') })),
      consultarDocumentosEmitidos: vi.fn(async () => null),
      cerrar: vi.fn(async () => undefined),
    } as never,
    correo: { enviarFactura: vi.fn(async () => undefined) } as never,
    aprobacion: new AprobacionRemota(store),
    pdfs: new AlmacenPdfLocal(mkdtempSync(join(tmpdir(), 'clientes-'))),
    hoy: () => '2026-07-05',
    extractor: null,
  };
}

const opcionesNotify = {
  urlAprobacion: 'https://x.supabase.co/functions/v1/aprobar',
  secreto: SECRETO,
  vigenciaHoras: 48,
  ahora: () => new Date('2026-07-05T12:00:00Z'),
};

describe('ejecutarNotify', () => {
  it('notifica solo las PENDIENTE_APROBACION sin aprobación, con token verificable', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');
    const mensajes: string[] = [];
    const canal: CanalNotificacion = { enviar: async (m) => void mensajes.push(m) };

    const notificadas = await ejecutarNotify(deps, canal, opcionesNotify);

    expect(notificadas).toEqual([FACTURA]);
    expect(mensajes).toHaveLength(1);
    const token = /token=([^\s]+)/.exec(mensajes[0]!)?.[1];
    expect(token).toBeDefined();
    const datos = verificarToken(token!, SECRETO, new Date('2026-07-05T13:00:00Z'));
    expect(datos.facturaId).toBe(FACTURA);
    const fila = await deps.store.obtenerFactura(FACTURA);
    expect(datos.payloadHash).toBe(fila?.payload_hash);
  });

  it('no re-notifica una factura que ya tiene aprobación vigente', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');
    const fila = await deps.store.obtenerFactura(FACTURA);
    await deps.store.registrarAprobacion(FACTURA, 'aprobacion-remota', fila!.payload_hash, '2026-07-05T12:30:00Z');
    const canal: CanalNotificacion = { enviar: vi.fn(async () => undefined) };
    const notificadas = await ejecutarNotify(deps, canal, opcionesNotify);
    expect(notificadas).toEqual([]);
    expect(canal.enviar).not.toHaveBeenCalled();
  });

  it('sí re-notifica si la aprobación quedó obsoleta (hash distinto)', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');
    await deps.store.registrarAprobacion(FACTURA, 'aprobacion-remota', 'hash-viejo', '2026-07-05T12:30:00Z');
    const canal: CanalNotificacion = { enviar: vi.fn(async () => undefined) };
    const notificadas = await ejecutarNotify(deps, canal, opcionesNotify);
    expect(notificadas).toEqual([FACTURA]);
  });
});

// Multi-emisor: el enlace va a los aprobadores de la empresa de cada factura,
// cada uno con su token (que lleva su usuario); nunca a un chat global.
describe('ejecutarNotify por aprobadores de la empresa', () => {
  const ana = { id: 7, nombre: 'Ana', rut: null, email: null, telegram_chat_id: '777', whatsapp_phone: null, activo: true };
  const beto = { id: 8, nombre: 'Beto', rut: null, email: 'beto@x.cl', telegram_chat_id: null, whatsapp_phone: null, activo: true };

  function canalConDestinos() {
    const globales: string[] = [];
    const porDestino: { destino: unknown; mensaje: string }[] = [];
    const canal: CanalNotificacion = {
      enviar: async (m) => void globales.push(m),
      enviarA: async (destino, mensaje) => void porDestino.push({ destino, mensaje }),
    };
    return { canal, globales, porDestino };
  }

  it('envía un token distinto a cada aprobador, ligado a su usuario, y nada al canal global', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');
    const { canal, globales, porDestino } = canalConDestinos();

    const notificadas = await ejecutarNotify(deps, canal, { ...opcionesNotify, aprobadoresDe: async (e) => (e === 'E1' ? [ana, beto] : []) });

    expect(notificadas).toEqual([FACTURA]);
    expect(globales).toEqual([]);
    expect(porDestino.map((p) => p.destino)).toEqual([
      { telegram: '777', whatsapp: null, email: null }, { telegram: null, whatsapp: null, email: 'beto@x.cl' },
    ]);
    const tokens = porDestino.map((p) => /token=([^\s]+)/.exec(p.mensaje)?.[1] as string);
    expect(verificarToken(tokens[0]!, SECRETO, new Date('2026-07-05T13:00:00Z')).usuarioId).toBe(7);
    expect(verificarToken(tokens[1]!, SECRETO, new Date('2026-07-05T13:00:00Z')).usuarioId).toBe(8);
    expect(porDestino[0]?.mensaje).toContain('Ana');
  });

  it('una empresa cuyos aprobadores están todos inactivos no recibe enlace: avisa al canal global sin token', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');
    const { canal, globales, porDestino } = canalConDestinos();

    const notificadas = await ejecutarNotify(deps, canal, { ...opcionesNotify, aprobadoresDe: async () => [{ ...ana, activo: false }] });

    expect(notificadas).toEqual([]);
    expect(porDestino).toEqual([]);
    expect(globales).toHaveLength(1);
    expect(globales[0]).toMatch(/sin aprobadores/i);
    expect(globales[0]).not.toContain('token=');
  });

  // CTA hoy: la tabla de usuarios puede estar vacía. Una empresa sin NINGÚN
  // aprobador configurado sigue recibiendo el enlace por el canal del
  // operador, igual que antes (y /aprobar lo acepta con la misma regla).
  it('una empresa sin aprobadores configurados conserva el enlace al canal del operador', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');
    const { canal, globales, porDestino } = canalConDestinos();

    const notificadas = await ejecutarNotify(deps, canal, { ...opcionesNotify, aprobadoresDe: async () => [] });

    expect(notificadas).toEqual([FACTURA]);
    expect(porDestino).toEqual([]);
    expect(globales).toHaveLength(1);
    const datos = verificarToken(/token=([^\s]+)/.exec(globales[0]!)![1]!, SECRETO, new Date('2026-07-05T13:00:00Z'));
    expect(datos.usuarioId).toBeUndefined();
  });

  it('si falla el envío a un aprobador, sigue con los demás y lo registra', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');
    const enviados: unknown[] = [];
    const canal: CanalNotificacion = {
      enviar: async () => undefined,
      enviarA: async (destino) => {
        if ((destino as { telegram: string | null }).telegram === '777') throw new Error('chat bloqueado');
        enviados.push(destino);
      },
    };
    const notificadas = await ejecutarNotify(deps, canal, { ...opcionesNotify, aprobadoresDe: async () => [ana, beto] });
    expect(notificadas).toEqual([FACTURA]);
    expect(enviados).toEqual([{ telegram: null, whatsapp: null, email: 'beto@x.cl' }]);
  });
});

describe('ejecutarEmitAprobadas', () => {
  it('emite la factura con aprobación vigente y completa el ciclo hasta ENVIADA', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');
    const fila = await deps.store.obtenerFactura(FACTURA);
    await deps.store.registrarAprobacion(FACTURA, 'aprobacion-remota', fila!.payload_hash, '2026-07-05T12:30:00Z');

    const resultado = await ejecutarEmitAprobadas(deps);

    expect(resultado.emitidas).toEqual([FACTURA]);
    const final = await deps.store.obtenerFactura(FACTURA);
    expect(final?.estado).toBe('ENVIADA');
    expect(final?.folio_sii).toBe('77');
  });

  it('no emite sin aprobación registrada', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');
    const resultado = await ejecutarEmitAprobadas(deps);
    expect(resultado.emitidas).toEqual([]);
    expect((deps.sii.emitirUnaVez as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect((await deps.store.obtenerFactura(FACTURA))?.estado).toBe('PENDIENTE_APROBACION');
  });

  it('no emite si la aprobación quedó ligada a otro contenido (hash distinto)', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');
    await deps.store.registrarAprobacion(FACTURA, 'aprobacion-remota', 'hash-viejo', '2026-07-05T12:30:00Z');
    const resultado = await ejecutarEmitAprobadas(deps);
    expect(resultado.emitidas).toEqual([]);
    expect((deps.sii.emitirUnaVez as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  // Lote del 25-08-2026: con el navegador compartido fallaron 5 de 11 y 2 de 4,
  // alternadas. De a una, 15 de 15 salieron bien. Cerrar entre facturas replica
  // esas condiciones: `cerrar()` deja navegador y página en null, así que la
  // siguiente relanza y vuelve a autenticarse.
  it('cierra el navegador después de cada factura, para que la siguiente arranque limpia', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');
    const fila = await deps.store.obtenerFactura(FACTURA);
    await deps.store.registrarAprobacion(FACTURA, 'aprobacion-remota', fila!.payload_hash, '2026-07-05T12:30:00Z');

    await ejecutarEmitAprobadas(deps);

    expect(deps.sii.cerrar as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
  });

  it('también lo cierra cuando la factura falla', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');
    const fila = await deps.store.obtenerFactura(FACTURA);
    await deps.store.registrarAprobacion(FACTURA, 'aprobacion-remota', fila!.payload_hash, '2026-07-05T12:30:00Z');
    (deps.sii.emitirUnaVez as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('portal caído'));

    await ejecutarEmitAprobadas(deps);

    expect(deps.sii.cerrar as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
  });

  // El cierre va en un `finally`: si lanzara, su excepción reemplazaría el
  // flujo y escaparía del try/catch, abortando el lote entero. Y lanza justo
  // cuando el navegador quedó mal, que es cuando una factura falla.
  it('un fallo al cerrar el navegador no tumba el lote ni se come el resultado', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');
    const fila = await deps.store.obtenerFactura(FACTURA);
    await deps.store.registrarAprobacion(FACTURA, 'aprobacion-remota', fila!.payload_hash, '2026-07-05T12:30:00Z');
    (deps.sii.cerrar as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('navegador ya murió'));

    const resultado = await ejecutarEmitAprobadas(deps);

    expect(resultado.emitidas).toEqual([FACTURA]);
    expect((await deps.store.obtenerFactura(FACTURA))?.estado).toBe('ENVIADA');
  });

  it('no abre ni cierra nada si ninguna factura tiene aprobación vigente', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');

    await ejecutarEmitAprobadas(deps);

    expect(deps.sii.cerrar as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  it('un fallo del SII deja la factura fuera de circulación y no detiene el ciclo', async () => {
    const deps = depsNube();
    await ejecutarPrepare(deps, '2026-07-05');
    const fila = await deps.store.obtenerFactura(FACTURA);
    await deps.store.registrarAprobacion(FACTURA, 'aprobacion-remota', fila!.payload_hash, '2026-07-05T12:30:00Z');
    (deps.sii.emitirUnaVez as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('portal caído'));

    const resultado = await ejecutarEmitAprobadas(deps);

    expect(resultado.emitidas).toEqual([]);
    expect(resultado.fallidas).toEqual([FACTURA]);
    expect((await deps.store.obtenerFactura(FACTURA))?.estado).toBe('REQUIERE_REVISION');
  });
});
