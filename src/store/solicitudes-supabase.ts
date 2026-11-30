// src/store/solicitudes-supabase.ts
// Solicitudes de factura puntual (Telegram) persistidas en Supabase por la
// Edge Function telegram-webhook. Solo existen en modo nube.
import type { SupabaseClient } from '@supabase/supabase-js';

export interface SolicitudFactura {
  id: number;
  chat_id: string;
  texto: string;
  /** Empresa emisora para la que se pide; null cuando el canal aún no la asocia. */
  empresa_id: string | null;
  /** Por dónde llegó (telegram, whatsapp, web): decide por dónde se responde. */
  canal: string;
}

export interface RepoSolicitudes {
  pendientes(): Promise<SolicitudFactura[]>;
  marcarProcesada(id: number, facturaId: string): Promise<void>;
  marcarRechazada(id: number, error: string): Promise<void>;
}

export class SolicitudesSupabase implements RepoSolicitudes {
  constructor(private readonly sb: SupabaseClient) {}

  private lanzar(operacion: string, error: { message: string }): never {
    throw new Error(`Supabase solicitudes ${operacion}: ${error.message}`);
  }

  async pendientes(): Promise<SolicitudFactura[]> {
    const { data, error } = await this.sb
      .from('solicitudes_facturas')
      .select('id, chat_id, texto')
      .eq('estado', 'NUEVA')
      .order('id');
    if (error) this.lanzar('pendientes', error);
    // Supabase (plan B) no tiene la columna empresa_id: una sola empresa.
    return ((data ?? []) as Omit<SolicitudFactura, 'empresa_id' | 'canal'>[]).map((s) => ({ ...s, empresa_id: null, canal: 'telegram' }));
  }

  async marcarProcesada(id: number, facturaId: string): Promise<void> {
    const { error } = await this.sb
      .from('solicitudes_facturas')
      .update({ estado: 'PROCESADA', factura_id: facturaId, procesado_en: new Date().toISOString() })
      .eq('id', id);
    if (error) this.lanzar('marcarProcesada', error);
  }

  async marcarRechazada(id: number, mensaje: string): Promise<void> {
    const { error } = await this.sb
      .from('solicitudes_facturas')
      .update({ estado: 'RECHAZADA', error: mensaje, procesado_en: new Date().toISOString() })
      .eq('id', id);
    if (error) this.lanzar('marcarRechazada', error);
  }
}
