// tests/cloudflare/api-v1.test.ts
// API para el panel de Control Contable (edig). Un token propio (no el del
// agente) y el RUT del usuario de edig en la cabecera X-Usuario-Rut; el Worker
// cruza ese RUT con la tabla usuarios y sus membresías. Nada sin empresa, y
// nunca SQL arbitrario: cada ruta es explícita.
import { describe, expect, it } from 'vitest';
import { crearCloudflareFalso } from '../store/cloudflare-falso.js';
import { AuditStoreCloudflare } from '../../src/store/audit-store-cloudflare.js';
import type { InvoicePayload } from '../../src/domain/tipos.js';

const TOKEN_EDIG = 'token-edig-prueba';

function sembrar(db: import('better-sqlite3').Database) {
  db.exec(`
    INSERT INTO empresas (empresa_id, rut, razon_social, email_remitente, email_copia, tipo_venta, tipo_compra) VALUES
      ('EMP-001', '12345678-5', 'Uno SpA', 'f@1.cl', 'c@1.cl', 'Del Giro', 'Del Giro'),
      ('EMP-002', '76543210-3', 'Dos SpA', 'f@2.cl', 'c@2.cl', 'Del Giro', 'Del Giro');
    INSERT INTO clientes (empresa_id, cliente_id, rut, razon_social, nombre_carpeta, email_facturacion) VALUES
      ('EMP-001', 'CLI-001', '11111111-1', 'Cliente Ltda', 'NCA', 'pagos@cliente.cl');
    INSERT INTO usuarios (id, nombre, rut, email) VALUES (1, 'Ana', '15679459-7', 'ana@uno.cl'), (2, 'Beto', '22222222-2', NULL), (3, 'Cata', '33333333-3', NULL);
    INSERT INTO membresias (usuario_id, empresa_id, rol) VALUES
      (1, 'EMP-001', 'SOLICITANTE'), (1, 'EMP-001', 'APROBADOR'),
      (2, 'EMP-001', 'SOLICITANTE'),
      (3, 'EMP-002', 'APROBADOR');
  `);
}

const payload = {
  factura_id: 'PUNTUAL:EMP-001:CLI-001:2026-11-30:9', empresa_id: 'EMP-001', rut_emisor: '12345678-5', razon_social_emisor: 'Uno SpA',
  cliente_id: 'CLI-001', rut_cliente: '11111111-1', razon_social_cliente: 'Cliente Ltda', nombre_carpeta: 'NCA',
  giro_cliente: '', direccion_cliente: '', comuna_cliente: '', ciudad_cliente: '', periodo: '2026-11', fecha_emision: '2026-11-30',
  fecha_vencimiento: '2026-11-30', forma_pago: 'CONTADO', tipo_venta: 'Del Giro', tipo_compra: 'Del Giro', ciudad_emisor: null, valor_uf: null,
  lineas: [{ cobro_id: 'TG-9', descripcion: 'Asesoría', moneda: 'CLP', monto_neto_original: 100000, cantidad: 1, precio_unitario_clp: 100000, total_linea_clp: 100000 }],
  neto_clp: 100000, iva_clp: 19000, total_clp: 119000, remitente: 'f@1.cl', destinatarios: ['pagos@cliente.cl'], copia: ['c@1.cl'],
} satisfies InvoicePayload;

