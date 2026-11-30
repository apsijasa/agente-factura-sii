// tests/services/interprete-natural.test.ts
// Los clientes de CTA escribirán la solicitud como una frase, no como un
// comando. El intérprete lee por palabras clave (rut, correo, "servicio de",
// "monto", "a nombre de") en cualquier orden, sin IA, y cuando falta algo
// dice qué entendió y qué le falta.
import { describe, expect, it } from 'vitest';
import { interpretarSolicitud, interpretarSolicitudNatural, RechazoDeliberado } from '../../src/services/interprete-natural.js';

describe('interpretarSolicitudNatural', () => {
  it('entiende la frase de referencia: rut, servicio, monto y correo', () => {
    const s = interpretarSolicitudNatural(
      'factura al rut 13634130-8 por el servicio de reconstrucción año 2024 por un monto de 300000 y envíalo al correo cromero@alterland.cl',
    );
    expect(s).toEqual({
      receptor: { tipo: 'rut', rut: '13634130-8', email: 'cromero@alterland.cl', razonSocial: null },
      moneda: 'CLP',
      monto: 300000,
      glosa: 'reconstrucción año 2024',
    });
  });

  it('no le importa el orden ni las mayúsculas, y acepta el RUT con puntos', () => {
    const s = interpretarSolicitudNatural(
      'Envíala al correo pagos@fulano.cl. Monto $1.250.000. Servicio de asesoría tributaria. RUT 78.123.456-7',
    );
    expect(s.receptor).toEqual({ tipo: 'rut', rut: '78123456-7', email: 'pagos@fulano.cl', razonSocial: null });
    expect(s.monto).toBe(1250000);
    expect(s.glosa).toBe('asesoría tributaria');
  });

  it('toma la razón social después de "a nombre de", sin comillas', () => {
    const s = interpretarSolicitudNatural(
      'factura al rut 78123456-7 a nombre de Constructora Fulano SpA por el servicio de asesoría contable por un monto de 250000 y envíala al correo pagos@fulano.cl',
    );
    expect(s.receptor).toEqual({
      tipo: 'rut', rut: '78123456-7', email: 'pagos@fulano.cl', razonSocial: 'Constructora Fulano SpA',
    });
    expect(s.glosa).toBe('asesoría contable');
  });

  it('acepta montos en UF', () => {
    const s = interpretarSolicitudNatural('factura al rut 78123456-7 por el servicio de consultoría por 33,5 UF al correo a@b.cl');
    expect(s.moneda).toBe('UF');
    expect(s.monto).toBe(33.5);
    expect(s.glosa).toBe('consultoría');
  });

  // "300 mil" leído como 300 sería una factura real por el monto equivocado.
  it('entiende "mil" y "millones" como multiplicadores', () => {
    expect(interpretarSolicitudNatural('factura al rut 78123456-7 por el servicio de asesoría por un monto de 300 mil pesos').monto).toBe(300000);
    expect(interpretarSolicitudNatural('factura al rut 78123456-7 por el servicio de asesoría por 1,5 millones').monto).toBe(1500000);
    expect(interpretarSolicitudNatural('factura al rut 78123456-7 por el servicio de asesoría por un monto de 2 millones de pesos').monto).toBe(2000000);
  });

  it('acepta "servicio" sin "de" y un punto final de oración pegado al correo', () => {
    const s = interpretarSolicitudNatural('factura rut 78123456-7 servicio: asesoría monto 100000 correo a@b.cl.');
    expect(s.glosa).toBe('asesoría');
    expect(s.receptor).toMatchObject({ email: 'a@b.cl' });
  });

  it('un "por 300000" sin la palabra monto también sirve', () => {
    const s = interpretarSolicitudNatural('factura al rut 78123456-7 por el servicio de capacitación por 300000, correo a@b.cl');
    expect(s.monto).toBe(300000);
    expect(s.glosa).toBe('capacitación');
  });

  it('el correo y la razón social son opcionales (si el RUT ya está en el libro salen de ahí)', () => {
    const s = interpretarSolicitudNatural('factura al rut 78123456-7 por el servicio de asesoría por un monto de 100000');
    expect(s.receptor).toEqual({ tipo: 'rut', rut: '78123456-7', email: null, razonSocial: null });
  });

  it('"cliente CLI-022" sin RUT apunta a un cliente existente del libro', () => {
    const s = interpretarSolicitudNatural('factura al cliente CLI-022 por el servicio de asesoría del mes por un monto de 250000');
    expect(s.receptor).toEqual({ tipo: 'existente', clienteTexto: 'CLI-022', email: null });
  });

  // El año de la glosa es un número: sin la palabra "monto" (o "$", "UF",
  // "por <número>") no se adivina cuál de los dos números es el monto.
  it('no confunde un número de la glosa con el monto: dice qué entendió y qué falta', () => {
    expect(() => interpretarSolicitudNatural('factura al rut 78123456-7 por el servicio de reconstrucción año 2024 300000 correo a@b.cl'))
      .toThrow(/me falta[^]*monto/i);
  });

  it('sin RUT ni cliente explica qué falta y muestra el ejemplo', () => {
    expect(() => interpretarSolicitudNatural('factura por el servicio de asesoría por un monto de 100000'))
      .toThrow(/me falta[^]*rut[^]*ejemplo/i);
  });

  it('sin servicio explica qué entendió y qué falta', () => {
    expect(() => interpretarSolicitudNatural('factura al rut 78123456-7 por un monto de 100000 al correo a@b.cl'))
      .toThrow(/entend[ií][^]*100\.?000[^]*me falta[^]*servicio/i);
  });

  it('rechaza un RUT con dígito verificador malo', () => {
    expect(() => interpretarSolicitudNatural('factura al rut 78123456-9 por el servicio de x por un monto de 1000'))
      .toThrow(/RUT inv[áa]lido/i);
  });
});

