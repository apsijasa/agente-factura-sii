// src/store/solicitudes-cloudflare.ts
// Solicitudes de factura puntual (Telegram) persistidas en D1 por el Worker
// (/telegram-webhook). Solo existen en modo nube.
import type { ApiCloudflare } from './api-cloudflare.js';
import type { RepoSolicitudes, SolicitudFactura } from './solicitudes-supabase.js';

export class SolicitudesCloudflare implements RepoSolicitudes {
  constructor(private readonly api: ApiCloudflare) {}

  async pendientes(): Promise<SolicitudFactura[]> {
    const { results } = await this.api.consulta<SolicitudFactura>('solicitudes_nuevas');
    return results;
  }

  async marcarProcesada(id: number, facturaId: string): Promise<void> {
    await this.api.consulta('solicitud_procesada', [facturaId, new Date().toISOString(), id]);
  }

  async marcarRechazada(id: number, mensaje: string): Promise<void> {
    await this.api.consulta('solicitud_rechazada', [mensaje, new Date().toISOString(), id]);
  }
}
