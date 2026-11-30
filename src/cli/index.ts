// src/cli/index.ts
// Solo la definición de comandos del CLI. El armado del entorno (local vs
// nube), el preflight y el ciclo de vida viven en entorno.ts.
import { Command } from 'commander';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { cargarConfig } from '../config/config.js';
import {
  crearAutenticadorClientCredentials, crearAutenticadorDeviceCode, GraphClient,
} from '../adapters/graph/graph-client.js';
import { ExcelAdapter } from '../adapters/excel/excel-adapter.js';
import { MailService } from '../services/correo.js';
import { AprobacionRemota } from '../services/aprobacion.js';
import { crearNotificador } from '../services/notificador.js';
import { cachePluginMsal, conEntorno, RAIZ } from './entorno.js';
import {
  ejecutarCancel, ejecutarEmit, ejecutarEmitAprobadas, ejecutarNotify, ejecutarPrepare,
  ejecutarPreviewSii, ejecutarProcesarSolicitudes, ejecutarRetryEmail,
} from './comandos.js';
import { ejecutarEmpresaNueva, ejecutarSyncMaestros } from './comandos-maestros.js';
import { ejecutarMembresia, ejecutarUsuarioNuevo } from './comandos-usuarios.js';
import { logger } from '../services/logger.js';

const programa = new Command('agente-factura-sii');
programa.description('Agente local de facturación SII (modo predeterminado: simulacion)');

programa
  .command('prepare')
  .option('--mode <modo>', 'simulation (único modo de prepare)', 'simulation')
  .option('--date <fecha>', 'fecha AAAA-MM-DD (por defecto: hoy)')
  .action(async (opciones: { mode: string; date?: string }) => {
    if (opciones.mode !== 'simulation') throw new Error('prepare solo admite --mode simulation');
    await conEntorno(true, async (deps) => {
      const r = await ejecutarPrepare(deps, opciones.date);
      console.log(JSON.stringify(r, null, 2));
    }, { usaSii: false });
  });

programa
  .command('preview-sii')
  .requiredOption('--invoice <factura_id>')
  .action(async (opciones: { invoice: string }) => {
    await conEntorno(true, (deps) => ejecutarPreviewSii(deps, opciones.invoice));
  });

programa
  .command('emit')
  .requiredOption('--invoice <factura_id>')
  .action(async (opciones: { invoice: string }) => {
    await conEntorno(true, (deps) => ejecutarEmit(deps, opciones.invoice));
  });

programa
  .command('retry-email')
  .requiredOption('--invoice <factura_id>')
  .action(async (opciones: { invoice: string }) => {
    await conEntorno(true, (deps) => ejecutarRetryEmail(deps, opciones.invoice), { usaSii: false });
  });

programa
  .command('notify')
  .description('Nube: envía la solicitud de aprobación remota (Telegram/WhatsApp/correo) de cada factura pendiente sin aprobación')
  .action(async () => {
    const secreto = process.env.APPROVAL_SECRET;
    const urlAprobacion = process.env.APPROVAL_URL;
    if (!secreto || !urlAprobacion) {
      throw new Error('notify exige APPROVAL_SECRET y APPROVAL_URL en el entorno');
    }
    await conEntorno(true, async (deps, _repo, entorno) => {
      const canal = crearNotificador(process.env, entorno.graph, entorno.config.buzonPrincipal);
      const notificadas = await ejecutarNotify(deps, canal, {
        urlAprobacion,
        secreto,
        vigenciaHoras: 48,
        ahora: () => new Date(),
        aprobadoresDe: entorno.usuarios ? (empresaId) => entorno.usuarios!.aprobadoresDe(empresaId) : undefined,
      });
      console.log(JSON.stringify({ notificadas }, null, 2));
    }, { usaSii: false });
  });

