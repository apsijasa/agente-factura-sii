// tests/adapters/sii-parse.test.ts
import { describe, expect, it } from 'vitest';
import { compararTotales, extraerRutEmisor } from '../../src/adapters/sii/parse.js';

describe('compararTotales', () => {
  const esperado = { netoClp: 1320521, ivaClp: 250899, totalClp: 1571420 };

  it('coincide cuando los tres montos son exactamente iguales', () => {
    const r = compararTotales(esperado, { netoClp: 1320521, ivaClp: 250899, totalClp: 1571420 });
    expect(r.coinciden).toBe(true);
    expect(r.diferencias).toHaveLength(0);
  });

  it('reporta cada diferencia exacta y no coincide', () => {
    const r = compararTotales(esperado, { netoClp: 1320521, ivaClp: 250898, totalClp: 1571419 });
    expect(r.coinciden).toBe(false);
    expect(r.diferencias).toEqual([
      'iva: esperado 250899, SII muestra 250898',
      'total: esperado 1571420, SII muestra 1571419',
    ]);
  });
});

// El formulario mipeGenFacEx no trae el RUT del emisor en un input: va en el
// encabezado ("Empresa: 77.859.563-K", evidencia 2026-07-20). Es la única
// comprobación fuerte de que el formulario es de la empresa del payload; la
// razón social se compara con includes y "SERVICIOS ATLAS" calzaría con
// "SERVICIOS ATLAS SPA".
describe('extraerRutEmisor', () => {
  it('lee el RUT del encabezado "Empresa:" normalizado', () => {
    expect(extraerRutEmisor('Seleccionar empresa previamente  Empresa: 77.859.563-K  Datos del emisor')).toBe('77859563-K');
    expect(extraerRutEmisor('Empresa:\n12345678-5')).toBe('12345678-5');
  });
  it('devuelve null si el encabezado no está', () => {
    expect(extraerRutEmisor('Datos del receptor RUT 11.111.111-1')).toBeNull();
  });
});
