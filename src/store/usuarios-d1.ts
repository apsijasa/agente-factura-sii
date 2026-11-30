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

export class UsuariosD1 implements RepoUsuarios {
  constructor(private readonly api: ApiCloudflare) {}

  /** Todos los aprobadores configurados, activos o no: la regla legada depende de que no haya ninguno. */
  async aprobadoresDe(empresaId: string): Promise<Usuario[]> {
    const { results } = await this.api.consulta('aprobadores_de_empresa', [empresaId]);
    return results.map((r) => filaUsuario.parse(r));
  }

  async crearUsuario(d: Omit<Usuario, 'id' | 'activo'>): Promise<Usuario> {
    // RETURNING devuelve LA fila insertada: un SELECT posterior podía traer la
    // de otra alta concurrente con el mismo nombre.
    const { results } = await this.api.consulta('crear_usuario', [d.nombre, d.rut, d.email, d.telegram_chat_id, d.whatsapp_phone]);
    return filaUsuario.parse(results[0]);
  }

  async agregarMembresia(usuarioId: number, empresaId: string, rol: RolMembresia): Promise<void> {
    if (!ROLES_MEMBRESIA.includes(rol)) throw new Error(`rol desconocido: ${String(rol)}`);
    const { results } = await this.api.consulta('empresa_existe', [empresaId]);
    if (results.length === 0) throw new Error(`La empresa ${empresaId} no existe en D1`);
    await this.api.consulta('agregar_membresia', [usuarioId, empresaId, rol]);
  }

  async listarUsuarios(): Promise<(Usuario & { membresias: Membresia[] })[]> {
    const [usuarios, membresias] = await Promise.all([
      this.api.consulta('usuarios'),
      this.api.consulta('membresias'),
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
    await this.api.consulta('desactivar_usuario', [usuarioId]);
  }
}
