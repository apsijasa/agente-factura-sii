// src/adapters/sii/sii-adapter.ts
import { chromium, type Browser, type Page } from 'playwright';
import { compararTotales, extraerFolio, extraerRutEmisor, type TotalesSii } from './parse.js';
import { SELECTORES } from './selectores.js';
import { VigilanteFolio } from './vigilante-folio.js';
import { conReintentoDeRed } from './reintento-red.js';
import { logger } from '../../services/logger.js';
import type { InvoicePayload } from '../../domain/tipos.js';

/**
 * Una ventana emergente recién abierta suele estar en blanco: hay que esperar
 * su primera carga antes de buscar el folio en ella.
 */
async function mirarVentanaNueva(p: Page, vigilante: VigilanteFolio): Promise<void> {
  if (vigilante.observar({ url: p.url() })) return;
  await p.waitForLoadState('domcontentloaded').catch(() => undefined);
  const [texto, html] = await Promise.all([
    p.innerText('body').catch(() => ''),
    p.content().catch(() => ''),
  ]);
  vigilante.observar({ url: p.url(), texto, html });
}

export interface ResultadoPreview {
  totales: TotalesSii;
  coinciden: boolean;
  diferencias: string[];
}

export interface ResultadoEmision {
  folio: string;
  pdf: Buffer;
}

/**
 * La emisión fue CONFIRMADA por el SII (hay folio), pero falló la descarga
 * del PDF. Quien lo capture debe persistir el folio y tratar la descarga
 * como reintentable; NUNCA debe tratarse como emisión incierta.
 */
export class EmisionConfirmadaSinPdfError extends Error {
  constructor(
    readonly folio: string,
    detalle: string,
  ) {
    super(`Emisión CONFIRMADA con folio ${folio}, pero falló la descarga del PDF: ${detalle}`);
  }
}

export interface ISiiAdapter {
  abrirYPreparar(payload: InvoicePayload): Promise<void>;
  extraerPreview(payload: InvoicePayload): Promise<ResultadoPreview>;
  emitirUnaVez(): Promise<ResultadoEmision>;
  consultarDocumentosEmitidos(rutReceptor: string, fecha: string): Promise<string | null>;
  cerrar(): Promise<void>;
}

export class SiiAdapterPlaywright implements ISiiAdapter {
  private navegador: Browser | null = null;
  private pagina: Page | null = null;
  private ultimoDialogo: string | null = null;
  // Empresa de la factura en curso: separa la evidencia por emisor.
  private empresaActual = 'sin-empresa';
  // Folio visto pasar en cualquier navegación (el portal puede cerrar la
  // ventana solo, inmediatamente después de confirmar).
  private readonly vigilante = new VigilanteFolio();

  constructor(
    private readonly opciones: {
      dirEvidencia: string; // .data/evidence (dentro, una carpeta por empresa_id)
      timeoutMs: number;
      // Auto-login: RUT de la persona natural + lector de la clave del llavero.
      // La clave se obtiene al momento de usarla y nunca se registra en logs.
      rutOperador?: string;
      leerSecreto?: () => Promise<string>;
      // Clave de firma del documento (llavero); si falta, firma el operador.
      leerClaveFirma?: () => Promise<string>;
      // Nube: sin pantalla no hay operador mirando; el navegador corre headless
      // y cualquier verificación extraordinaria (captcha/MFA) hace fallar el
      // comando de forma segura (REQUIERE_REVISION), jamás se evade.
      headless?: boolean;
    },
  ) {}