programa
  .command('procesar-solicitudes')
  .description('Nube: convierte las solicitudes /factura de Telegram en facturas PENDIENTE_APROBACION y envía sus enlaces de aprobación')
  .action(async () => {
    const secreto = process.env.APPROVAL_SECRET;
    const urlAprobacion = process.env.APPROVAL_URL;
    if (!secreto || !urlAprobacion) {
      throw new Error('procesar-solicitudes exige APPROVAL_SECRET y APPROVAL_URL en el entorno');
    }
    await conEntorno(true, async (deps, _repo, entorno) => {
      if (!entorno.solicitudes) throw new Error('procesar-solicitudes requiere modo nube (CF_API_URL y CF_API_TOKEN)');
      const canal = crearNotificador(process.env, entorno.graph, entorno.config.buzonPrincipal);
      const resultado = await ejecutarProcesarSolicitudes(deps, entorno.solicitudes, canal);
      const notificadas = await ejecutarNotify(deps, canal, {
        urlAprobacion,
        secreto,
        vigenciaHoras: 48,
        ahora: () => new Date(),
        aprobadoresDe: entorno.usuarios ? (empresaId) => entorno.usuarios!.aprobadoresDe(empresaId) : undefined,
      });
      console.log(JSON.stringify({ ...resultado, notificadas }, null, 2));
    }, { usaSii: false });
  });

programa
  .command('emit-approved')
  .description('Nube: emite únicamente las facturas cuya aprobación remota existe y coincide con el contenido exacto')
  .action(async () => {
    await conEntorno(true, async (deps) => {
      const resultado = await ejecutarEmitAprobadas({
        ...deps,
        aprobacion: new AprobacionRemota(deps.store),
      });
      console.log(JSON.stringify(resultado, null, 2));
      if (resultado.fallidas.length > 0) process.exitCode = 1;
    });
  });

programa
  .command('test-notify')
  .description('Validación controlada: envía un mensaje [PRUEBA] por el canal de notificación configurado (Telegram/WhatsApp/correo); no toca facturas ni el SII')
  .action(async () => {
    const config = await cargarConfig(RAIZ);
    const appOnly = Boolean(process.env.GRAPH_CLIENT_SECRET);
    const graph = new GraphClient(
      appOnly
        ? crearAutenticadorClientCredentials({
            tenantId: config.tenantId,
            clientId: config.clientId,
            clientSecret: process.env.GRAPH_CLIENT_SECRET as string,
          })
        : crearAutenticadorDeviceCode({ ...config, cachePlugin: cachePluginMsal(join(RAIZ, config.rutaDatos)) }),
    );
    const canal = crearNotificador(process.env, graph, config.buzonPrincipal);
    await canal.enviar(
      '[PRUEBA] Canal de notificaciones del agente de facturación SII operativo. ' +
        'Por aquí llegarán los resúmenes de facturas con su enlace de aprobación.',
    );
    console.log(`Mensaje [PRUEBA] enviado por ${canal.constructor.name}.`);
  });

programa
  .command('cancel')
  .description('Cancela una factura preparada que NO se emitirá por el agente (p. ej. emitida a mano en el portal); exige motivo')
  .requiredOption('--invoice <factura_id>')
  .requiredOption('--motivo <texto>', 'motivo de la cancelación (queda en la auditoría y en tblFacturas)')
  .action(async (opciones: { invoice: string; motivo: string }) => {
    await conEntorno(true, (deps) => ejecutarCancel(deps, opciones.invoice, opciones.motivo), { usaSii: false });
  });

programa
  .command('test-email')
  .description('Validación controlada: envía un correo [PRUEBA] desde el alias al buzón principal (no toca facturas ni el SII)')
  .option('--empresa <empresa_id>', 'emisor cuyo alias se prueba (por omisión, la única activa)')
  .action(async (opciones: { empresa?: string }) => {
    const config = await cargarConfig(RAIZ);
    const graph = new GraphClient(
      crearAutenticadorDeviceCode({ ...config, cachePlugin: cachePluginMsal(join(RAIZ, config.rutaDatos)) }),
    );
    const excel = new ExcelAdapter(graph, config);
    const { esquemaEmpresa } = await import('../domain/validacion.js');
    const activas = (await excel.leerTabla('tblEmpresas')).map((f) => esquemaEmpresa.parse(f)).filter((e) => e.activo);
    const empresa = opciones.empresa ? activas.find((e) => e.empresa_id === opciones.empresa) : activas.length === 1 ? activas[0] : undefined;
    if (!empresa) {
      throw new Error(`Indique --empresa <empresa_id>; activas: ${activas.map((e) => e.empresa_id).join(', ') || 'ninguna'}`);
    }
    const pdfPrueba = Buffer.from(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Size 4/Root 1 0 R>>\n%%EOF\n',
    );
    const correo = new MailService(graph, config.buzonPrincipal);
    await correo.enviarFactura({
      remitente: empresa.email_remitente,
      destinatarios: [config.buzonPrincipal],
      copia: [],
      asunto: '[PRUEBA] Agente de facturación SII — verificación de alias',
      cuerpo:
        'Correo de prueba de la validación controlada.\n' +
        `Remitente esperado (alias): ${empresa.email_remitente}\n` +
        'Si el remitente visible en su bandeja NO es ese alias, Exchange lo está reescribiendo ' +
        'y se debe habilitar el envío desde alias antes de operar.',
      nombreAdjunto: 'documento-de-prueba.pdf',
      pdf: pdfPrueba,
    });
    console.log(
      `Correo [PRUEBA] enviado a ${config.buzonPrincipal}. ` +
        `Revise la bandeja y verifique que el remitente visible sea ${empresa.email_remitente}.`,
    );
  });

