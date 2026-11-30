// tests/cloudflare/consultas.test.ts
// El agente solo conoce los NOMBRES de las consultas; el SQL vive en el
// Worker. Las dos listas tienen que calzar exactamente, y cada SQL del
// catálogo tiene que prepararse contra el esquema real de las migraciones.
import { describe, expect, it } from 'vitest';
import { CONSULTAS, esNombreConsulta } from '../../cloudflare/src/consultas.js';
import { NOMBRES_CONSULTA } from '../../src/store/consultas-nombradas.js';
import { crearD1Falsa } from '../store/cloudflare-falso.js';

describe('catálogo de consultas nombradas', () => {
  it('los nombres del agente y del Worker son los mismos', () => {
    expect([...NOMBRES_CONSULTA].sort()).toEqual(Object.keys(CONSULTAS).sort());
  });

  it('cada SQL del catálogo compila contra el esquema de las migraciones', () => {
    const { db } = crearD1Falsa();
    for (const [nombre, sql] of Object.entries(CONSULTAS)) {
      expect(() => db.prepare(sql), nombre).not.toThrow();
    }
  });

  it('esNombreConsulta no acepta claves heredadas del prototipo ni SQL', () => {
    expect(esNombreConsulta('empresas')).toBe(true);
    expect(esNombreConsulta('constructor')).toBe(false);
    expect(esNombreConsulta('toString')).toBe(false);
    expect(esNombreConsulta('SELECT 1')).toBe(false);
    expect(esNombreConsulta(null)).toBe(false);
  });
});