  private async paginaActiva(): Promise<Page> {
    if (this.pagina) {
      // No se relanza en silencio: una sesión nueva perdería el estado del
      // formulario y la autenticación del operador sin que nadie lo note.
      if (this.pagina.isClosed() || !this.navegador?.isConnected()) {
        throw new Error('el navegador del SII fue cerrado; reinicie el comando');
      }
      return this.pagina;
    }
    // Navegador VISIBLE: el operador humano completa credencial/certificado/MFA.
    // El agente NUNCA evade CAPTCHA ni MFA (diseño §3.5).
    this.navegador = await chromium.launch({ headless: this.opciones.headless ?? false });
    const contexto = await this.navegador.newContext();
    this.pagina = await contexto.newPage();
    this.pagina.setDefaultTimeout(this.opciones.timeoutMs);
    // El portal usa alert() para reportar errores de validación; capturamos el
    // mensaje para incluirlo en la evidencia y aceptamos para no bloquear.
    this.pagina.on('dialog', (dialogo) => {
      this.ultimoDialogo = dialogo.message();
      void dialogo.accept().catch(() => undefined);
    });
    // Vigilancia por evento del folio en TODAS las páginas del contexto: la
    // confirmación puede vivir menos que un sondeo periódico, así que se mira
    // en cada navegación y en cada ventana nueva, no cada N segundos.
    const vigilar = (p: Page) => {
      const mirar = async () => {
        if (this.vigilante.capturado) return;
        if (this.vigilante.observar({ url: p.url() })) return;
        const [texto, html] = await Promise.all([
          p.innerText('body').catch(() => ''),
          p.content().catch(() => ''),
        ]);
        this.vigilante.observar({ texto, html });
      };
      p.on('framenavigated', () => void mirar());
      p.on('domcontentloaded', () => void mirar());
      p.on('load', () => void mirar());
    };
    vigilar(this.pagina);
    contexto.on('page', (p) => {
      vigilar(p);
      void mirarVentanaNueva(p, this.vigilante);
    });
    return this.pagina;
  }

  /**
   * Cierra las ventanas que dejó la factura anterior. En un lote todas las
   * facturas comparten el navegador, y el portal va dejando emergentes atrás:
   * el 2026-08-25 se acumularon seis en blanco. Sin esta limpieza la búsqueda
   * del folio recorre ventanas muertas de emisiones ya cerradas.
   */
  private async cerrarVentanasDeLaFacturaAnterior(): Promise<void> {
    const principal = this.pagina;
    if (!principal) return;
    for (const abierta of principal.context().pages()) {
      if (abierta !== principal && !abierta.isClosed()) {
        await abierta.close().catch(() => undefined);
      }
    }
  }

  /**
   * Login → selección de empresa → formulario. Solo navegación: no escribe
   * nada, por eso se puede repetir entera si el portal corta la conexión.
   */
  private async navegarAlFormulario(pagina: Page, payload: InvoicePayload): Promise<void> {
    await pagina.goto(SELECTORES.urlEmisionFactura);
    // El SII redirige primero al login (zeus*.sii.cl/AUT2000). La página de login
    // también tiene un campo "RUT", así que el agente NO debe tocar nada hasta que
    // el operador termine de autenticarse y salga del dominio de autenticación.
    if (/AUT2000|IngresoRutClave/i.test(pagina.url())) {
      await this.intentarAutoLogin(pagina);
      await pagina.waitForURL((url) => !/AUT2000|IngresoRutClave/i.test(url.toString()), {
        timeout: this.opciones.timeoutMs,
      });
    }
    // Pasar SIEMPRE por la selección de empresa (diseño §5: seleccionar el
    // emisor explícitamente). Nunca confiar en la empresa por defecto de la
    // sesión: el operador representa a varias. Si el portal manda directo al
    // formulario, se vuelve al selector; si aun así no lo muestra, la
    // verificación del RUT emisor en el formulario es la que decide.
    if (!/mipeSelEmpresa/i.test(pagina.url())) {
      await pagina.goto(SELECTORES.urlEmisionFactura);
    }
    if (/mipeSelEmpresa/i.test(pagina.url())) {
      await this.intentarSeleccionEmpresa(pagina, payload.rut_emisor);
      await pagina.waitForURL((url) => !/mipeSelEmpresa/i.test(url.toString()), {
        timeout: this.opciones.timeoutMs,
      });
    }
    // Si tras elegir empresa el portal deja en un menú, ir directo al formulario.
    if (!/mipeGenFacEx/i.test(pagina.url())) {
      await pagina.goto(SELECTORES.urlFormularioFactura);
    }
  }

