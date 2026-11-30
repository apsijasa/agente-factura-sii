// tests/cli/comandos-usuarios.test.ts
import { describe, expect, it } from 'vitest';
import { ejecutarMembresia, ejecutarUsuarioNuevo } from '../../src/cli/comandos-usuarios.js';
import { UsuariosD1 } from '../../src/store/usuarios-d1.js';
import { MaestrosD1 } from '../../src/store/maestros-d1.js';
import { crearCloudflareFalso } from '../store/cloudflare-falso.js';

async function repo() {
  const cf = crearCloudflareFalso();
  await new MaestrosD1(cf.api).guardarEmpresa({
    empresa_id: 'EMP-001', rut_emisor: '12345678-5', razon_social: 'Uno', email_remitente: 'f@1.cl', email_copia: 'c@1.cl',
    tipo_venta: 'Del Giro', tipo_compra: 'Del Giro', ciudad_emisor: null, activo: true,
  });
  return new UsuariosD1(cf.api);
}

describe('ejecutarUsuarioNuevo', () => {
  it('exige al menos un canal (telegram, whatsapp o correo) y los normaliza', async () => {
    const r = await repo();
    await expect(ejecutarUsuarioNuevo(r, { nombre: 'Ana' })).rejects.toThrow(/canal/i);
    const u = await ejecutarUsuarioNuevo(r, { nombre: ' Ana ', whatsapp: '+56 9 1111 2222', email: 'ANA@x.cl', rut: '11.111.111-1' });
    expect(u).toMatchObject({ nombre: 'Ana', whatsapp_phone: '56911112222', email: 'ana@x.cl', rut: '11111111-1' });
  });

  it('rechaza correo o RUT inválidos', async () => {
    const r = await repo();
    await expect(ejecutarUsuarioNuevo(r, { nombre: 'Ana', email: 'no' })).rejects.toThrow(/correo/i);
    await expect(ejecutarUsuarioNuevo(r, { nombre: 'Ana', telegram: '1', rut: '11111111-9' })).rejects.toThrow(/RUT/);
  });
});

describe('ejecutarMembresia', () => {
  it('agrega roles válidos a una empresa existente y rechaza el resto', async () => {
    const r = await repo();
    const u = await ejecutarUsuarioNuevo(r, { nombre: 'Ana', telegram: '42' });
    await ejecutarMembresia(r, { usuarioId: u.id, empresaId: 'EMP-001', roles: ['APROBADOR', 'SOLICITANTE'] });
    expect((await r.aprobadoresDe('EMP-001')).map((x) => x.id)).toEqual([u.id]);
    await expect(ejecutarMembresia(r, { usuarioId: u.id, empresaId: 'EMP-001', roles: ['DUEÑO'] })).rejects.toThrow(/rol/i);
    await expect(ejecutarMembresia(r, { usuarioId: 99, empresaId: 'EMP-001', roles: ['APROBADOR'] })).rejects.toThrow(/usuario/i);
  });
});