// Hallazgos de la revisión de Codex (30-11-2026). Cada uno era una lectura
// equivocada EN SILENCIO: una factura real con otro receptor u otro monto.
describe('interpretarSolicitudNatural: ambigüedades que se rechazan en vez de adivinar', () => {
  const P = 'factura al rut 78123456-7 por el servicio de asesoría';

  it('un RUT dentro de la glosa no reemplaza al cliente pedido por código', () => {
    expect(() => interpretarSolicitudNatural('factura al cliente CLI-022 por el servicio de revisión del RUT 13634130-8 por un monto de 300000'))
      .toThrow(/cliente.*RUT|RUT.*cliente/i);
  });

  it('dos RUT en el mensaje es ambiguo', () => {
    expect(() => interpretarSolicitudNatural('factura al rut 78123456-7 por el servicio de revisión del rut 13634130-8 por un monto de 300000'))
      .toThrow(/m[áa]s de un RUT/i);
  });

  it('un RUT dentro del correo es parte del correo, no el receptor', () => {
    const s = interpretarSolicitudNatural('factura al cliente CLI-022 por el servicio de asesoría por un monto de 300000 al correo 13634130-8@ejemplo.cl');
    expect(s.receptor).toEqual({ tipo: 'existente', clienteTexto: 'CLI-022', email: '13634130-8@ejemplo.cl' });
  });

  it('sin pista de monto no toma un número suelto (ni un año, ni los dígitos de un código)', () => {
    expect(() => interpretarSolicitudNatural(`${P} año 2024`)).toThrow(/me falta[^]*monto/i);
    expect(() => interpretarSolicitudNatural('factura al cliente CLI-022 por el servicio de asesoría')).toThrow(/me falta[^]*monto/i);
  });

  it('multiplicadores con punto decimal y en UF', () => {
    expect(interpretarSolicitudNatural(`${P} por un monto de 1.5 millones`).monto).toBe(1500000);
    const uf = interpretarSolicitudNatural(`${P} por 1,5 mil UF`);
    expect(uf).toMatchObject({ moneda: 'UF', monto: 1500 });
  });

  it('prefiere el número con unidad explícita y rechaza negativos y monedas extranjeras', () => {
    expect(interpretarSolicitudNatural(`${P} por 10 horas por 300000 pesos`).monto).toBe(300000);
    expect(interpretarSolicitudNatural(`${P} por 10 horas por 300000`).monto).toBe(300000);
    expect(() => interpretarSolicitudNatural(`${P} por un monto de -300000`)).toThrow(/negativo/i);
    expect(() => interpretarSolicitudNatural(`${P} por un monto de USD 300000`)).toThrow(/pesos o UF/i);
  });

  it('un total con IVA no se trata como neto', () => {
    expect(() => interpretarSolicitudNatural(`${P} por un total de 119000 IVA incluido`)).toThrow(/neto/i);
    expect(() => interpretarSolicitudNatural(`${P} por un total de 119000`)).toThrow(/neto/i);
  });

  it('una razón social con "Servicios de" no se confunde con la glosa', () => {
    const s = interpretarSolicitudNatural('factura al rut 78123456-7 a nombre de Servicios de Ingeniería SpA por el servicio de asesoría por un monto de 300000 al correo pagos@fulano.cl');
    expect(s.receptor).toMatchObject({ razonSocial: 'Servicios de Ingeniería SpA' });
    expect(s.glosa).toBe('asesoría');
  });

  it('la glosa no se corta en palabras normales como "valor"', () => {
    expect(interpretarSolicitudNatural(`${P} de alto valor agregado por un monto de 300000`).glosa).toBe('asesoría de alto valor agregado');
  });

  it('razón social seguida de "por <glosa>" sin la palabra servicio', () => {
    const s = interpretarSolicitudNatural('factura al rut 78123456-7 a nombre de Constructora Fulano SpA por asesoría contable por un monto de 300000 al correo pagos@fulano.cl');
    expect(s.receptor).toMatchObject({ razonSocial: 'Constructora Fulano SpA' });
    expect(s.glosa).toBe('asesoría contable');
  });

  it('correos entre <>, paréntesis o comillas salen limpios', () => {
    expect(interpretarSolicitudNatural(`${P} por un monto de 1000 al correo <pagos@fulano.cl>.`).receptor).toMatchObject({ email: 'pagos@fulano.cl' });
    expect(interpretarSolicitudNatural(`${P} por un monto de 1000 al correo (pagos@fulano.cl).`).receptor).toMatchObject({ email: 'pagos@fulano.cl' });
  });

  it('acepta el RUT sin guion cuando viene después de la palabra rut', () => {
    expect(interpretarSolicitudNatural('factura al rut 136341308 por el servicio de asesoría por un monto de 1000').receptor)
      .toMatchObject({ rut: '13634130-8' });
  });
});