  async abrirYPreparar(payload: InvoicePayload): Promise<void> {
    this.empresaActual = payload.empresa_id;
    const pagina = await this.paginaActiva();
    await this.cerrarVentanasDeLaFacturaAnterior();
    // El 26-10-2026 el portal cortó la conexión dos veces en mipeSelEmpresa.cgi
    // (net::ERR_CONNECTION_RESET) y hubo que repetir el ciclo entero a mano.
    // Reintentar aquí es seguro: aún no se escribió nada ni se firmó.
    await conReintentoDeRed(() => this.navegarAlFormulario(pagina, payload), {
      intentos: 3,
      esperaMs: 5_000,
      avisar: (mensaje) => logger.warn(mensaje),
    });
    // Autenticado: ahora sí esperar el formulario de emisión y llenarlo.
    // Ante CUALQUIER problema se guarda evidencia local (captura + HTML) en
    // .data/evidence (fuera de Git) para calibrar selectores contra el portal real.
    try {
      await pagina.locator(SELECTORES.campoRutReceptor.id).waitFor({ timeout: this.opciones.timeoutMs });
      await this.guardarEvidencia(pagina, 'formulario-emision');

      // Verificación dura del emisor: el formulario debe pertenecer a la
      // empresa del payload. Si no coincide, detenerse sin escribir nada.
      const normalizar = (v: string) => v.toUpperCase().replace(/\s+/g, ' ').trim();
      const emisorEnFormulario = normalizar(
        await pagina.locator(SELECTORES.emisorRazonSocial).inputValue(),
      );
      const emisorEsperado = normalizar(payload.razon_social_emisor);
      if (!emisorEnFormulario.includes(emisorEsperado) && !emisorEsperado.includes(emisorEnFormulario)) {
        throw new Error(
          `El formulario pertenece a otra empresa ("${emisorEnFormulario}"), ` +
            `se esperaba "${emisorEsperado}". Verifique la selección de empresa.`,
        );
      }
      // La razón social por inclusión no distingue "ATLAS" de "ATLAS SPA": el
      // RUT del encabezado sí. Sin encabezado no se emite: con varios emisores
      // no hay otra forma de saber de quién es el formulario.
      const rutEnFormulario = extraerRutEmisor(await pagina.innerText('body').catch(() => ''));
      if (rutEnFormulario !== payload.rut_emisor) {
        throw new Error(
          `El RUT del emisor en el formulario (${rutEnFormulario ?? 'no visible'}) no es el de la empresa ` +
            `${payload.empresa_id} (${payload.rut_emisor}). Verifique la selección de empresa.`,
        );
      }

      // RUT receptor en cuerpo + DV; el blur dispara la búsqueda de datos del
      // receptor en el padrón del SII (razón social, giro, dirección).
      const [cuerpoRut, dvRut] = payload.rut_cliente.split('-') as [string, string];
      await pagina.locator(SELECTORES.campoRutReceptor.id).fill(cuerpoRut);
      await pagina.locator(SELECTORES.campoDvReceptor.id).fill(dvRut);
      await pagina.locator(SELECTORES.campoDvReceptor.id).blur();
      await pagina.waitForTimeout(2000);
      // Si el padrón no completó los datos del receptor, usar los del libro.
      // Si el portal los exige y tampoco están en el libro, la validación del
      // SII lo alertará y la factura quedará en revisión (diseño §4).
      const completarSiVacio = async (selector: string, valor: string): Promise<void> => {
        const actual = await pagina.locator(selector).inputValue();
        if (actual.trim() === '' && valor.trim() !== '') {
          await pagina.locator(selector).fill(valor);
        }
      };
      await completarSiVacio(SELECTORES.campoRazonSocialReceptor, payload.razon_social_cliente);
      await completarSiVacio(SELECTORES.campoGiroReceptor, payload.giro_cliente);
      await completarSiVacio(SELECTORES.campoDireccionReceptor, payload.direccion_cliente);
      await completarSiVacio(SELECTORES.campoComunaReceptor, payload.comuna_cliente);
      await completarSiVacio(SELECTORES.campoCiudadReceptor, payload.ciudad_cliente);
      // Ciudad del emisor: el padrón suele dejarla vacía y el SII la exige.
      if (payload.ciudad_emisor) {
        await completarSiVacio(SELECTORES.campoCiudadOrigen, payload.ciudad_emisor);
      }

      await pagina.locator(SELECTORES.campoFechaEmision).fill(payload.fecha_emision);
      await pagina.locator(SELECTORES.tipoVenta).selectOption({ label: payload.tipo_venta });
      await pagina.locator(SELECTORES.tipoCompra).selectOption({ label: payload.tipo_compra });
      const etiquetaFormaPago = SELECTORES.formaPagoEtiquetas[payload.forma_pago];
      if (!etiquetaFormaPago) throw new Error(`forma_pago sin etiqueta SII: ${payload.forma_pago}`);
      await pagina.locator(SELECTORES.formaPago).selectOption({ label: etiquetaFormaPago });

      for (const [i, linea] of payload.lineas.entries()) {
        if (i > 0) await pagina.locator(SELECTORES.botonAgregarLinea).click();
        await pagina.locator(SELECTORES.lineaNombre(i)).fill(linea.descripcion);
        await pagina.locator(SELECTORES.lineaCantidad(i)).fill(String(linea.cantidad));
        await pagina.locator(SELECTORES.lineaPrecio(i)).fill(String(linea.precio_unitario_clp));
      }
      // El total se recalcula con eventos de teclado; forzar blur antes de validar.
      await pagina.locator(SELECTORES.lineaPrecio(payload.lineas.length - 1)).blur();
      await pagina.waitForTimeout(500);

      this.ultimoDialogo = null;
      await pagina.locator(SELECTORES.botonVistaPrevia).click();
      await pagina.waitForLoadState('networkidle');
      if (this.ultimoDialogo) {
        throw new Error(`El SII rechazó la validación del formulario: ${this.ultimoDialogo}`);
      }
    } catch (error) {
      const base = await this.guardarEvidencia(pagina, 'form-fallo');
      const dialogo = this.ultimoDialogo ? ` | Alerta del portal: ${this.ultimoDialogo}` : '';
      throw new Error(
        `Fallo al completar el formulario de emisión (url actual: ${pagina.url()}). ` +
          `Evidencia guardada en ${base}.png/.html — usarla para calibrar selectores.` +
          dialogo +
          ` Detalle: ${(error as Error).message.split('\n')[0]}`,
      );
    }
  }

