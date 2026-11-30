// src/services/notificador.ts
import type { IGraphClient } from '../adapters/graph/graph-client.js';

/** A quién llega un mensaje: lo que el usuario tenga configurado. */
export interface Destino {
  telegram: string | null;
  whatsapp: string | null;
  email: string | null;
}

/**
 * Canal de notificación. `enviar` va al canal global del operador de CTA;
 * `enviarA` lleva un mensaje a un usuario concreto (multi-emisor: cada
 * aprobador recibe su enlace por su canal).
 */
export interface CanalNotificacion {
  enviar(mensaje: string): Promise<void>;
  enviarA?(destino: Destino, mensaje: string): Promise<void>;
}

export interface ConfigWhatsApp {
  token: string;
  phoneId: string;
  para: string;
}

const WHATSAPP_API = 'https://graph.facebook.com/v20.0';

export class NotificadorWhatsApp implements CanalNotificacion {
  constructor(
    private readonly cfg: ConfigWhatsApp,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async enviar(mensaje: string): Promise<void> {
    await this.enviarAlNumero(this.cfg.para, mensaje);
  }

  async enviarAlNumero(numero: string, mensaje: string): Promise<void> {
    const respuesta = await this.fetchFn(`${WHATSAPP_API}/${this.cfg.phoneId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: numero,
        type: 'text',
        text: { body: mensaje },
      }),
    });
    if (!respuesta.ok) {
      const detalle = await respuesta.text();
      // El detalle de Meta no incluye el token; se recorta por si acaso.
      throw new Error(`WhatsApp Cloud API respondió ${respuesta.status}: ${detalle.slice(0, 200)}`);
    }
  }
}

export interface ConfigTelegram {
  token: string;
  chatId: string;
}

const TELEGRAM_API = 'https://api.telegram.org';

export class NotificadorTelegram implements CanalNotificacion {
  constructor(
    private readonly cfg: ConfigTelegram,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async enviar(mensaje: string): Promise<void> {
    await this.enviarAlChat(this.cfg.chatId, mensaje);
  }

  async enviarAlChat(chatId: string, mensaje: string): Promise<void> {
    const respuesta = await this.fetchFn(`${TELEGRAM_API}/bot${this.cfg.token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: mensaje,
        // Sin vista previa del enlace: el resumen de la factura es lo importante.
        link_preview_options: { is_disabled: true },
      }),
    });
    if (!respuesta.ok) {
      const detalle = await respuesta.text();
      // Jamás incluir la URL en el error: contiene el token del bot.
      throw new Error(`Telegram Bot API respondió ${respuesta.status}: ${detalle.slice(0, 200)}`);
    }
  }
}

export class NotificadorCorreo implements CanalNotificacion {
  constructor(
    private readonly graph: IGraphClient,
    private readonly buzonPrincipal: string,
  ) {}

  async enviar(mensaje: string): Promise<void> {
    await this.enviarAlCorreo(this.buzonPrincipal, mensaje);
  }

  async enviarAlCorreo(correo: string, mensaje: string): Promise<void> {
    await this.graph.solicitar('POST', `/users/${this.buzonPrincipal}/sendMail`, {
      message: {
        subject: 'Factura pendiente de aprobación — agente SII',
        body: { contentType: 'Text', content: mensaje },
        toRecipients: [{ emailAddress: { address: correo } }],
      },
      saveToSentItems: false,
    });
  }
}

/**
 * Canal global (el del operador) más envío por usuario: Telegram si el usuario
 * tiene chat y hay bot, WhatsApp si tiene teléfono y hay Cloud API, correo si
 * tiene dirección. Sin ninguna combinación posible, lanza: un aprobador al que
 * no se le puede escribir no puede aprobar, y eso tiene que verse.
 */
export class NotificadorCompuesto implements CanalNotificacion {
  constructor(
    /** Canal del operador: Telegram, WhatsApp o correo, en ese orden de preferencia. */
    readonly principal: CanalNotificacion,
    private readonly telegram: NotificadorTelegram | null,
    private readonly whatsapp: NotificadorWhatsApp | null,
    private readonly correo: NotificadorCorreo,
  ) {}

  enviar(mensaje: string): Promise<void> {
    return this.principal.enviar(mensaje);
  }

  async enviarA(destino: Destino, mensaje: string): Promise<void> {
    if (destino.telegram && this.telegram) return this.telegram.enviarAlChat(destino.telegram, mensaje);
    if (destino.whatsapp && this.whatsapp) return this.whatsapp.enviarAlNumero(destino.whatsapp, mensaje);
    if (destino.email) return this.correo.enviarAlCorreo(destino.email, mensaje);
    throw new Error('Sin canal para este usuario: no tiene chat/teléfono/correo utilizable con lo configurado');
  }
}

/**
 * Prioridad de canales: Telegram (el más simple de configurar), luego
 * WhatsApp, y si no hay ninguno, correo al buzón principal — siempre existe
 * un canal disponible.
 */
export function crearNotificador(
  env: Record<string, string | undefined>,
  graph: IGraphClient,
  buzonPrincipal: string,
  fetchFn: typeof fetch = fetch,
): NotificadorCompuesto {
  const { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, WHATSAPP_TOKEN, WHATSAPP_PHONE_ID, WHATSAPP_TO } = env;
  const correo = new NotificadorCorreo(graph, buzonPrincipal);
  // Para enviar por usuario basta el bot (el chat lo pone el destino); el chat
  // global solo hace falta para el canal del operador.
  const telegram = TELEGRAM_BOT_TOKEN ? new NotificadorTelegram({ token: TELEGRAM_BOT_TOKEN, chatId: TELEGRAM_CHAT_ID ?? '' }, fetchFn) : null;
  const whatsapp = WHATSAPP_TOKEN && WHATSAPP_PHONE_ID
    ? new NotificadorWhatsApp({ token: WHATSAPP_TOKEN, phoneId: WHATSAPP_PHONE_ID, para: WHATSAPP_TO ?? '' }, fetchFn)
    : null;
  const principal: CanalNotificacion =
    telegram && TELEGRAM_CHAT_ID ? telegram : whatsapp && WHATSAPP_TO ? whatsapp : correo;
  return new NotificadorCompuesto(principal, telegram, whatsapp, correo);
}
