// src/services/storage.ts
import { access, mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { esEmpresaIdValido } from '../domain/validacion.js';

/** Un empresa_id que no sirva de carpeta se rechaza; sanearlo mezclaría empresas. */
export function carpetaDeEmpresa(empresaId: string): string {
  if (!esEmpresaIdValido(empresaId)) {
    throw new Error(`empresa_id inválido para rutas: "${empresaId}" (solo letras, números, guion y guion bajo)`);
  }
  return empresaId;
}

export function sanitizarNombreCarpeta(nombre: string): string {
  const limpio = nombre
    .replace(/[/\\\0-\x1f]/g, '')
    .replace(/\.+/g, (m, offset: number) => (offset === 0 ? '' : m))
    .replace(/^\.+|\.+$/g, '')
    .trim();
  if (limpio.length === 0) throw new Error(`nombre_carpeta inválido tras sanear: "${nombre}"`);
  return limpio;
}

export function rutaFactura(
  raiz: string,
  empresaId: string,
  nombreCarpeta: string,
  fechaEmision: string,
  folio: string,
  cliente: string,
): string {
  // Una carpeta por emisor: dos empresas pueden tener un cliente con el mismo nombre.
  const empresa = carpetaDeEmpresa(empresaId);
  const carpeta = sanitizarNombreCarpeta(nombreCarpeta);
  if (!/^[A-Za-z0-9-]+$/.test(folio)) {
    throw new Error(`folio inválido: "${folio}" (solo se permite [A-Za-z0-9-])`);
  }
  const [anio, mes] = [fechaEmision.slice(0, 4), fechaEmision.slice(5, 7)];
  const periodo = `${anio}-${mes}`;
  const nombre = `Factura_${folio}_${sanitizarNombreCarpeta(cliente)}_${periodo}.pdf`;
  const ruta = resolve(join(raiz, empresa, carpeta, anio, mes, nombre));
  const raizResuelta = resolve(raiz);
  if (!ruta.startsWith(raizResuelta + sep)) {
    throw new Error(`Ruta fuera de la raíz autorizada: ${ruta}`);
  }
  return ruta;
}

export async function guardarPdf(destino: string, datos: Buffer): Promise<void> {
  if (datos.length === 0) throw new Error('El PDF descargado está vacío');
  if (!datos.subarray(0, 5).toString('latin1').startsWith('%PDF')) {
    throw new Error('El contenido descargado no es un PDF');
  }
  await mkdir(dirname(destino), { recursive: true });
  // rename() reemplaza en silencio: un folio confirmado jamás se sobrescribe.
  if (await access(destino).then(() => true, () => false)) {
    throw new Error(`El PDF ya existe y no se sobrescribe: ${destino}`);
  }
  const temporal = `${destino}.tmp-${process.pid}`;
  try {
    await writeFile(temporal, datos);
    const info = await stat(temporal);
    if (info.size !== datos.length || info.size === 0) {
      throw new Error('Verificación de tamaño del PDF falló');
    }
    await rename(temporal, destino);
  } catch (error) {
    // No dejar temporales huérfanos; el error de limpieza se ignora a propósito.
    await unlink(temporal).catch(() => undefined);
    throw error;
  }
}
