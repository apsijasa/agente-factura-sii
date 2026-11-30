// src/cli/comandos-usuarios.ts
// Alta de usuarios de la plataforma y de sus membresías por empresa. Es la
// puerta de entrada de los clientes de CTA mientras no exista el panel.
import { esRutValido, normalizarRut } from '../domain/rut.js';
import { esCorreoValido } from '../domain/validacion.js';
import { ROLES_MEMBRESIA, type RepoUsuarios, type RolMembresia, type Usuario } from '../store/usuarios-d1.js';
import { logger } from '../services/logger.js';

export interface DatosUsuarioNuevo {
  nombre: string;
  rut?: string;
  email?: string;
  telegram?: string;
  whatsapp?: string;
}

/** Teléfono en formato internacional sin "+" ni espacios (como lo entrega la Cloud API de Meta). */
export function normalizarTelefono(valor: string): string {
  const digitos = valor.replace(/\D/g, '');
  if (digitos.length < 8 || digitos.length > 15) throw new Error(`Teléfono inválido: "${valor}" (use formato internacional, ej. +56 9 1111 2222)`);
  return digitos;
}

export async function ejecutarUsuarioNuevo(repo: RepoUsuarios, d: DatosUsuarioNuevo): Promise<Usuario> {
  const nombre = d.nombre.trim();
  if (nombre.length < 2) throw new Error('El nombre es obligatorio');
  const email = d.email?.trim().toLowerCase() || null;
  if (email && !esCorreoValido(email)) throw new Error(`Correo inválido: "${email}"`);
  const rut = d.rut ? normalizarRut(d.rut) : null;
  if (d.rut && (!rut || !esRutValido(rut))) throw new Error(`RUT inválido: "${d.rut}"`);
  const telegram = d.telegram?.trim() || null;
  if (telegram && !/^-?\d+$/.test(telegram)) throw new Error(`El chat de Telegram es numérico: "${telegram}"`);
  const whatsapp = d.whatsapp ? normalizarTelefono(d.whatsapp) : null;
  if (!telegram && !whatsapp && !email) {
    throw new Error('El usuario necesita al menos un canal para recibir enlaces: --telegram, --whatsapp o --email');
  }
  const usuario = await repo.crearUsuario({ nombre, rut, email, telegram_chat_id: telegram, whatsapp_phone: whatsapp });
  logger.info({ usuarioId: usuario.id }, 'usuario creado');
  return usuario;
}

export interface DatosMembresia {
  usuarioId: number;
  empresaId: string;
  roles: string[];
}

export async function ejecutarMembresia(repo: RepoUsuarios, d: DatosMembresia): Promise<void> {
  const roles = d.roles.map((r) => r.trim().toUpperCase());
  const invalidos = roles.filter((r) => !ROLES_MEMBRESIA.includes(r as RolMembresia));
  if (invalidos.length > 0) throw new Error(`rol inválido: ${invalidos.join(', ')} (válidos: ${ROLES_MEMBRESIA.join(', ')})`);
  const existe = (await repo.listarUsuarios()).some((u) => u.id === d.usuarioId);
  if (!existe) throw new Error(`No existe el usuario ${d.usuarioId}; vea \`usuarios\``);
  for (const rol of roles) await repo.agregarMembresia(d.usuarioId, d.empresaId, rol as RolMembresia);
  logger.info({ usuarioId: d.usuarioId, empresaId: d.empresaId, roles }, 'membresía agregada');
}