  // Completa RUT y clave (del llavero) en la página de ingreso del SII y pulsa
  // Ingresar. NUNCA evade verificaciones adicionales: si el SII pide captcha o
  // segundo factor, el operador lo resuelve en la ventana visible. Si la página
  // no coincide con los selectores, cae al login manual con evidencia.
  private async intentarAutoLogin(pagina: Page): Promise<void> {
    const { rutOperador, leerSecreto } = this.opciones;
    if (!rutOperador || !leerSecreto) {
      console.log(
        'Inicie sesión en la ventana del SII (RUT y clave) y seleccione la empresa si el portal lo pide. El agente esperará…',
      );
      return;
    }
    try {
      await pagina.locator(SELECTORES.loginRut).waitFor({ timeout: 15000 });
      const clave = await leerSecreto();
      await pagina.locator(SELECTORES.loginRut).fill(rutOperador);
      await pagina.locator(SELECTORES.loginClave).fill(clave);
      await pagina.locator(SELECTORES.loginIngresar).click();
      console.log(
        'Credenciales enviadas al SII. Si el portal pide una verificación adicional, complétela en la ventana; el agente esperará…',
      );
    } catch {
      await this.guardarEvidencia(pagina, 'login-no-calibrado');
      console.log(
        'No se pudo completar el login automático (página de ingreso distinta a la esperada). ' +
          'Inicie sesión manualmente en la ventana del SII; el agente esperará…',
      );
    }
  }

  // Página "Firma de Documento Electronico": ingresa la clave de firma desde
  // el llavero y pulsa el botón de firma. Devuelve true si firmó. Nunca
  // registra la clave y ante cualquier diferencia cede el control al operador.
  private async intentarFirmaAutomatica(pagina: Page): Promise<boolean> {
    const { leerClaveFirma } = this.opciones;
    if (!leerClaveFirma) return false;
    try {
      await pagina.locator(SELECTORES.firmaClave).waitFor({ timeout: 15000 });
      const clave = await leerClaveFirma();
      await pagina.locator(SELECTORES.firmaClave).fill(clave);
      await pagina.locator(SELECTORES.firmaBoton).click();
      console.log('Documento firmado automáticamente; esperando la confirmación con el folio…');
      return true;
    } catch {
      return false;
    }
  }

