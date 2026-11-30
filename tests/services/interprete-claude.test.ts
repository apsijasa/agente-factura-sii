// tests/services/interprete-claude.test.ts
// Respaldo con Claude cuando las reglas no entienden la frase. Claude NUNCA
// decide solo: lo que extrae tiene que aparecer literalmente en el mensaje
// (RUT, correo, monto), pasa por el mismo esquema Zod, y después viene la
// aprobación humana de siempre. Aquí Claude es un doble: no hay red.
import { describe, expect, it, vi } from 'vitest';
import { interpretarConRespaldo, montoApareceEnTexto, type ExtractorSolicitud } from '../../src/services/interprete-claude.js';

function extractorFalso(respuesta: Awaited<ReturnType<ExtractorSolicitud['extraer']>>) {
  const extraer = vi.fn(async () => respuesta);
  return { extractor: { extraer } as ExtractorSolicitud, extraer };
}

const base = { es_solicitud_de_factura: true, rut: null, cliente_codigo: null, razon_social: null, email: null, monto: null, moneda: null, glosa: null };

describe('interpretarConRespaldo', () => {
  it('si las reglas entienden, Claude no se consulta', async () => {
    const { extractor, extraer } = extractorFalso(null);
    const r = await interpretarConRespaldo('factura al rut 78123456-7 por el servicio de asesoría por un monto de 1000', extractor);
    expect(r.interprete).toBe('reglas');
    expect(r.solicitud.monto).toBe(1000);
    expect(extraer).not.toHaveBeenCalled();
  });

  it('sin extractor configurado, el error de las reglas se propaga tal cual', async () => {
    await expect(interpretarConRespaldo('necesito facturarle a Fulano lo de siempre', null)).rejects.toThrow(/me falta/i);
  });

  it('con una frase que las reglas no entienden, Claude la completa y el resultado pasa por el esquema', async () => {
    const texto = 'Hola! Me haces una facturita para 78.123.456-7 (Fulano SpA, pagos@fulano.cl)? Son 250 lucas por la capacitación del equipo';
    const { extractor } = extractorFalso({
      ...base, rut: '78123456-7', razon_social: 'Fulano SpA', email: 'pagos@fulano.cl', monto: 250000, moneda: 'CLP', glosa: 'capacitación del equipo',
    });
    const r = await interpretarConRespaldo(texto, extractor);
    expect(r.interprete).toBe('claude');
    expect(r.solicitud).toEqual({
      receptor: { tipo: 'rut', rut: '78123456-7', email: 'pagos@fulano.cl', razonSocial: 'Fulano SpA' },
      moneda: 'CLP', monto: 250000, glosa: 'capacitación del equipo',
    });
  });

  // Anti-alucinación: Claude no puede inventar un RUT, un correo ni un monto.
  it('rechaza datos que no aparecen en el mensaje (RUT, correo, monto inventados)', async () => {
    const texto = 'facturar la asesoría de noviembre a Fulano, 300 mil';
    const conRut = extractorFalso({ ...base, rut: '78123456-7', monto: 300000, moneda: 'CLP', glosa: 'asesoría de noviembre' });
    await expect(interpretarConRespaldo(texto, conRut.extractor)).rejects.toThrow(/no aparece/i);
    const conMonto = extractorFalso({ ...base, cliente_codigo: 'CLI-022', monto: 350000, moneda: 'CLP', glosa: 'asesoría' });
    await expect(interpretarConRespaldo('factura a CLI-022 por asesoría, 300 mil', conMonto.extractor)).rejects.toThrow(/no aparece/i);
    const conCorreo = extractorFalso({ ...base, cliente_codigo: 'CLI-022', email: 'otro@x.cl', monto: 300000, moneda: 'CLP', glosa: 'asesoría' });
    await expect(interpretarConRespaldo('factura a CLI-022 por asesoría, 300 mil', conCorreo.extractor)).rejects.toThrow(/no aparece/i);
  });

  it('la moneda extraída tiene que calzar con el mensaje: UF exige que diga UF, y 250 lucas no es 250 UF', async () => {
    const enUf = extractorFalso({ ...base, cliente_codigo: 'CLI-022', monto: 250, moneda: 'UF', glosa: 'asesoría' });
    await expect(interpretarConRespaldo('me haces una facturita a CLI-022? son 250 lucas por asesoría', enUf.extractor)).rejects.toThrow(/moneda|no aparece/i);
    const enClp = extractorFalso({ ...base, cliente_codigo: 'CLI-022', monto: 33.5, moneda: 'CLP', glosa: 'asesoría' });
    await expect(interpretarConRespaldo('factura a CLI-022 por asesoría, 33,5 UF', enClp.extractor)).rejects.toThrow(/moneda/i);
  });

  it('si Claude dice que no es una solicitud de factura, vuelve el error de las reglas', async () => {
    const { extractor } = extractorFalso({ ...base, es_solicitud_de_factura: false });
    await expect(interpretarConRespaldo('hola, cómo va la factura del mes pasado?', extractor)).rejects.toThrow(/me falta|no entend/i);
  });

  it('el resultado de Claude también pasa por las reglas del dominio (CLP entero, RUT válido)', async () => {
    const { extractor } = extractorFalso({ ...base, rut: '78123456-9', monto: 1000, moneda: 'CLP', glosa: 'asesoría' });
    await expect(interpretarConRespaldo('facturar 1000 a 78123456-9 por asesoría', extractor)).rejects.toThrow(/RUT/);
  });

  // Codex (30-11-2026): un rechazo deliberado de las reglas no se reabre con
  // Claude, aunque el doble devuelva una extracción "limpia".
  it('los rechazos deliberados de las reglas (negativo, otra moneda, total con IVA, dos montos) no pasan a Claude', async () => {
    const { extractor, extraer } = extractorFalso({ ...base, rut: '78123456-7', monto: 1000, moneda: 'CLP', glosa: 'asesoría' });
    const casos: [string, RegExp][] = [
      ['factura al rut 78123456-7 por el servicio de asesoría por un monto de -1000 pesos', /negativo/i],
      ['factura al rut 78123456-7 por el servicio de asesoría por un monto de 1000 USD', /otra moneda/i],
      ['factura al rut 78123456-7 por el servicio de asesoría por total con IVA 1000 pesos', /NETO/],
      ['factura al rut 78123456-7 por asesoría por un monto de 1000, perdón, $2000', /más de un monto/i],
      ['me haces una facturita a 78123456-7? son -1000 pesos por asesoría', /negativo/i],
    ];
    for (const [texto, esperado] of casos) {
      await expect(interpretarConRespaldo(texto, extractor)).rejects.toThrow(esperado);
    }
    expect(extraer).not.toHaveBeenCalled();
  });

  it('los identificadores extraídos tienen que estar enteros: correo con punto, código recortado, RUT dentro de otro', async () => {
    const correo = extractorFalso({ ...base, cliente_codigo: 'CLI-022', email: 'pagosprivado@empresa.cl', monto: 300000, moneda: 'CLP', glosa: 'asesoría' });
    await expect(interpretarConRespaldo('me haces una facturita a CLI-022? 300 lucas por asesoría, va a pagos.privado@empresa.cl', correo.extractor))
      .rejects.toThrow(/correo.*no aparece/i);
    const codigo = extractorFalso({ ...base, cliente_codigo: 'CLI-022', monto: 300000, moneda: 'CLP', glosa: 'asesoría' });
    await expect(interpretarConRespaldo('me haces una facturita a CLI-0220? 300 lucas por asesoría', codigo.extractor))
      .rejects.toThrow(/código de cliente.*no aparece/i);
    // Un RUT inválido lo rechazan las reglas antes (rechazo deliberado): Claude ni se consulta.
    const rut = extractorFalso({ ...base, rut: '78123456-7', monto: 300000, moneda: 'CLP', glosa: 'asesoría' });
    await expect(interpretarConRespaldo('me haces una facturita al rut 178123456-7? 300 lucas por asesoría', rut.extractor))
      .rejects.toThrow(/RUT inválido/);
    expect(rut.extraer).not.toHaveBeenCalled();
    // Y los mismos datos, bien escritos, sí pasan (con puntos en el RUT y mayúsculas en el código).
    const ok = extractorFalso({ ...base, rut: '78123456-7', email: 'pagos.privado@empresa.cl', monto: 300000, moneda: 'CLP', glosa: 'asesoría' });
    const r = await interpretarConRespaldo('me haces una facturita a 78.123.456-7? 300 lucas por asesoría, va a Pagos.Privado@empresa.cl', ok.extractor);
    expect(r.solicitud.receptor).toMatchObject({ rut: '78123456-7', email: 'pagos.privado@empresa.cl' });
  });
});