programa
  .command('sync-maestros')
  .description('Nube: copia empresas, clientes y cobros del libro de OneDrive a D1 (idempotente); exige modo Cloudflare')
  .action(async () => {
    await conEntorno(true, async (_deps, _repo, entorno) => {
      if (!entorno.maestrosD1) throw new Error('sync-maestros exige el modo Cloudflare (CF_API_URL + CF_API_TOKEN)');
      const r = await ejecutarSyncMaestros(entorno.excel, entorno.config.emisores, entorno.maestrosD1);
      console.log(JSON.stringify(r, null, 2));
    }, { usaSii: false });
  });

programa
  .command('empresa-nueva')
  .description('Nube: da de alta una empresa emisora en D1 (el operador debe estar autorizado en el SII para ella)')
  .requiredOption('--id <empresa_id>', 'código estable, ej. EMP-002')
  .requiredOption('--rut <rut>', 'RUT de la empresa emisora')
  .requiredOption('--razon-social <texto>')
  .requiredOption('--email-remitente <correo>', 'remitente de los correos de factura')
  .requiredOption('--email-copia <correo>', 'copia de cada factura')
  .option('--tipo-venta <etiqueta>', 'etiqueta del <select> del SII', 'Del Giro')
  .option('--tipo-compra <etiqueta>', 'etiqueta del <select> del SII', 'Del Giro')
  .option('--ciudad <ciudad>', 'ciudad del emisor para el formulario del SII')
  .action(async (o: { id: string; rut: string; razonSocial: string; emailRemitente: string; emailCopia: string; tipoVenta: string; tipoCompra: string; ciudad?: string }) => {
    await conEntorno(false, async (_deps, _repo, entorno) => {
      if (!entorno.maestrosD1) throw new Error('empresa-nueva exige el modo Cloudflare (CF_API_URL + CF_API_TOKEN)');
      const e = await ejecutarEmpresaNueva(entorno.maestrosD1, {
        empresa_id: o.id, rut: o.rut, razon_social: o.razonSocial, email_remitente: o.emailRemitente,
        email_copia: o.emailCopia, tipo_venta: o.tipoVenta, tipo_compra: o.tipoCompra, ciudad_emisor: o.ciudad ?? null,
      });
      console.log(
        `Empresa ${e.empresa_id} (${e.razon_social}) dada de alta.\n` +
          'Antes de emitir por ella: 1) el operador debe quedar como usuario autorizado de esa empresa en el SII; ' +
          '2) prepare una factura y corra `preview-sii` para comprobar que el portal muestra esa empresa.',
      );
    }, { usaSii: false });
  });

programa
  .command('usuario-nuevo')
  .description('Nube: da de alta un usuario de la plataforma (quien pide o aprueba facturas); exige al menos un canal')
  .requiredOption('--nombre <texto>')
  .option('--telegram <chat_id>', 'chat de Telegram (numérico)')
  .option('--whatsapp <telefono>', 'teléfono en formato internacional, ej. +56 9 1111 2222')
  .option('--email <correo>')
  .option('--rut <rut>', 'para cruzar con el panel de Control Contable')
  .action(async (o: { nombre: string; telegram?: string; whatsapp?: string; email?: string; rut?: string }) => {
    await conEntorno(false, async (_deps, _repo, entorno) => {
      if (!entorno.usuarios) throw new Error('usuario-nuevo exige el modo Cloudflare (CF_API_URL + CF_API_TOKEN)');
      const u = await ejecutarUsuarioNuevo(entorno.usuarios, o);
      console.log(`Usuario ${u.id} (${u.nombre}) creado. Ahora asígnele empresas con: pnpm agent membresia --usuario ${u.id} --empresa <empresa_id> --roles APROBADOR,SOLICITANTE`);
    }, { usaSii: false });
  });