  // Selecciona la empresa emisora en mipeSelEmpresa.cgi buscándola por su RUT
  // (con y sin puntos). Si la página no coincide con lo esperado, guarda
  // evidencia y cede el clic al operador.
  private async intentarSeleccionEmpresa(pagina: Page, rutEmisor: string): Promise<void> {
    await this.guardarEvidencia(pagina, 'seleccion-empresa');
    const [cuerpo, dv] = rutEmisor.split('-') as [string, string];
    const conPuntos = `${Number(cuerpo).toLocaleString('es-CL')}-${dv}`;
    const patron = new RegExp(`${conPuntos.replace(/\./g, '\\.?')}|${cuerpo}-?${dv}`, 'i');
    try {
      const opcion = pagina.locator('select option', { hasText: patron }).first();
      if ((await opcion.count()) > 0) {
        const valor = await opcion.getAttribute('value');
        const select = opcion.locator('xpath=ancestor::select[1]');
        if (valor !== null) await select.selectOption(valor);
      } else {
        await pagina.getByText(patron).first().click({ timeout: 10000 });
      }
      const botonContinuar = pagina
        .getByRole('button', { name: /continuar|enviar|aceptar|seleccionar/i })
        .or(pagina.locator('input[type="submit"]'))
        .first();
      if ((await botonContinuar.count()) > 0 && (await botonContinuar.isVisible())) {
        await botonContinuar.click();
      }
      console.log(`Empresa ${conPuntos} seleccionada automáticamente.`);
    } catch {
      console.log(
        'No se pudo seleccionar la empresa automáticamente (página distinta a la esperada). ' +
          'Selecciónela en la ventana del SII; el agente esperará…',
      );
    }
  }

  private async guardarEvidencia(pagina: Page, prefijo: string): Promise<string> {
    const carpeta = `${this.opciones.dirEvidencia}/${this.empresaActual.replace(/[^A-Za-z0-9_-]/g, '_')}`;
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(carpeta, { recursive: true }).catch(() => undefined);
    const base = `${carpeta}/${prefijo}-${Date.now()}`;
    await pagina.screenshot({ path: `${base}.png`, fullPage: true }).catch(() => undefined);
    await writeFile(`${base}.html`, await pagina.content()).catch(() => undefined);
    return base;
  }

  async extraerPreview(payload: InvoicePayload): Promise<ResultadoPreview> {
    const pagina = await this.paginaActiva();
    if (!SELECTORES.urlVistaPrevia.test(pagina.url())) {
      throw new Error(`No estamos en la vista previa del SII (url actual: ${pagina.url()})`);
    }
    // Evidencia de la vista previa siempre, para auditoría y calibración.
    await this.guardarEvidencia(pagina, 'vista-previa');
    // Los totales autoritativos del SII viajan como inputs ocultos de la página.
    const leerMonto = async (selector: string): Promise<number> => {
      const valor = (await pagina.locator(selector).inputValue()).trim();
      if (!/^\d+$/.test(valor)) {
        throw new Error(`Monto ilegible en ${selector}: "${valor}"`);
      }
      return Number(valor);
    };
    const totales: TotalesSii = {
      netoClp: await leerMonto(SELECTORES.previewNeto),
      ivaClp: await leerMonto(SELECTORES.previewIva),
      totalClp: await leerMonto(SELECTORES.previewTotal),
    };
    await this.guardarEvidencia(pagina, `preview-${payload.factura_id.replaceAll(':', '_')}`);
    const comparacion = compararTotales(
      { netoClp: payload.neto_clp, ivaClp: payload.iva_clp, totalClp: payload.total_clp },
      totales,
    );
    return { totales, ...comparacion };
  }