describe('montoApareceEnTexto', () => {
  it('acepta las formas en que se escribe un monto en Chile', () => {
    expect(montoApareceEnTexto(300000, 'son 300.000 pesos')).toBe(true);
    expect(montoApareceEnTexto(300000, 'son 300 mil')).toBe(true);
    expect(montoApareceEnTexto(300000, 'son 300k')).toBe(true);
    expect(montoApareceEnTexto(250000, '250 lucas')).toBe(true);
    expect(montoApareceEnTexto(1500000, '1,5 millones')).toBe(true);
    expect(montoApareceEnTexto(33.5, '33,5 UF')).toBe(true);
    expect(montoApareceEnTexto(1000, 'mil pesos')).toBe(true);
  });
  it('rechaza un monto que no está, y "250" no cuenta si el texto dice "250 lucas"', () => {
    expect(montoApareceEnTexto(350000, 'son 300 mil')).toBe(false);
    expect(montoApareceEnTexto(2024, 'año 2024')).toBe(true);
    expect(montoApareceEnTexto(250, 'son 250 lucas')).toBe(false);
    expect(montoApareceEnTexto(300, '300 mil pesos')).toBe(false);
  });
  // Codex (30-11-2026): "mil" a secas no vale si viene tras otra cifra, y la
  // cifra no puede empezar después de un separador decimal.
  it('la palabra del multiplicador sola no vale 1 si viene precedida de una cifra', () => {
    expect(montoApareceEnTexto(1000, '300 mil')).toBe(false);
    expect(montoApareceEnTexto(1000, '250 lucas')).toBe(false);
    expect(montoApareceEnTexto(1000000, '250 millones')).toBe(false);
    expect(montoApareceEnTexto(5000, '1,5 mil')).toBe(false);
    expect(montoApareceEnTexto(1000, 'son mil por asesoría')).toBe(true);
    expect(montoApareceEnTexto(1000000, 'un millón de pesos')).toBe(true);
    expect(montoApareceEnTexto(1000000, 'son 1.000.000')).toBe(true);
  });
  it('acepta multiplicadores con base fraccionaria menor que uno', () => {
    expect(montoApareceEnTexto(500000, 'son 0,5 millones')).toBe(true);
    expect(montoApareceEnTexto(500000, 'son 0.5 millones')).toBe(true);
    expect(montoApareceEnTexto(500, '0,5 mil')).toBe(true);
  });
});
