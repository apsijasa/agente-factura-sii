# Operar con varias empresas emisoras

Desde el 30-11-2026 el agente emite por **cualquier empresa cliente de CTA**
con su propio RUT, sin custodiar claves ajenas: la persona de CTA (cuenta
`operador` del llavero) es **usuario autorizado** en el SII de cada empresa, y
el agente elige la empresa por RUT al entrar. Cada empresa tiene sus
solicitantes y sus aprobadores; CTA solo administra.

Esta guía es la lista de pasos para dar de alta una empresa y lo que cambia al
operar con varias. La arquitectura y la puesta en marcha de la nube están en
[cloudflare.md](cloudflare.md); el día a día en [nube.md](nube.md).

## Alta de una empresa, en orden

| # | Qué | Quién | Cómo comprobarlo |
|---|---|---|---|
| 1 | La empresa está en el **Sistema de Facturación Gratuito** del SII (no en Nubox, Bsale u otro software de mercado) | la empresa | En sii.cl, Facturación electrónica → Sistema de facturación gratuito, con la clave de la empresa |
| 2 | La empresa autoriza al RUT del operador de CTA como **usuario autorizado** para emitir DTE | el representante legal de la empresa | sii.cl → Mi SII → Usuarios autorizados; el operador ve la empresa en la lista de "empresa a trabajar" al entrar |
| 3 | `pnpm agent empresa-nueva --id EMP-00N --rut … --razon-social … --email-remitente … --email-copia … [--ciudad …]` | CTA | `pnpm agent usuarios` no la lista; la lista `SELECT` de `empresas` vía Cloudflare → D1 |
| 4 | `pnpm agent preview-sii --invoice <una factura preparada de esa empresa>` muestra el formulario **con el RUT de la empresa** y se detiene antes de firmar | CTA, en local | La evidencia queda en `.data/evidence/<empresa_id>/`; si el selector no la lista o la razón social no calza, la empresa no se activa |
| 5 | `pnpm agent usuario-nuevo --nombre … [--rut …] [--telegram …] [--whatsapp …] [--email …]` por cada persona que pide o aprueba | CTA | `pnpm agent usuarios` |
| 6 | `pnpm agent membresia --usuario <id> --empresa EMP-00N --roles APROBADOR,SOLICITANTE` | CTA | `pnpm agent usuarios` muestra la empresa y los roles |
| 7 | Prueba real: **una** factura puntual pedida por un solicitante, aprobada por un aprobador de la empresa, y el RCV **de esa empresa** verificado después | CTA + la empresa | Folio en `tblFacturas`/D1 y el documento en el RCV del mes |

Sin el paso 2 el agente no puede ni entrar por esa empresa; sin el 4 no hay
garantía de que el selector del SII la encuentre. Los dos se hacen antes de
prometerle nada al cliente.

### Para que el cliente pida y apruebe desde Control Contable

El usuario del paso 5 necesita `--rut` con el mismo RUT con el que entra a
Control Contable, y la empresa del paso 3 el mismo RUT que su `companies.rut`
allá. Con eso la pantalla **Facturación** del panel se enciende sola (ver
`docs/facturacion.md` en el repo `edig`).

## Qué cambia al operar con varias

- **Quién aprueba.** Cada empresa aprueba lo suyo. `notify` manda a cada
  APROBADOR vigente su propio enlace, por su canal, con su usuario dentro del
  token; `/aprobar` y la API del panel exigen que el actor sea aprobador
  **de esa empresa**. Una empresa **sin ningún aprobador configurado** sigue en
  el modo antiguo (enlace al chat del operador): es la regla legada de CTA y
  es explícita en el código. Una empresa con aprobadores todos inactivos no
  recibe enlace: el operador recibe un aviso.
- **Quién pide.** El webhook resuelve el chat o el teléfono a un usuario y a
  sus empresas SOLICITANTE. Con una sola empresa la solicitud es de esa; con
  varias, el mensaje la nombra (`EMP-002: factura al rut …`, `… para EMP-002`)
  o el bot pide aclarar. Un chat desconocido se ignora en silencio.
- **Una factura por corrida, también entre empresas.** El fallo alternado de
  los lotes (`TAREAS.md` #4) no está diagnosticado y no depende de la empresa:
  más empresas significa más corridas, no más facturas por corrida. El
  candado `facturacion-sii` de Actions sigue siendo uno para todas. Si el
  volumen obliga a lotes, primero se mide una pausa entre facturas con el RCV
  en la mano; no se cambia el bucle en frío.
- **Evidencia y PDFs por empresa.** `.data/evidence/<empresa_id>/` y claves
  R2 `facturas/<empresa_id>/<carpeta>/AAAA/MM/…`. Los PDFs de CTA anteriores
  al 30-11-2026 están sin la carpeta de empresa; la ruta auditada en
  `pdf_path` manda.
- **El Excel ya no es el maestro en la nube.** Con `AGENTE_MAESTROS` ausente
  en Actions, empresas, clientes y cobros salen de D1 y no hay espejo
  `tblFacturas`. El libro sigue sirviendo en local (`MaestrosExcel`) y
  `sync-maestros` lo copia a D1 cuando haga falta. Cuando D1 lleve un mes
  estable, el plan es dejar de mantener `tblFacturas` y usar el panel como
  lectura rápida; hasta entonces no se borra nada del libro.

## Si una factura queda en `REQUIERE_REVISION`

Igual que siempre (`AGENTS.md`, "Qué hacer si algo sale mal"), con una
diferencia: el RCV que manda es **el de la empresa emisora de esa factura**,
descargado entrando al SII por esa empresa (el operador la elige en "empresa a
trabajar"). El RUT del receptor se busca ahí, no en el RCV de CTA. Las cuatro
filas que se borran para volver a preparar son las mismas; en D1, la fila de
`tblFacturas` del Excel no existe.

## Secretos y variables que esto necesita

Además de los de [cloudflare.md](cloudflare.md) §3 y §4:

| Dónde | Nombre | Para qué |
|---|---|---|
| Worker (`wrangler secret put`) | `EDIG_API_TOKEN` | Token con el que Control Contable llama a `/api/v1` |
| Worker | `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID` | Webhook y respuestas de WhatsApp (Meta Cloud API) |
| GitHub Secrets | `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID`, `WHATSAPP_TO` | Que `notify` y `procesar-solicitudes` puedan responder por WhatsApp |
| GitHub Secrets | `ANTHROPIC_API_KEY` | Opcional: respaldo con Claude para las frases que las reglas no entienden |
| Fly (edig) | `FACTURACION_API_URL`, `FACTURACION_API_TOKEN` | La pantalla Facturación del panel; el token es el mismo `EDIG_API_TOKEN` |
| D1 | migraciones `0003`, `0004`, `0005` | Maestros, usuarios/membresías y el id de origen único de cada solicitud (deduplica reintentos de WhatsApp y Telegram) |
| Llavero local | cuentas `operador` y `operador-firma` | La clave del SII y la de firma son de la persona, no de la empresa |
