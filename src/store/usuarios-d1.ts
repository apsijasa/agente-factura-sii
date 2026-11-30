// src/store/usuarios-d1.ts
// Usuarios de la plataforma (quienes piden y aprueban facturas) y sus
// membresías por empresa, en D1 vía el Worker. Solo existe en modo Cloudflare.
import { z } from 'zod';
import type { ApiCloudflare } from './api-cloudflare.js';

export type RolMembresia = 'SOLICITANTE' | 'APROBADOR';
export const ROLES_MEMBRESIA: readonly RolMembresia[] = ['SOLICITANTE', 'APROBADOR'];

export interface Usuario {
  id: number;
  nombre: string;
  rut: string | null;
  email: string | null;
  telegram_chat_id: string | null;
  whatsapp_phone: string | null;
  activo: boolean;
}

export interface Membresia {
  empresa_id: string;
  rol: RolMembresia;
}

export interface RepoUsuarios {
  /** Aprobadores configurados de la empresa (activos e inactivos); el enlace va a los activos. */
  aprobadoresDe(empresaId: string): Promise<Usuario[]>;
  crearUsuario(datos: Omit<Usuario, 'id' | 'activo'>): Promise<Usuario>;
  agregarMembresia(usuarioId: number, empresaId: string, rol: RolMembresia): Promise<void>;
  listarUsuarios(): Promise<(Usuario & { membresias: Membresia[] })[]>;
  desactivar(usuarioId: number): Promise<void>;
}

const filaUsuario = z.object({
  id: z.number().int(),
  nombre: z.string(),
  rut: z.string().nullable(),
  email: z.string().nullable(),
  telegram_chat_id: z.string().nullable(),
  whatsapp_phone: z.string().nullable(),
  activo: z.number().int().transform((n) => n !== 0),
});
const filaMembresia = z.object({ usuario_id: z.number().int(), empresa_id: z.string(), rol: z.enum(['SOLICITANTE', 'APROBADOR']) });

const COLUMNAS = 'id, nombre, rut, email, telegram_chat_id, whatsapp_phone, activo';

export class UsuariosD1 implements RepoUsuarios {
  constructor(private readonly api: ApiCloudflare) {}

  /** Todos los aprobadores configurados, activos o no: la regla legada depende de que no haya ninguno. */
  async aprobadoresDe(empresaId: string): Promise<Usuario[]> {
    const { results } = await this.api.query(
      `SELECT ${COLUMNAS.split(', ').map((c) => `u.${c}`).join(', ')} FROM usuarios u
       JOIN membresias m ON m.usuario_id = u.id
       WHERE m.empresa_id = ? AND m.rol = 'APROBADOR' ORDER BY u.id`,
      [empresaId],
    );
    return results.map((r) => filaUsuario.parse(r));
  }

  async crearUsuario(d: Omit<Usuario, 'id' | 'activo'>): Promise<Usuario> {
    // RETURNING devuelve LA fila insertada: un SELECT posterior podía traer la
    // de otra alta concurrente con el mismo nombre.
    const { results } = await this.api.query(
      `INSERT INTO usuarios (nombre, rut, email, telegram_chat_id, whatsapp_phone) VALUES (?, ?, ?, ?, ?) RETURNING ${COLUMNAS}`,
      [d.nombre, d.rut, d.email, d.telegram_chat_id, d.whatsapp_phone],
    );
    return filaUsuario.parse(results[0]);
  }

  async agregarMembresia(usuarioId: number, empresaId: string, rol: RolMembresia): Promise<void> {
    if (!ROLES_MEMBRESIA.includes(rol)) throw new Error(`rol desconocido: ${String(rol)}`);
    const { results } = await this.api.query('SELECT 1 AS x FROM empresas WHERE empresa_id = ?', [empresaId]);
    if (results.length === 0) throw new Error(`La empresa ${empresaId} no existe en D1`);
    await this.api.query(
      'INSERT OR IGNORE INTO membresias (usuario_id, empresa_id, rol) VALUES (?, ?, ?)',
      [usuarioId, empresaId, rol],
    );
  }

  async listarUsuarios(): Promise<(Usuario & { membresias: Membresia[] })[]> {
    const [usuarios, membresias] = await Promise.all([
      this.api.query(`SELECT ${COLUMNAS} FROM usuarios ORDER BY id`),
      this.api.query('SELECT usuario_id, empresa_id, rol FROM membresias ORDER BY usuario_id, empresa_id, rol'),
    ]);
    const porUsuario = new Map<number, Membresia[]>();
    for (const m of membresias.results.map((r) => filaMembresia.parse(r))) {
      porUsuario.set(m.usuario_id, [...(porUsuario.get(m.usuario_id) ?? []), { empresa_id: m.empresa_id, rol: m.rol }]);
    }
    return usuarios.results.map((r) => {
      const u = filaUsuario.parse(r);
      return { ...u, membresias: porUsuario.get(u.id) ?? [] };
    });
  }

  async desactivar(usuarioId: number): Promise<void> {
    await this.api.query('UPDATE usuarios SET activo = 0 WHERE id = ?', [usuarioId]);
  }
}