// Segunda revisión de Codex (30-11-2026): con "el primer candidato que calce"
// siempre aparece otra frase que lo engaña. Desde entonces se recogen TODOS
// los candidatos de monto y más de un valor distinto es ambigüedad.
describe('interpretarSolicitudNatural: segunda tanda de ambigüedades', () => {
  const P = 'factura al rut 78123456-7 por el servicio de asesoría';

  it('dos RUT aunque uno venga sin guion, y un RUT referido como "del rut" dentro de la glosa', () => {
    expect(() => interpretarSolicitudNatural('factura al rut 781234567 por el servicio de revisión del rut 13634130-8 por un monto de 300000'))
      .toThrow(/m[áa]s de un RUT/i);
    expect(() => interpretarSolicitudNatural('factura a nombre de Servicios de Ingeniería SpA por el servicio de revisión del RUT 13634130-8 por un monto de 300000 al correo pagos@fulano.cl'))
      .toThrow(/parte de la descripci[óo]n/i);
  });

  it('"cliente X" y "a nombre de Y" en el mismo mensaje es contradicción', () => {
    expect(() => interpretarSolicitudNatural('factura al cliente CLI-022 por el servicio de asesoría por un monto de 300000 a nombre de Servicios de Ingeniería SpA'))
      .toThrow(/dos formas/i);
  });

  it('en UF, un punto con tres decimales es ambiguo; la coma no', () => {
    expect(() => interpretarSolicitudNatural(`${P} por 1.234 UF`)).toThrow(/coma/i);
    expect(interpretarSolicitudNatural(`${P} por 1,234 UF`).monto).toBe(1.234);
  });

  it('la unidad puede ir antes del número', () => {
    expect(interpretarSolicitudNatural(`${P} por un monto de UF 10`)).toMatchObject({ moneda: 'UF', monto: 10 });
    expect(interpretarSolicitudNatural(`${P} por UF 33,5`)).toMatchObject({ moneda: 'UF', monto: 33.5 });
  });

  it('entiende "300k" y "300 000", y nunca se queda con un prefijo del número', () => {
    expect(interpretarSolicitudNatural(`${P} por un monto de 300k pesos`).monto).toBe(300000);
    expect(interpretarSolicitudNatural(`${P} por un monto de 300 000 pesos`).monto).toBe(300000);
  });

  it('las cantidades en singular y con "mil" delante tampoco son montos', () => {
    expect(interpretarSolicitudNatural(`${P} por 1 mes por 300000`).monto).toBe(300000);
    expect(interpretarSolicitudNatural(`${P} por 1 mil horas por 300000`).monto).toBe(300000);
  });

  it('una tarifa ("$30000 la hora", "por cada hora", "/hora", "c/u") no es el monto', () => {
    for (const sufijo of ['la hora', 'por cada hora', 'por hora', '/hora', '/ hora', 'c/ hora', 'c/u', 'c/ u', 'cada una', 'x hora']) {
      expect(() => interpretarSolicitudNatural(`${P} por 10 horas a $30000 ${sufijo}`), sufijo).toThrow(/tarifa/i);
    }
    expect(() => interpretarSolicitudNatural(`${P} por 10 horas a $30000/hora`)).toThrow(/tarifa/i);
  });

  it('dos montos distintos (una corrección) es ambigüedad; el mismo valor repetido no', () => {
    expect(() => interpretarSolicitudNatural(`${P} por 300000 pesos, perdón, por 350000 pesos`)).toThrow(/m[áa]s de un monto/i);
    expect(interpretarSolicitudNatural(`${P} por un monto de $300.000, o sea 300000 pesos`).monto).toBe(300000);
  });

  it('"valor" dentro de la glosa seguido de un número no es el monto', () => {
    const s = interpretarSolicitudNatural(`${P} para aumentar el valor en 2024 por un monto de 300000`);
    expect(s.monto).toBe(300000);
    expect(s.glosa).toBe('asesoría para aumentar el valor en 2024');
  });

  it('"US$ 300000", "-$300000" y el menos unicode se rechazan', () => {
    expect(() => interpretarSolicitudNatural(`${P} por US$ 300000`)).toThrow(/pesos o UF/i);
    expect(() => interpretarSolicitudNatural(`${P} por -$300000`)).toThrow(/negativo/i);
    expect(() => interpretarSolicitudNatural(`${P} por un monto de −300000 pesos`)).toThrow(/negativo/i);
  });

  it('cualquier mención de IVA que no sea "sin IVA" o "más IVA" pide el neto; "total" solo si introduce el monto', () => {
    expect(() => interpretarSolicitudNatural(`${P} por un monto de 119000, incluye IVA`)).toThrow(/neto/i);
    expect(() => interpretarSolicitudNatural(`${P} por un monto de 119000 IVA inc.`)).toThrow(/neto/i);
    expect(interpretarSolicitudNatural(`${P} por un monto de 100000 más IVA`).monto).toBe(100000);
    expect(interpretarSolicitudNatural('factura al rut 78123456-7 a nombre de Total Chile SpA por el servicio de asesoría por un monto de 300000').receptor)
      .toMatchObject({ razonSocial: 'Total Chile SpA' });
    expect(interpretarSolicitudNatural(`${P} de calidad total por un monto de 300000`).glosa).toBe('asesoría de calidad total');
  });

  it('un correo con caracteres raros se toma entero y se valida, no se recorta', () => {
    expect(interpretarSolicitudNatural(`${P} por un monto de 300000 al correo o'hara@fulano.cl`).receptor).toMatchObject({ email: "o'hara@fulano.cl" });
    expect(() => interpretarSolicitudNatural(`${P} por un monto de 300000 al correo ju@n@fulano.cl`)).toThrow(/correo/i);
  });

  it('acepta el RUT con espacios alrededor del guion', () => {
    expect(interpretarSolicitudNatural('factura al rut 13.634.130 - 8 por el servicio de asesoría por un monto de 300000').receptor)
      .toMatchObject({ rut: '13634130-8' });
  });

  it('un mensaje desmesurado se rechaza antes de interpretarlo', () => {
    expect(() => interpretarSolicitudNatural(`${P} ${'x'.repeat(1200)}`)).toThrow(/largo/i);
  });
});

