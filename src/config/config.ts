// src/config/config.ts
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { esRutValido } from '../domain/rut.js';
import { esEmpresaIdValido } from '../domain/validacion.js';

export const esquemaConfig = z.object({
  tenantId: z.string().min(1),
  clientId: z.string().min(1),
  buzonPrincipal: z.string().email(),
  driveId: z.string().min(1),
  itemId: z.string().min(1),
  // Opcional y, si viene, relativa a la raíz del proyecto. Ver `resolverRutas`.
  rutaRaizClientes: z.string().min(1).optional(),
  rutaDatos: z.string().min(1).default('.data'),
  timeoutSiiMs: z.number().int().positive().default(120000),
  timeoutAprobacionMs: z.number().int().positive().default(300000),
  modoPredeterminado: z.literal('simulation'),
  // RUT de la persona natural (dueño/rep. legal) con el que se inicia sesión en
  // el SII. Si está presente, el agente completa el login con la clave del
  // llavero; si falta, el login es manual en la ventana visible.
  rutOperador: z
    .string()
    .refine((v) => esRutValido(v), 'rutOperador debe ser un RUT válido')
    .optional(),
  emisores: z
    .record(
      z.object({
        tipoVenta: z.string().min(1),
        tipoCompra: z.string().min(1),
        // El formulario del SII exige la ciudad del emisor y no siempre la
        // precarga desde el padrón; se completa desde aquí si falta.
        ciudadEmisor: z.string().optional(),
      }),
    )
    .refine((e) => Object.keys(e).length > 0, 'Debe configurarse al menos un emisor')
    .refine((e) => Object.keys(e).every(esEmpresaIdValido), 'Las claves de emisores deben ser empresa_id válidos (letras, números, guion y guion bajo)'),
});

type ConfigArchivo = z.output<typeof esquemaConfig>;
export type Config = ConfigArchivo & { rutaRaizClientes: string };

/**
 * `setup` grababa aquí la ruta **absoluta** del repo. Mover la carpeta del
 * proyecto dejaba esa ruta apuntando a un lugar inexistente y todos los
 * comandos locales morían en el preflight, sin que nada hubiera cambiado.
 * Ahora se resuelve en cada carga contra la raíz del proyecto: ausente o
 * relativa apunta a `<raíz>/cliente`, y una absoluta ya configurada se
 * respeta tal cual.
 */
function resolverRutas(config: ConfigArchivo, raizProyecto: string): Config {
  return {
    ...config,
    rutaRaizClientes: resolve(raizProyecto, config.rutaRaizClientes ?? 'cliente'),
  };
}

export async function cargarConfig(raizProyecto: string): Promise<Config> {
  // Modo nube (GitHub Actions): la configuración completa llega por entorno
  // como secreto del repositorio, sin archivo en disco.
  const desdeEntorno = process.env.AGENTE_CONFIG_JSON;
  if (desdeEntorno) {
    return resolverRutas(esquemaConfig.parse(JSON.parse(desdeEntorno)), raizProyecto);
  }
  const ruta = join(raizProyecto, '.data', 'config.json');
  let crudo: string;
  try {
    crudo = await readFile(ruta, 'utf8');
  } catch {
    throw new Error(`No existe ${ruta}. Ejecute: pnpm agent setup`);
  }
  return resolverRutas(esquemaConfig.parse(JSON.parse(crudo)), raizProyecto);
}
