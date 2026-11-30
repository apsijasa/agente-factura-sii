// tests/store/usuarios-d1.test.ts
// Usuarios de la plataforma y sus membresías por empresa (SOLICITANTE /
// APROBADOR), contra el Worker real con D1 emulada.
import { describe, expect, it } from 'vitest';
import { UsuariosD1 } from '../../src/store/usuarios-d1.js';
import { MaestrosD1 } from '../../src/store/maestros-d1.js';
import { crearCloudflareFalso } from './cloudflare-falso.js';
import type { Empresa } from '../../src/domain/tipos.js';

const empresa: Empresa = {
  empresa_id: 'EMP-001', rut_emisor: '12345678-5', razon_social: 'Emisora SpA', email_remitente: 'f@e.cl', email_copia: 'c@e.cl',
  tipo_venta: 'Del Giro', tipo_compra: 'Del Giro', ciudad_emisor: null, activo: true,
};

async function conEmpresas() {
  const cf = crearCloudflareFalso();
  const maestros = new MaestrosD1(cf.api);
  await maestros.guardarEmpresa(empresa);
  await maestros.guardarEmpresa({ ...empresa, empresa_id: 'EMP-002', rut_emisor: '76543210-3' });
  return { cf, usuarios: new UsuariosD1(cf.api) };
}

describe('UsuariosD1', () => {
  it('crea usuarios y devuelve solo los aprobadores activos de cada empresa', async () => {
    const { usuarios } = await conEmpresas();
    const ana = await usuarios.crearUsuario({ nombre: 'Ana', rut: null, email: 'ana@x.cl', telegram_chat_id: '42', whatsapp_phone: null });
    const beto = await usuarios.crearUsuario({ nombre: 'Beto', rut: '11111111-1', email: null, telegram_chat_id: null, whatsapp_phone: '56911112222' });
    await usuarios.agregarMembresia(ana.id, 'EMP-001', 'APROBADOR');
    await usuarios.agregarMembresia(ana.id, 'EMP-001', 'SOLICITANTE');
    await usuarios.agregarMembresia(beto.id, 'EMP-001', 'SOLICITANTE');
    await usuarios.agregarMembresia(beto.id, 'EMP-002', 'APROBADOR');

    expect((await usuarios.aprobadoresDe('EMP-001')).map((u) => u.nombre)).toEqual(['Ana']);
    expect((await usuarios.aprobadoresDe('EMP-002')).map((u) => u.nombre)).toEqual(['Beto']);
    expect(await usuarios.aprobadoresDe('EMP-009')).toEqual([]);
    const lista = await usuarios.listarUsuarios();
    expect(lista.find((u) => u.nombre === 'Ana')?.membresias).toEqual([
      { empresa_id: 'EMP-001', rol: 'APROBADOR' }, { empresa_id: 'EMP-001', rol: 'SOLICITANTE' },
    ]);
  });

  it('un chat de Telegram o un teléfono solo pueden pertenecer a un usuario', async () => {
    const { usuarios } = await conEmpresas();
    await usuarios.crearUsuario({ nombre: 'Ana', rut: null, email: null, telegram_chat_id: '42', whatsapp_phone: null });
    await expect(usuarios.crearUsuario({ nombre: 'Otra', rut: null, email: null, telegram_chat_id: '42', whatsapp_phone: null })).rejects.toThrow();
  });

  it('una membresía exige que la empresa exista y un rol conocido', async () => {
    const { usuarios } = await conEmpresas();
    const ana = await usuarios.crearUsuario({ nombre: 'Ana', rut: null, email: null, telegram_chat_id: '42', whatsapp_phone: null });
    await expect(usuarios.agregarMembresia(ana.id, 'EMP-404', 'APROBADOR')).rejects.toThrow();
    await expect(usuarios.agregarMembresia(ana.id, 'EMP-001', 'JEFE' as never)).rejects.toThrow();
  });

  // Un aprobador desactivado sigue "configurado": la empresa no vuelve al
  // camino legado (eso dejaría aprobar con el enlace del operador).
  it('un usuario desactivado sigue listado como aprobador, pero inactivo', async () => {
    const { usuarios } = await conEmpresas();
    const ana = await usuarios.crearUsuario({ nombre: 'Ana', rut: null, email: null, telegram_chat_id: '42', whatsapp_phone: null });
    await usuarios.agregarMembresia(ana.id, 'EMP-001', 'APROBADOR');
    await usuarios.desactivar(ana.id);
    expect(await usuarios.aprobadoresDe('EMP-001')).toMatchObject([{ id: ana.id, activo: false }]);
  });

  it('crearUsuario devuelve la fila que insertó aunque haya homónimos (INSERT … RETURNING)', async () => {
    const { usuarios } = await conEmpresas();
    const a = await usuarios.crearUsuario({ nombre: 'Ana', rut: null, email: null, telegram_chat_id: '111', whatsapp_phone: null });
    const b = await usuarios.crearUsuario({ nombre: 'Ana', rut: null, email: null, telegram_chat_id: '222', whatsapp_phone: null });
    expect(a.telegram_chat_id).toBe('111');
    expect(b.telegram_chat_id).toBe('222');
    expect(b.id).toBe(a.id + 1);
  });
});