programa
  .command('membresia')
  .description('Nube: asigna a un usuario una empresa con sus roles (SOLICITANTE pide facturas; APROBADOR recibe el enlace y aprueba)')
  .requiredOption('--usuario <id>')
  .requiredOption('--empresa <empresa_id>')
  .requiredOption('--roles <lista>', 'separados por coma: APROBADOR,SOLICITANTE')
  .action(async (o: { usuario: string; empresa: string; roles: string }) => {
    await conEntorno(false, async (_deps, _repo, entorno) => {
      if (!entorno.usuarios) throw new Error('membresia exige el modo Cloudflare (CF_API_URL + CF_API_TOKEN)');
      await ejecutarMembresia(entorno.usuarios, { usuarioId: Number(o.usuario), empresaId: o.empresa, roles: o.roles.split(',') });
      console.log(`Usuario ${o.usuario}: ${o.roles} en ${o.empresa}.`);
    }, { usaSii: false });
  });

programa
  .command('usuarios')
  .description('Nube: lista los usuarios de la plataforma con sus empresas y roles')
  .action(async () => {
    await conEntorno(false, async (_deps, _repo, entorno) => {
      if (!entorno.usuarios) throw new Error('usuarios exige el modo Cloudflare (CF_API_URL + CF_API_TOKEN)');
      console.log(JSON.stringify(await entorno.usuarios.listarUsuarios(), null, 2));
    }, { usaSii: false });
  });

programa
  .command('setup')
  .description('Asistente interactivo: crea .data/config.json (pide el enlace del libro sin dejarlo en argumentos)')
  .action(async () => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const tenantId = await rl.question('Tenant ID de Microsoft Entra: ');
      const clientId = await rl.question('Client ID de la aplicación: ');
      const buzonPrincipal = await rl.question('Buzón principal (autenticación): ');
      const enlace = await rl.question('Pegue el enlace compartido del libro de OneDrive: ');
      const graph = new GraphClient(
      crearAutenticadorDeviceCode({ tenantId, clientId, cachePlugin: cachePluginMsal(join(RAIZ, '.data')) }),
    );
      // Resolver driveId/itemId desde el enlace compartido (Graph shares API).
      const codificado = 'u!' + Buffer.from(enlace).toString('base64url');
      let item: { id: string; parentReference: { driveId: string } };
      try {
        item = await graph.solicitar<{ id: string; parentReference: { driveId: string } }>(
          'GET', `/shares/${codificado}/driveItem`,
        );
      } catch {
        // Sin la ruta codificada ni el mensaje original: el enlace compartido
        // es un secreto de facto y no debe filtrarse a logs ni a la terminal.
        throw new Error('No se pudo resolver el enlace compartido de OneDrive (verifique el enlace y los permisos)');
      }
      const empresaId = await rl.question('empresa_id del emisor: ');
      const tipoVenta = await rl.question('Tipo de venta SII para este emisor: ');
      const tipoCompra = await rl.question('Tipo de compra SII para este emisor: ');
      // Sin `rutaRaizClientes`: `cargarConfig` la resuelve contra la raíz del
      // proyecto. Grabarla absoluta rompía la configuración al mover el repo.
      const config = {
        tenantId, clientId, buzonPrincipal,
        driveId: item.parentReference.driveId, itemId: item.id,
        rutaDatos: '.data',
        timeoutSiiMs: 120000, timeoutAprobacionMs: 300000,
        modoPredeterminado: 'simulation',
        emisores: { [empresaId]: { tipoVenta, tipoCompra } },
      };
      const { mkdir, writeFile } = await import('node:fs/promises');
      await mkdir(join(RAIZ, '.data'), { recursive: true });
      await writeFile(join(RAIZ, '.data', 'config.json'), JSON.stringify(config, null, 2), { mode: 0o600 });
      console.log('Configuración guardada en .data/config.json (fuera de Git).');
    } finally {
      rl.close();
    }
  });

programa.parseAsync(process.argv).catch((error: Error) => {
  // La ruta string ya pasa por redactarTexto vía el hook de logger; no se
  // pasa el objeto Error completo aquí (ver deviación de logger.ts).
  logger.error(error.message);
  process.exitCode = 1;
});
