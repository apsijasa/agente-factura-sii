// tests/cli/procesar-solicitudes.test.ts
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ejecutarProcesarSolicitudes } from '../../src/cli/comandos.js';
import { AuditStore } from '../../src/store/audit-store.js';
import { AlmacenPdfLocal } from '../../src/services/almacen-pdf.js';
import { AprobacionRemota } from '../../src/services/aprobacion.js';
import type { Dependencias } from '../../src/cli/comandos.js';
import { MaestrosExcel } from '../../src/store/maestros-excel.js';

type DepsPrueba = Dependencias & { excel: Record<'leerTabla' | 'agregarFilaFacturas' | 'agregarFilaClientes' | 'actualizarFilaFacturas', ReturnType<typeof vi.fn>> };
import type { RepoSolicitudes, SolicitudFactura } from '../../src/store/solicitudes-supabase.js';
import type { CanalNotificacion } from '../../src/services/notificador.js';

const filasEmpresas = [
  { empresa_id: 'E1', rut_emisor: '12.345.678-5', razon_social: 'Emisora SpA', email_remitente: 'f@e.cl', email_copia: 'c@e.cl', activo: 'TRUE' },
];
const filasClientes = [
  { cliente_id: 'CLI-022', razon_social: 'SOCIEDAD PM SPA', nombre_carpeta: 'SOCIEDAD PM', rut_cliente: '78.264.318-5', email_facturacion: 'pm@cliente.cl', giro: 'Servicios', direccion: 'Calle 1', comuna: 'Las Condes', ciudad: 'Santiago', activo: 'TRUE' },
];

type SolicitudPrueba = Omit<SolicitudFactura, 'empresa_id' | 'canal'> & { empresa_id?: string | null; canal?: string };

function repoFalso(solicitudes: SolicitudPrueba[]) {
  const procesadas: { id: number; facturaId: string }[] = [];
  const rechazadas: { id: number; error: string }[] = [];
  const repo: RepoSolicitudes = {
    pendientes: async () => solicitudes.map((s) => ({ empresa_id: null, canal: 'telegram', ...s })),
    marcarProcesada: async (id, facturaId) => void procesadas.push({ id, facturaId }),
    marcarRechazada: async (id, error) => void rechazadas.push({ id, error }),
  };
  return { repo, procesadas, rechazadas };
}

function depsSolicitudes(empresas = filasEmpresas): DepsPrueba {
  const store = new AuditStore(':memory:');
  const excel = {
    leerTabla: vi.fn(async (nombre: string) =>
      nombre === 'tblEmpresas' ? empresas : nombre === 'tblClientes' ? filasClientes : []),
    agregarFilaFacturas: vi.fn(async () => undefined),
    agregarFilaClientes: vi.fn(async () => undefined),
    actualizarFilaFacturas: vi.fn(async () => undefined),
  };
  return {
    store,
    excel,
    maestros: new MaestrosExcel(excel as never, {
      E1: { tipoVenta: 'Del Giro', tipoCompra: 'Del Giro' },
      E2: { tipoVenta: 'Del Giro', tipoCompra: 'Del Giro', ciudadEmisor: 'Valparaíso' },
    }),
    uf: {
      obtenerValorUf: vi.fn(async () => ({
        valor: 39500, fecha: '2026-07-26', url: 'https://www.sii.cl/uf', consultadoEn: '2026-07-26T10:00:00Z',
      })),
    } as never,
    sii: { abrirYPreparar: vi.fn(), extraerPreview: vi.fn(), emitirUnaVez: vi.fn(), consultarDocumentosEmitidos: vi.fn(), cerrar: vi.fn() } as never,
    correo: { enviarFactura: vi.fn(async () => undefined) } as never,
    aprobacion: new AprobacionRemota(store),
    pdfs: new AlmacenPdfLocal(mkdtempSync(join(tmpdir(), 'clientes-'))),
    hoy: () => '2026-07-26',
    extractor: null,
  };
}

function canalColector() {
  const mensajes: string[] = [];
  const canal: CanalNotificacion = { enviar: async (m) => void mensajes.push(m) };
  return { canal, mensajes };
}

