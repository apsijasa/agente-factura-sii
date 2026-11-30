// tests/domain/solicitud-puntual.test.ts
// El esquema es el borde para TODOS los canales (Telegram hoy; WhatsApp y el
// panel web después): un canal nuevo no puede colar una solicitud que el
// parser de Telegram rechazaría.
import { describe, expect, it } from 'vitest';
import { esquemaSolicitudPuntual } from '../../src/domain/validacion.js';

const base = { moneda: 'CLP', monto: 250000, glosa: 'Asesoría contable' };

describe('esquemaSolicitudPuntual', () => {
  it('acepta un receptor existente', () => {
    const s = esquemaSolicitudPuntual.parse({ ...base, receptor: { tipo: 'existente', clienteTexto: 'CLI-022', email: null } });
    expect(s.receptor).toEqual({ tipo: 'existente', clienteTexto: 'CLI-022', email: null });
  });

  it('acepta un receptor por RUT, normalizándolo', () => {
    const s = esquemaSolicitudPuntual.parse({
      ...base,
      receptor: { tipo: 'rut', rut: '78.123.456-7', email: 'pagos@fulano.cl', razonSocial: 'Fulano SpA' },
    });
    expect(s.receptor).toEqual({ tipo: 'rut', rut: '78123456-7', email: 'pagos@fulano.cl', razonSocial: 'Fulano SpA' });
  });

  it('rechaza RUT con DV malo, correo inválido, CLP con decimales, monto no positivo y glosa corta', () => {
    const rut = (r: object) => () => esquemaSolicitudPuntual.parse({ ...base, receptor: { tipo: 'rut', email: null, razonSocial: null, ...r } });
    expect(rut({ rut: '78123456-9' })).toThrow(/RUT/);
    expect(rut({ rut: '78123456-7', email: 'no-es-correo' })).toThrow(/orreo/);
    expect(() => esquemaSolicitudPuntual.parse({ ...base, monto: 2500.5, receptor: { tipo: 'existente', clienteTexto: 'X', email: null } })).toThrow(/entero/);
    expect(() => esquemaSolicitudPuntual.parse({ ...base, monto: 0, receptor: { tipo: 'existente', clienteTexto: 'X', email: null } })).toThrow();
    // Hallazgo de Codex (30-11-2026): .positive() no exige finito, y en UF no hay chequeo de entero.
    expect(() => esquemaSolicitudPuntual.parse({ ...base, moneda: 'UF', monto: Infinity, receptor: { tipo: 'existente', clienteTexto: 'X', email: null } })).toThrow(/finito/);
    expect(() => esquemaSolicitudPuntual.parse({ ...base, glosa: 'ab', receptor: { tipo: 'existente', clienteTexto: 'X', email: null } })).toThrow();
  });

  it('en UF admite decimales', () => {
    const s = esquemaSolicitudPuntual.parse({ ...base, moneda: 'UF', monto: 33.5, receptor: { tipo: 'existente', clienteTexto: 'X', email: null } });
    expect(s.monto).toBe(33.5);
  });
});