describe('interpretarSolicitud (despacho)', () => {
  it('/factura sigue usando el parser estricto', () => {
    const s = interpretarSolicitud('/factura CLI-022 250000 Asesoría contable');
    expect(s.receptor).toEqual({ tipo: 'existente', clienteTexto: 'CLI-022', email: null });
  });

  it('cualquier otro texto va al intérprete natural', () => {
    const s = interpretarSolicitud('Hola, necesito una factura al rut 78123456-7 por el servicio de asesoría por un monto de 1000');
    expect(s.receptor.tipo).toBe('rut');
    expect(s.monto).toBe(1000);
  });
});

describe('interpretarSolicitud con una solicitud estructurada (JSON del panel)', () => {
  it('no interpreta nada: los campos van directo al esquema del dominio', () => {
    const json = JSON.stringify({ receptor: { tipo: 'rut', rut: '78123456-7', email: 'pagos@fulano.cl', razonSocial: 'Fulano SpA' }, moneda: 'UF', monto: 33.5, glosa: 'asesoría al cliente' });
    expect(interpretarSolicitud(json)).toEqual({
      receptor: { tipo: 'rut', rut: '78123456-7', email: 'pagos@fulano.cl', razonSocial: 'Fulano SpA' }, moneda: 'UF', monto: 33.5, glosa: 'asesoría al cliente',
    });
  });
  it('una estructurada inválida es un rechazo deliberado (Claude no la reabre)', () => {
    expect(() => interpretarSolicitud('{"receptor":{"tipo":"rut","rut":"78123456-9","email":null,"razonSocial":"Fulano"},"moneda":"CLP","monto":1,"glosa":"asesoría"}'))
      .toThrow(RechazoDeliberado);
  });
});