describe('ejecutarProcesarSolicitudes', () => {
  it('procesa una solicitud CLP: factura PUNTUAL en PENDIENTE_APROBACION con IVA correcto', async () => {
    const deps = depsSolicitudes();
    const { repo, procesadas } = repoFalso([
      { id: 7, chat_id: '1', texto: '/factura CLI-022 250000 Asesoría contable julio' },
    ]);
    const { canal, mensajes } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    const clave = 'PUNTUAL:E1:CLI-022:2026-07-26:7';
    expect(r.procesadas).toEqual([clave]);
    expect(procesadas).toEqual([{ id: 7, facturaId: clave }]);
    const f = await deps.store.obtenerFactura(clave);
    expect(f?.estado).toBe('PENDIENTE_APROBACION');
    const payload = JSON.parse(f!.payload_json) as { neto_clp: number; iva_clp: number; total_clp: number; rut_cliente: string; fecha_emision: string };
    expect(payload.neto_clp).toBe(250000);
    expect(payload.iva_clp).toBe(47500);
    expect(payload.total_clp).toBe(297500);
    expect(payload.rut_cliente).toBe('78264318-5');
    expect(payload.fecha_emision).toBe('2026-07-26');
    expect((deps.excel.agregarFilaFacturas as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect(mensajes).toEqual([]);
  });

  it('una solicitud inválida se rechaza con aviso y NO detiene a las demás', async () => {
    const deps = depsSolicitudes();
    const { repo, procesadas, rechazadas } = repoFalso([
      { id: 1, chat_id: '1', texto: '/factura CLI-777 100000 Cliente fantasma' },
      { id: 2, chat_id: '1', texto: '/factura CLI-022 100000 Servicio real' },
    ]);
    const { canal, mensajes } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(r.rechazadas).toEqual([1]);
    expect(r.procesadas).toEqual(['PUNTUAL:E1:CLI-022:2026-07-26:2']);
    expect(rechazadas[0]?.error).toMatch(/no encontrado/i);
    expect(mensajes).toHaveLength(1);
    expect(mensajes[0]).toMatch(/rechazada/i);
    expect(procesadas).toHaveLength(1);
  });

  it('una solicitud UF usa el valor UF del día y lo registra en el payload', async () => {
    const deps = depsSolicitudes();
    const { repo } = repoFalso([
      { id: 3, chat_id: '1', texto: '/factura CLI-022 10UF Consultoría especial' },
    ]);
    const { canal } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(r.procesadas).toHaveLength(1);
    const f = await deps.store.obtenerFactura(r.procesadas[0] as string);
    const payload = JSON.parse(f!.payload_json) as { valor_uf: number | null; neto_clp: number };
    expect(payload.valor_uf).toBe(39500);
    expect(payload.neto_clp).toBe(395000);
    expect((deps.uf.obtenerValorUf as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('2026-07-26');
  });

  it('sin solicitudes pendientes no toca el Excel ni el store', async () => {
    const deps = depsSolicitudes();
    const { repo } = repoFalso([]);
    const { canal } = canalColector();
    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);
    expect(r).toEqual({ procesadas: [], rechazadas: [], clientesCreados: [] });
    expect((deps.excel.leerTabla as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });
});

// Alta de clientes puntuales por Telegram. El alta va separada de la factura a
// propósito: así el operador ve la razón social antes de que exista documento.
describe('ejecutarProcesarSolicitudes y /cliente-nuevo', () => {
  it('da de alta el cliente con el correlativo siguiente y NO crea factura', async () => {
    const deps = depsSolicitudes();
    const { repo, procesadas } = repoFalso([
      { id: 11, chat_id: '1', texto: '/cliente-nuevo 78.123.456-7 pagos@fulano.cl Constructora Fulano SpA' },
    ]);
    const { canal, mensajes } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(r.clientesCreados).toEqual(['CLI-023']);
    expect(r.procesadas).toEqual([]);
    expect(await deps.store.listarFacturaIds()).toEqual([]);
    expect(procesadas).toEqual([{ id: 11, facturaId: 'CLIENTE:CLI-023' }]);

    const fila = (deps.excel.agregarFilaClientes as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(fila).toMatchObject({
      cliente_id: 'CLI-023',
      razon_social: 'Constructora Fulano SpA',
      nombre_carpeta: 'Constructora Fulano SpA',
      rut_cliente: '78123456-7',
      email_facturacion: 'pagos@fulano.cl',
      activo: 'TRUE',
    });
    // El padrón del SII los completa al emitir; el libro es solo respaldo.
    expect(fila).toMatchObject({ giro: '', direccion: '', comuna: '', ciudad: '' });
    expect(mensajes[0]).toContain('Constructora Fulano SpA');
    expect(mensajes[0]).toContain('/factura CLI-023');
  });

  // Un RUT duplicado rompería resolverCliente por ambigüedad y dejaría al
  // operador sin poder facturarle a ninguno de los dos.
  it('rechaza un RUT que ya está en el libro y dice con qué cliente facturar', async () => {
    const deps = depsSolicitudes();
    const { repo, rechazadas } = repoFalso([
      { id: 12, chat_id: '1', texto: '/cliente-nuevo 78.264.318-5 otro@correo.cl Otra Razon SpA' },
    ]);
    const { canal, mensajes } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(r.clientesCreados).toEqual([]);
    expect(rechazadas[0]?.error).toContain('CLI-022');
    expect(mensajes[0]).toContain('/factura CLI-022');
    expect(deps.excel.agregarFilaClientes as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  it('un RUT con dígito verificador equivocado no llega al libro', async () => {
    const deps = depsSolicitudes();
    const { repo } = repoFalso([
      { id: 13, chat_id: '1', texto: '/cliente-nuevo 78123456-9 x@y.cl Empresa Equivocada' },
    ]);
    const { canal, mensajes } = canalColector();

    await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(deps.excel.agregarFilaClientes as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
    expect(mensajes[0]).toMatch(/RUT inv[áa]lido/i);
  });

  // Las dos pueden llegar seguidas y el libro se lee una sola vez por lote.
  it('una /factura del mismo lote ya ve al cliente recién dado de alta', async () => {
    const deps = depsSolicitudes();
    const { repo } = repoFalso([
      { id: 14, chat_id: '1', texto: '/cliente-nuevo 78.123.456-7 pagos@fulano.cl Constructora Fulano SpA' },
      { id: 15, chat_id: '1', texto: '/factura CLI-023 450000 Asesoría puntual' },
    ]);
    const { canal } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(r.clientesCreados).toEqual(['CLI-023']);
    expect(r.procesadas).toEqual(['PUNTUAL:E1:CLI-023:2026-07-26:15']);
    expect(r.rechazadas).toEqual([]);
  });
});

// Factura puntual con RUT suelto: alta y factura en el mismo mensaje. Se
// conserva el invariante de /cliente-nuevo —se aprueba contra una razón
// social, nunca contra un RUT a secas— exigiéndola en el mensaje cuando el
// RUT no está en el libro.
describe('ejecutarProcesarSolicitudes con RUT suelto', () => {
  const lectorPayload = async (deps: Dependencias, clave: string) =>
    JSON.parse((await deps.store.obtenerFactura(clave))!.payload_json) as {
      cliente_id: string; razon_social_cliente: string; destinatarios: string[]; neto_clp: number;
    };

  it('da de alta el RUT nuevo con su razón social y crea la factura en el mismo lote', async () => {
    const deps = depsSolicitudes();
    const { repo, procesadas } = repoFalso([
      { id: 21, chat_id: '1', texto: '/factura 78.123.456-7 pagos@fulano.cl "Constructora Fulano SpA" 250000 Asesoría puntual' },
    ]);
    const { canal, mensajes } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    const clave = 'PUNTUAL:E1:CLI-023:2026-07-26:21';
    expect(r.clientesCreados).toEqual(['CLI-023']);
    expect(r.procesadas).toEqual([clave]);
    expect(procesadas).toEqual([{ id: 21, facturaId: clave }]);
    const fila = (deps.excel.agregarFilaClientes as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(fila).toMatchObject({
      cliente_id: 'CLI-023', razon_social: 'Constructora Fulano SpA', rut_cliente: '78123456-7',
      email_facturacion: 'pagos@fulano.cl', giro: '', comuna: '', activo: 'TRUE',
    });
    const payload = await lectorPayload(deps, clave);
    expect(payload.cliente_id).toBe('CLI-023');
    // La razón social del payload es la tipeada: es lo que verá el aprobador.
    expect(payload.razon_social_cliente).toBe('Constructora Fulano SpA');
    expect(payload.destinatarios).toEqual(['pagos@fulano.cl']);
    expect(payload.neto_clp).toBe(250000);
    expect(mensajes).toEqual([]);
  });

  it('un RUT nuevo sin razón social se rechaza explicando cómo mandarla, sin tocar el libro', async () => {
    const deps = depsSolicitudes();
    const { repo, rechazadas } = repoFalso([
      { id: 22, chat_id: '1', texto: '/factura 78123456-7 pagos@fulano.cl 250000 Asesoría' },
    ]);
    const { canal, mensajes } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(r.rechazadas).toEqual([22]);
    expect(r.clientesCreados).toEqual([]);
    expect(rechazadas[0]?.error).toMatch(/raz[óo]n social/i);
    expect(mensajes[0]).toContain('"');
    expect(deps.excel.agregarFilaClientes as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
    expect(await deps.store.listarFacturaIds()).toEqual([]);
  });

  it('un RUT nuevo sin correo se rechaza: sin correo no hay a quién mandar el PDF', async () => {
    const deps = depsSolicitudes();
    const { repo, rechazadas } = repoFalso([
      { id: 23, chat_id: '1', texto: '/factura 78123456-7 "Fulano SpA" 250000 Asesoría' },
    ]);
    const { canal } = canalColector();

    await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(rechazadas[0]?.error).toMatch(/correo/i);
    expect(deps.excel.agregarFilaClientes as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  // El correo del mensaje manda solo para ESA factura; el maestro no se toca y
  // la razón social sigue siendo la del libro (es la que el SII conoce).
  it('un RUT ya registrado usa su cliente y el correo del mensaje solo como destinatario', async () => {
    const deps = depsSolicitudes();
    const { repo } = repoFalso([
      { id: 24, chat_id: '1', texto: '/factura 78.264.318-5 otro@correo.cl "Nombre Distinto" 100000 Servicio' },
    ]);
    const { canal } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    const clave = 'PUNTUAL:E1:CLI-022:2026-07-26:24';
    expect(r.procesadas).toEqual([clave]);
    expect(r.clientesCreados).toEqual([]);
    expect(deps.excel.agregarFilaClientes as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
    const payload = await lectorPayload(deps, clave);
    expect(payload.cliente_id).toBe('CLI-022');
    expect(payload.razon_social_cliente).toBe('SOCIEDAD PM SPA');
    expect(payload.destinatarios).toEqual(['otro@correo.cl']);
  });

  it('un RUT ya registrado sin correo usa el correo del libro', async () => {
    const deps = depsSolicitudes();
    const { repo } = repoFalso([{ id: 25, chat_id: '1', texto: '/factura 78264318-5 100000 Servicio' }]);
    const { canal } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    const payload = await lectorPayload(deps, r.procesadas[0] as string);
    expect(payload.destinatarios).toEqual(['pm@cliente.cl']);
  });

  it('el mismo RUT nuevo dos veces en un lote: una sola alta y dos facturas', async () => {
    const deps = depsSolicitudes();
    const { repo } = repoFalso([
      { id: 26, chat_id: '1', texto: '/factura 78123456-7 pagos@fulano.cl "Fulano SpA" 1000 Primera' },
      { id: 27, chat_id: '1', texto: '/factura 78123456-7 2000 Segunda' },
    ]);
    const { canal } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(r.clientesCreados).toEqual(['CLI-023']);
    expect(r.procesadas).toEqual(['PUNTUAL:E1:CLI-023:2026-07-26:26', 'PUNTUAL:E1:CLI-023:2026-07-26:27']);
    expect(deps.excel.agregarFilaClientes as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);
    const segunda = await lectorPayload(deps, 'PUNTUAL:E1:CLI-023:2026-07-26:27');
    expect(segunda.destinatarios).toEqual(['pagos@fulano.cl']);
  });
});

// Los clientes escriben una frase, no un comando: el ciclo acepta texto libre.
describe('ejecutarProcesarSolicitudes con lenguaje natural', () => {
  it('convierte una frase en factura igual que /factura', async () => {
    const deps = depsSolicitudes();
    const { repo } = repoFalso([
      { id: 31, chat_id: '1', texto: 'factura al rut 78.264.318-5 por el servicio de reconstrucción año 2024 por un monto de 300000 y envíalo al correo otro@correo.cl' },
    ]);
    const { canal } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    const clave = 'PUNTUAL:E1:CLI-022:2026-07-26:31';
    expect(r.procesadas).toEqual([clave]);
    const payload = JSON.parse((await deps.store.obtenerFactura(clave))!.payload_json) as {
      destinatarios: string[]; neto_clp: number; lineas: { descripcion: string }[];
    };
    expect(payload.destinatarios).toEqual(['otro@correo.cl']);
    expect(payload.neto_clp).toBe(300000);
    expect(payload.lineas[0]?.descripcion).toBe('reconstrucción año 2024');
  });

  it('"cliente CLI-022 … al correo X" usa ese correo solo para esa factura', async () => {
    const deps = depsSolicitudes();
    const { repo } = repoFalso([
      { id: 33, chat_id: '1', texto: 'factura al cliente CLI-022 por el servicio de asesoría por un monto de 100000 al correo nuevo@ejemplo.cl' },
    ]);
    const { canal } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    const payload = JSON.parse((await deps.store.obtenerFactura(r.procesadas[0] as string))!.payload_json) as { destinatarios: string[] };
    expect(payload.destinatarios).toEqual(['nuevo@ejemplo.cl']);
    expect(deps.excel.agregarFilaClientes as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  it('una frase incompleta se rechaza diciendo qué falta', async () => {
    const deps = depsSolicitudes();
    const { repo, rechazadas } = repoFalso([{ id: 32, chat_id: '1', texto: 'necesito una factura por un monto de 100000' }]);
    const { canal, mensajes } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(r.rechazadas).toEqual([32]);
    expect(rechazadas[0]?.error).toMatch(/me falta/i);
    expect(mensajes[0]).toMatch(/rut/i);
  });
});

// Multi-emisor: con una sola empresa activa la solicitud es de esa; con
// varias, tiene que venir con empresa_id (lo pone el canal según el usuario).
describe('ejecutarProcesarSolicitudes con varias empresas', () => {
  const dosEmpresas = [
    ...filasEmpresas,
    { empresa_id: 'E2', rut_emisor: '76.543.210-3', razon_social: 'Segunda SpA', email_remitente: 'f@e2.cl', email_copia: 'c@e2.cl', activo: 'TRUE' },
  ];

  it('sin empresa_id y con dos empresas activas, rechaza pidiendo la empresa', async () => {
    const deps = depsSolicitudes(dosEmpresas);
    const { repo, rechazadas } = repoFalso([{ id: 41, chat_id: '1', texto: '/factura CLI-022 100000 Servicio' }]);
    const { canal } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(r.rechazadas).toEqual([41]);
    expect(rechazadas[0]?.error).toMatch(/empresa/i);
    expect(await deps.store.listarFacturaIds()).toEqual([]);
  });

  it('con empresa_id usa esa empresa: su RUT, su clasificación y su ciudad en el payload', async () => {
    const deps = depsSolicitudes(dosEmpresas);
    const { repo } = repoFalso([{ id: 42, chat_id: '1', texto: '/factura CLI-022 100000 Servicio', empresa_id: 'E2' }]);
    const { canal } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    const clave = 'PUNTUAL:E2:CLI-022:2026-07-26:42';
    expect(r.procesadas).toEqual([clave]);
    const payload = JSON.parse((await deps.store.obtenerFactura(clave))!.payload_json) as {
      empresa_id: string; rut_emisor: string; ciudad_emisor: string | null; remitente: string;
    };
    expect(payload).toMatchObject({ empresa_id: 'E2', rut_emisor: '76543210-3', ciudad_emisor: 'Valparaíso', remitente: 'f@e2.cl' });
  });

  it('con empresa ambigua no da de alta al cliente nuevo: la empresa se resuelve antes', async () => {
    const deps = depsSolicitudes(dosEmpresas);
    const { repo, rechazadas } = repoFalso([
      { id: 44, chat_id: '1', texto: '/factura 78123456-7 pagos@fulano.cl "Fulano SpA" 1000 Servicio' },
    ]);
    const { canal } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(r.rechazadas).toEqual([44]);
    expect(rechazadas[0]?.error).toMatch(/empresa/i);
    expect(deps.excel.agregarFilaClientes as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  // Hallazgo de Codex: con el libro (clientes globales) un cache por empresa
  // daba el mismo correlativo a dos altas del mismo lote.
  it('con el libro como maestro, dos altas para empresas distintas no repiten cliente_id', async () => {
    const deps = depsSolicitudes(dosEmpresas);
    const { repo } = repoFalso([
      { id: 45, chat_id: '1', texto: '/cliente-nuevo 78123456-7 a@a.cl Alfa SpA', empresa_id: 'E1' },
      { id: 46, chat_id: '1', texto: '/cliente-nuevo 76543210-3 b@b.cl Beta SpA', empresa_id: 'E2' },
    ]);
    const { canal } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(r.clientesCreados).toEqual(['CLI-023', 'CLI-024']);
  });

  it('una empresa_id inexistente o inactiva se rechaza', async () => {
    const deps = depsSolicitudes(dosEmpresas);
    const { repo, rechazadas } = repoFalso([{ id: 43, chat_id: '1', texto: '/factura CLI-022 100000 Servicio', empresa_id: 'E9' }]);
    const { canal } = canalColector();

    await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(rechazadas[0]?.error).toMatch(/E9/);
  });
});

// Multi-emisor: la respuesta (rechazo o confirmación de alta) vuelve al chat
// de quien escribió, no a un chat global de CTA.
describe('ejecutarProcesarSolicitudes responde a quien pidió', () => {
  it('usa enviarA con el chat del solicitante cuando el canal lo permite', async () => {
    const deps = depsSolicitudes();
    const { repo } = repoFalso([{ id: 51, chat_id: '4242', texto: 'hola, factura por 100', canal: 'telegram' }]);
    const porDestino: { destino: unknown; mensaje: string }[] = [];
    const canal: CanalNotificacion = { enviar: vi.fn(async () => undefined), enviarA: async (destino, mensaje) => void porDestino.push({ destino, mensaje }) };

    await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(canal.enviar).not.toHaveBeenCalled();
    expect(porDestino[0]?.destino).toEqual({ telegram: '4242', whatsapp: null, email: null });
    expect(porDestino[0]?.mensaje).toMatch(/rechazada/i);
  });

  it('si responder falla (bot bloqueado), el lote sigue y el estado de la solicitud no cambia', async () => {
    const deps = depsSolicitudes();
    const { repo, procesadas, rechazadas } = repoFalso([
      { id: 53, chat_id: '1', texto: 'nada que ver' },
      { id: 54, chat_id: '2', texto: '/cliente-nuevo 78123456-7 a@a.cl Alfa SpA' },
      { id: 55, chat_id: '3', texto: '/factura CLI-022 1000 Servicio' },
    ]);
    const canal: CanalNotificacion = { enviar: vi.fn(async () => undefined), enviarA: async () => { throw new Error('bot bloqueado'); } };

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(r.rechazadas).toEqual([53]);
    expect(r.clientesCreados).toEqual(['CLI-023']);
    expect(r.procesadas).toEqual(['PUNTUAL:E1:CLI-022:2026-07-26:55']);
    expect(procesadas.map((p) => p.id)).toEqual([54, 55]);
    expect(rechazadas.map((p) => p.id)).toEqual([53]);
  });

  it('con una solicitud de WhatsApp responde al teléfono', async () => {
    const deps = depsSolicitudes();
    const { repo } = repoFalso([{ id: 52, chat_id: '56911112222', texto: 'factura por 100', canal: 'whatsapp' }]);
    const porDestino: unknown[] = [];
    const canal: CanalNotificacion = { enviar: vi.fn(async () => undefined), enviarA: async (destino) => void porDestino.push(destino) };
    await ejecutarProcesarSolicitudes(deps, repo, canal);
    expect(porDestino[0]).toEqual({ telegram: null, whatsapp: '56911112222', email: null });
  });
});

// Etapa 3: respaldo con Claude. Un doble del extractor basta para probar el
// cableado: la frase que las reglas no entienden se convierte en factura y la
// auditoría dice quién la interpretó.
describe('ejecutarProcesarSolicitudes con el respaldo de Claude', () => {
  it('usa el extractor cuando las reglas fallan y lo deja registrado en la auditoría', async () => {
    const deps = depsSolicitudes();
    deps.extractor = {
      extraer: async () => ({
        es_solicitud_de_factura: true, rut: '78.264.318-5', cliente_codigo: null, razon_social: null, email: null,
        monto: 300000, moneda: 'CLP', glosa: 'reconstrucción contable',
      }),
    };
    const { repo } = repoFalso([{ id: 61, chat_id: '1', texto: 'me haces la factura de la reconstrucción contable a 78.264.318-5? son 300 lucas' }]);
    const { canal } = canalColector();

    const r = await ejecutarProcesarSolicitudes(deps, repo, canal);

    expect(r.procesadas).toEqual(['PUNTUAL:E1:CLI-022:2026-07-26:61']);
    const eventos = await deps.store.obtenerEventos('PUNTUAL:E1:CLI-022:2026-07-26:61');
    expect(eventos.some((e) => e.detalle.includes('interpretada por claude'))).toBe(true);
  });
});