async function escenario() {
  const cf = crearCloudflareFalso({ EDIG_API_TOKEN: TOKEN_EDIG });
  sembrar(cf.db);
  const store = new AuditStoreCloudflare(cf.api);
  await store.crearFactura(payload, 'hash-1');
  await store.registrarTransicion(payload.factura_id, 'PENDIENTE_APROBACION', 'preparación');
  const llamar = (ruta: string, rut = '15.679.459-7', init: RequestInit = {}) =>
    cf.llamarWorker(`https://agente.test${ruta}`, {
      ...init,
      headers: { Authorization: `Bearer ${TOKEN_EDIG}`, 'X-Usuario-Rut': rut, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    });
  return { ...cf, store, llamar };
}

describe('API v1 para el panel', () => {
  it('exige el token de edig (no vale el del agente) y el RUT del usuario', async () => {
    const { llamarWorker } = await escenario();
    expect((await llamarWorker('https://agente.test/api/v1/mis-empresas')).status).toBe(401);
    expect((await llamarWorker('https://agente.test/api/v1/mis-empresas', { headers: { Authorization: 'Bearer token-api-prueba', 'X-Usuario-Rut': '15679459-7' } })).status).toBe(401);
    expect((await llamarWorker('https://agente.test/api/v1/mis-empresas', { headers: { Authorization: `Bearer ${TOKEN_EDIG}` } })).status).toBe(400);
  });

  it('mis-empresas devuelve las empresas del usuario con sus roles; un RUT desconocido no tiene ninguna', async () => {
    const { llamar } = await escenario();
    const r = await (await llamar('/api/v1/mis-empresas')).json() as { ok: boolean; data: unknown };
    expect(r).toEqual({ ok: true, data: [{ empresa_id: 'EMP-001', rut: '12345678-5', razon_social: 'Uno SpA', roles: ['APROBADOR', 'SOLICITANTE'] }] });
    expect(await (await llamar('/api/v1/mis-empresas', '99999999-9')).json()).toEqual({ ok: true, data: [] });
  });

  it('lista las facturas de la empresa solo a sus miembros, con resumen y si puede aprobar', async () => {
    const { llamar } = await escenario();
    const r = await (await llamar('/api/v1/empresas/12345678-5/facturas')).json() as { ok: boolean; data: Record<string, unknown>[] };
    expect(r.ok).toBe(true);
    expect(r.data).toHaveLength(1);
    expect(r.data[0]).toMatchObject({
      factura_id: payload.factura_id, estado: 'PENDIENTE_APROBACION', folio_sii: null, cliente: 'Cliente Ltda', rut_cliente: '11111111-1',
      total_clp: 119000, glosa: 'Asesoría', tiene_pdf: false, puede_aprobar: true, payload_hash: 'hash-1',
      destinatarios: ['pagos@cliente.cl'],
    });
    // Beto es SOLICITANTE: ve, pero no puede aprobar. Cata no es de EMP-001: 403.
    const beto = await (await llamar('/api/v1/empresas/12345678-5/facturas', '22222222-2')).json() as { data: Record<string, unknown>[] };
    expect(beto.data[0]?.puede_aprobar).toBe(false);
    expect((await llamar('/api/v1/empresas/12345678-5/facturas', '33333333-3')).status).toBe(403);
    expect((await llamar('/api/v1/empresas/99999999-9/facturas')).status).toBe(404);
  });

  it('el detalle trae payload, eventos y aprobación, y una factura de otra empresa es 404', async () => {
    const { llamar } = await escenario();
    const r = await (await llamar(`/api/v1/empresas/12345678-5/facturas/${encodeURIComponent(payload.factura_id)}`)).json() as { data: { payload: InvoicePayload; eventos: unknown[]; aprobacion: unknown } };
    expect(r.data.payload.razon_social_cliente).toBe('Cliente Ltda');
    expect(r.data.eventos.length).toBeGreaterThanOrEqual(2);
    expect(r.data.aprobacion).toBeNull();
    expect((await llamar(`/api/v1/empresas/76543210-3/facturas/${encodeURIComponent(payload.factura_id)}`, '33333333-3')).status).toBe(404);
  });

  it('aprobar exige ser APROBADOR activo de la empresa, el hash vigente y estado pendiente; queda actor usuario:<id>', async () => {
    const { llamar, store, db } = await escenario();
    const ruta = `/api/v1/empresas/12345678-5/facturas/${encodeURIComponent(payload.factura_id)}/aprobar`;
    expect((await llamar(ruta, '22222222-2', { method: 'POST', body: JSON.stringify({ payload_hash: 'hash-1' }) })).status).toBe(403);
    expect((await llamar(ruta, '15679459-7', { method: 'POST', body: JSON.stringify({ payload_hash: 'otro' }) })).status).toBe(409);
    const ok = await llamar(ruta, '15679459-7', { method: 'POST', body: JSON.stringify({ payload_hash: 'hash-1' }) });
    expect(ok.status).toBe(200);
    expect(await store.obtenerAprobacion(payload.factura_id)).toMatchObject({ actor: 'usuario:1', payload_hash: 'hash-1' });
    expect(db.prepare('SELECT factura_id FROM facturas_aprobadas_pendientes').all()).toEqual([{ factura_id: payload.factura_id }]);
    db.prepare('UPDATE usuarios SET activo = 0 WHERE id = 1').run();
    expect((await llamar(ruta, '15679459-7', { method: 'POST', body: JSON.stringify({ payload_hash: 'hash-1' }) })).status).toBe(403);
  });

  it('solicitar encola con canal web, usuario y empresa; solo un SOLICITANTE puede, y después las ve con su estado', async () => {
    const { llamar, db } = await escenario();
    const ruta = '/api/v1/empresas/12345678-5/solicitudes';
    expect((await llamar(ruta, '33333333-3', { method: 'POST', body: JSON.stringify({ texto: 'factura al rut 11111111-1 por x por 1000' }) })).status).toBe(403);
    expect((await llamar(ruta, '15679459-7', { method: 'POST', body: JSON.stringify({ texto: '   ' }) })).status).toBe(400);
    const ok = await llamar(ruta, '15679459-7', { method: 'POST', body: JSON.stringify({ texto: 'factura al rut 11111111-1 por x por 1000' }) });
    expect(ok.status).toBe(200);
    expect(db.prepare('SELECT chat_id, canal, usuario_id, empresa_id, estado FROM solicitudes_facturas').get()).toEqual({
      chat_id: 'web:1', canal: 'web', usuario_id: 1, empresa_id: 'EMP-001', estado: 'NUEVA',
    });
    const lista = await (await llamar(ruta)).json() as { data: Record<string, unknown>[] };
    expect(lista.data[0]).toMatchObject({ estado: 'NUEVA', texto: 'factura al rut 11111111-1 por x por 1000' });
  });

  // Codex (30-11-2026): el panel manda campos sueltos, no una frase. Una glosa
  // con un correo o una razón social con "por" ya no cambian nada.
  it('solicitar acepta una solicitud estructurada y la guarda como JSON tal cual, sin frase que interpretar', async () => {
    const { llamar, db } = await escenario();
    const ruta = '/api/v1/empresas/12345678-5/solicitudes';
    const solicitud = {
      receptor: { tipo: 'rut', rut: '78123456-7', email: 'pagos@fulano.cl', razonSocial: 'Comercial Por Mayor SpA' },
      moneda: 'CLP', monto: 250000, glosa: 'asesoría contacto@otro.cl y soporte',
    };
    expect((await llamar(ruta, '15679459-7', { method: 'POST', body: JSON.stringify({ solicitud }) })).status).toBe(200);
    const fila = db.prepare('SELECT texto, canal FROM solicitudes_facturas').get() as { texto: string; canal: string };
    expect(fila.canal).toBe('web');
    expect(JSON.parse(fila.texto)).toEqual(solicitud);
    // Estructuras inválidas: 400 sin encolar.
    for (const mala of [
      { solicitud: { ...solicitud, monto: -1 } },
      { solicitud: { ...solicitud, monto: 1.5 } },
      { solicitud: { ...solicitud, moneda: 'USD' } },
      { solicitud: { ...solicitud, receptor: { tipo: 'otro' } } },
      { solicitud: { ...solicitud, glosa: 'ab' } },
      { solicitud: 'texto' },
      { texto: '{"receptor":{}}' },
    ]) {
      expect((await llamar(ruta, '15679459-7', { method: 'POST', body: JSON.stringify(mala) })).status, JSON.stringify(mala)).toBe(400);
    }
    expect(db.prepare('SELECT count(*) AS n FROM solicitudes_facturas').get()).toEqual({ n: 1 });
  });

  it('limite tiene que ser un entero entre 1 y 500: un negativo no es "sin límite"', async () => {
    const { llamar } = await escenario();
    for (const l of ['-1', '0', '501', 'x', '1.5']) {
      expect((await llamar(`/api/v1/empresas/12345678-5/facturas?limite=${l}`)).status, l).toBe(400);
    }
    expect((await llamar('/api/v1/empresas/12345678-5/facturas?limite=1')).status).toBe(200);
  });

  it('receptores y cobros son de la empresa pedida', async () => {
    const { llamar } = await escenario();
    const r = await (await llamar('/api/v1/empresas/12345678-5/receptores')).json() as { data: Record<string, unknown>[] };
    expect(r.data).toEqual([expect.objectContaining({ cliente_id: 'CLI-001', razon_social: 'Cliente Ltda', rut: '11111111-1' })]);
    const c = await (await llamar('/api/v1/empresas/12345678-5/cobros')).json() as { data: unknown[] };
    expect(c.data).toEqual([]);
  });

  it('el PDF solo existe cuando la factura lo tiene y pertenece a la empresa', async () => {
    const { llamar, store, objetos } = await escenario();
    const ruta = `/api/v1/empresas/12345678-5/facturas/${encodeURIComponent(payload.factura_id)}/pdf`;
    expect((await llamar(ruta)).status).toBe(404);
    objetos.set('EMP-001/NCA/2026/11/Factura_99_NCA_2026-11.pdf', Buffer.from('%PDF-1.4\n%%EOF\n'));
    await store.guardarRutaPdf(payload.factura_id, 'r2://facturas/EMP-001/NCA/2026/11/Factura_99_NCA_2026-11.pdf');
    const res = await llamar(ruta);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
  });
});