  async emitirUnaVez(): Promise<ResultadoEmision> {
    const pagina = await this.paginaActiva();
    // Armar ANTES del clic: la confirmación puede llegar de inmediato. Al
    // armar se descarta cualquier folio anterior, así que el de la factura
    // previa nunca puede adjudicarse a ésta.
    this.vigilante.armar();
    // ÚNICA acción de emisión. Sin reintentos automáticos (diseño §10).
    await pagina.locator(SELECTORES.botonEmitir).click();

    // Tras el clic de emisión NO se sabe si el SII procesó la solicitud:
    // cualquier fallo antes de confirmar el folio se etiqueta como incierto.
    // El SII puede pedir aquí la firma del operador (clave o certificado):
    // el agente espera con paciencia y solo observa, sin tocar nada.
    let folio: string;
    let paginaConfirmacion: Page = pagina;
    try {
      await pagina.waitForLoadState('networkidle').catch(() => undefined);
      await this.guardarEvidencia(pagina, 'post-firmar');
      // Desde aquí, cualquier alerta del portal pertenece a la firma de ESTE
      // documento. La página de firma avisa por alert() cuando la firma digital
      // falla, y sin esto el diagnóstico se pierde: el lote del 2026-08-25
      // solo dejó "no se encontró folio", que describe el síntoma y no la causa.
      this.ultimoDialogo = null;
      // Firma automática si la página de firma es la conocida y la clave está
      // en el llavero; ante cualquier diferencia, firma el operador.
      const firmado = await this.intentarFirmaAutomatica(pagina);
      if (!firmado) {
        console.log(
          'Si el SII solicita su clave o certificado para firmar, complételo en la ventana ' +
            '(puede abrirse una ventana nueva; NO cierre ninguna). ' +
            'El agente esperará la confirmación con el folio…',
        );
      }
      // La firma puede ocurrir en una ventana emergente: buscar el folio en
      // TODAS las páginas abiertas del navegador, tolerando cierres parciales.
      const contexto = pagina.context();
      const limite = Date.now() + this.opciones.timeoutMs;
      let encontrado: string | null = null;
      while (Date.now() < limite && !encontrado) {
        // El folio pudo pasar en una navegación fugaz (vigilancia por evento).
        if (this.vigilante.capturado) {
          encontrado = this.vigilante.capturado;
          break;
        }
        const abiertas = contexto.pages().filter((p) => !p.isClosed());
        if (abiertas.length === 0 || !this.navegador?.isConnected()) {
          throw new Error(
            'RESPUESTA_INCIERTA: la ventana del SII se cerró antes de confirmar el folio ' +
              '(el portal puede cerrarla solo). Verifique documentos emitidos en el SII.',
          );
        }
        for (const abierta of abiertas) {
          // Cubre los tres rótulos vistos en confirmaciones reales: "Folio N° 36",
          // "FACTURA ELECTRÓNICA N° 42" y el parámetro &FOLIO=36 de la URL del DTE.
          const texto = await abierta.innerText('body').catch(() => '');
          const html = await abierta.content().catch(() => '');
          const folioVisto = extraerFolio(texto, html);
          if (folioVisto) {
            encontrado = folioVisto;
            paginaConfirmacion = abierta;
            break;
          }
        }
        // Sondeo de respaldo corto: la vigilancia por evento es quien debería
        // atrapar el folio; esto solo cubre confirmaciones que no disparan
        // ningún evento de navegación.
        if (!encontrado) await new Promise((resolver) => setTimeout(resolver, 250));
      }
      if (!encontrado) {
        for (const [i, abierta] of contexto.pages().entries()) {
          if (!abierta.isClosed()) await this.guardarEvidencia(abierta, `emision-incierta-p${i}`);
        }
        const alerta = this.ultimoDialogo
          ? ` | El portal avisó: ${this.ultimoDialogo}`
          : ' | El portal no mostró ninguna alerta';
        throw new Error(
          `RESPUESTA_INCIERTA: no se encontró folio en la confirmación${alerta} | Última URL: ${pagina.url()}`,
        );
      }
      folio = encontrado;
      await this.guardarEvidencia(paginaConfirmacion, 'confirmacion-folio');
    } catch (error) {
      const mensaje = (error as Error).message;
      if (mensaje.startsWith('RESPUESTA_INCIERTA:')) throw error;
      throw new Error(`RESPUESTA_INCIERTA: fallo tras el clic de emisión: ${mensaje}`);
    } finally {
      // Cerrada la ventana de captura de ESTA factura: nada de lo que ocurra
      // después puede adjudicarle un folio.
      this.vigilante.desarmar();
    }

    // Con folio confirmado, un fallo en la descarga del PDF NO es incierto:
    // la emisión existe y el folio debe sobrevivir para persistirse.
    try {
      const [descarga] = await Promise.all([
        paginaConfirmacion.waitForEvent('download'),
        paginaConfirmacion.getByRole('link', { name: SELECTORES.enlacePdf.nombre }).first().click(),
      ]);
      const rutaTmp = await descarga.path();
      const { readFile } = await import('node:fs/promises');
      return { folio, pdf: await readFile(rutaTmp) };
    } catch (error) {
      throw new EmisionConfirmadaSinPdfError(folio, (error as Error).message);
    }
  }

  async consultarDocumentosEmitidos(rutReceptor: string, fecha: string): Promise<string | null> {
    const pagina = await this.paginaActiva();
    await pagina.goto(SELECTORES.urlDocumentosEmitidos);
    await pagina.waitForLoadState('networkidle');
    const texto = await pagina.innerText('body');
    const patron = new RegExp(`${rutReceptor.split('-')[0]}[\\s\\S]{0,120}?folio\\s*n?[°º]?\\s*(\\d+)`, 'i');
    const m = patron.exec(texto);
    void fecha; // la fecha se verifica visualmente en el navegador visible
    return m ? (m[1] as string) : null;
  }

  async cerrar(): Promise<void> {
    await this.navegador?.close();
    this.navegador = null;
    this.pagina = null;
  }
}
