# Modo nube — el agente sin tu computador

> **Desde el 15-10-2026 los datos viven en Cloudflare (D1 + R2 + Worker), no en
> Supabase.** El flujo descrito aquí sigue igual; lo que cambió (secretos,
> URLs y puesta en marcha) está en [cloudflare.md](cloudflare.md).

El agente puede correr completo en la nube: GitHub Actions ejecuta los ciclos,
la auditoría vive en Supabase (Postgres), los PDFs en un bucket privado de
Supabase Storage, y tú apruebas cada factura desde el teléfono. Tu Mac puede
estar apagado.

**La aprobación humana sigue siendo obligatoria.** Nada se emite sin que tú
abras el enlace de aprobación **y toques el botón**. Lo único que cambió es
dónde apruebas: antes en la terminal, ahora desde el teléfono.

## Arquitectura

```
GitHub Actions (cron)                      Supabase (proyecto agente-factura-sii)
┌──────────────────────────┐               ┌──────────────────────────────────┐
│ prepare-notify (diario)  │── lee Excel ──│ Postgres: invoice_runs, approvals │
│  prepare + notify        │── escribe ───▶│   state_events, invoice_lines,    │
│                          │               │   email_attempts (RLS, solo       │
│ emit-approved (cada 30m) │               │   service role)                   │
│  gate barato → emitir    │◀── lee ───────│ Storage: bucket privado facturas  │
└──────────────────────────┘               │ Edge Function: aprobar            │
        │                                  └──────────────▲───────────────────┘
        ▼                                                 │ clic en el enlace
   SII (Playwright headless)                Tu teléfono (WhatsApp o correo)
```

Ciclo completo:

1. **07:00 (Chile), todos los días** — `prepare-notify`: lee el Excel de
   OneDrive, prepara las facturas del día (`PENDIENTE_APROBACION`) y te envía
   por WhatsApp (o correo, si WhatsApp no está configurado) el resumen de cada
   una con un **enlace de aprobación firmado** (HMAC, ligado al hash exacto del
   contenido, vence en 48 h).
2. **Tú apruebas desde el teléfono** — el enlace abre una página que valida el
   token y muestra la factura con el botón **Aprobar factura**; recién al
   tocarlo se registra la aprobación. Abrir el enlace no aprueba: así un
   escáner de enlaces del correo no puede aprobar por ti. Si el Excel cambió
   después de la notificación, la aprobación se rechaza por seguridad.
3. **Cada 30 minutos (08:00–19:30 Chile)** — `emit-approved`: un chequeo barato
   pregunta a Supabase si hay facturas aprobadas pendientes. Solo si las hay,
   instala Chromium, entra al SII (headless), emite, captura el folio, sube el
   PDF al bucket y lo envía por correo al cliente. Todo queda auditado.
4. Si el SII pide captcha o verificación extra, el comando falla de forma
   segura: la factura queda en `REQUIERE_REVISION` y no se reintenta sola.
   La evidencia (capturas + HTML) queda como artefacto del workflow (30 días).

Si no aprobaste nada, no se emite nada; el recordatorio se reenvía cada mañana
mientras la factura siga pendiente.

## Configuración (una sola vez)

### 1. Secreto de aprobación

Genera un secreto largo (en tu Mac):

```bash
openssl rand -hex 32
```

Este valor va en DOS lugares con el mismo contenido:

- **Supabase** → proyecto `agente-factura-sii` → Edge Functions → Secrets →
  crear `APPROVAL_SECRET`.
- **GitHub** → repo `agente-factura-sii` → Settings → Secrets and variables →
  Actions → `APPROVAL_SECRET`.

### 2. Azure (Microsoft Entra) — ejecución desatendida

La app actual usa "device code" (interactivo). Para la nube se necesita
**client credentials**:

1. [portal.azure.com](https://portal.azure.com) → Microsoft Entra ID → App
   registrations → tu aplicación (la del `clientId` de `.data/config.json`).
2. **Certificates & secrets** → New client secret → copia el valor (se muestra
   una sola vez). Ese valor es el GitHub Secret `GRAPH_CLIENT_SECRET`.
3. **API permissions** → Add a permission → Microsoft Graph →
   **Application permissions** → agregar `Files.ReadWrite.All` y `Mail.Send` →
   botón **Grant admin consent**.
4. (Opcional, recomendado) Restringir `Mail.Send` al buzón con una
   [ApplicationAccessPolicy](https://learn.microsoft.com/en-us/graph/auth-limit-mailbox-access)
   de Exchange Online.

### 3. Canal de notificación (opcional — sin nada de esto, los avisos llegan por correo)

El orden de preferencia es **Telegram → WhatsApp → correo**, según qué secretos
existan.

**Telegram (recomendado para partir — 5 minutos, gratis, sin aprobaciones):**

1. En Telegram, habla con **@BotFather** → `/newbot` → dale un nombre y un
   usuario (ej. `atlas_facturas_bot`). BotFather te entrega el **token**
   (formato `123456:ABC-...`).
2. Escríbele cualquier mensaje a tu bot recién creado (ej. "hola") — esto es
   obligatorio: un bot no puede iniciar conversación contigo.
3. Abre en el navegador
   `https://api.telegram.org/bot<TU_TOKEN>/getUpdates` y busca
   `"chat":{"id":XXXXXXXXX` — ese número es tu **chat id**.
4. GitHub Secrets: `TELEGRAM_BOT_TOKEN` (paso 1) y `TELEGRAM_CHAT_ID` (paso 3).
5. Probar: Actions → **"Probar canal de notificaciones"** → Run workflow →
   te debe llegar un mensaje `[PRUEBA]` del bot.

**WhatsApp (Cloud API oficial de Meta):**

1. [developers.facebook.com](https://developers.facebook.com) → crear app de
   tipo Business → producto **WhatsApp**.
2. De la pantalla "API Setup" copiar: **token permanente** (crear un system
   user con permiso whatsapp_business_messaging), **Phone number ID**, y
   registrar tu número personal como destinatario de prueba.
3. GitHub Secrets: `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID`, `WHATSAPP_TO`
   (tu número con código de país, ej. `569XXXXXXXX`).
4. Nota: los mensajes de texto libre solo llegan dentro de las 24 h siguientes
   a tu último mensaje al número del bot; para avisos mensuales se necesita
   una plantilla de utilidad aprobada (ajuste pendiente si se adopta este canal).

### 4. GitHub Secrets (lista completa)

En el repo → Settings → Secrets and variables → Actions:

| Secreto | Valor |
|---|---|
| `AGENTE_CONFIG_JSON` | El contenido completo de tu `.data/config.json` local (`cat .data/config.json \| pbcopy`) |
| `SUPABASE_URL` | `https://ivhvatrfqkrrmnkdjctn.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Settings → API keys → `service_role` |
| `GRAPH_CLIENT_SECRET` | El client secret de Azure (paso 2) |
| `SII_CLAVE` | La clave del SII del operador (la persona que entra; la misma del llavero, cuenta `operador`) |
| `SII_CLAVE_FIRMA` | La clave de firma del DTE del operador (la misma del llavero, cuenta `operador-firma`) |
| `APPROVAL_SECRET` | El secreto del paso 1 |
| `APPROVAL_URL` | `https://ivhvatrfqkrrmnkdjctn.supabase.co/functions/v1/aprobar` |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | Paso 3, opción Telegram (opcionales) |
| `WHATSAPP_TOKEN` / `WHATSAPP_PHONE_ID` / `WHATSAPP_TO` | Paso 3, opción WhatsApp (opcionales) |

Mientras falten los secretos, los workflows terminan sin hacer nada (sin
errores ruidosos).

### 5. Probar

1. GitHub → Actions → "Preparar y notificar" → **Run workflow**. Si hay cobros
   para hoy, te llegará la notificación con el enlace.
2. Abre el enlace y toca **Aprobar factura**.
3. Actions → "Emitir aprobadas" → **Run workflow** (o espera al próximo ciclo
   de 30 min). Revisa el resumen del run y el PDF en el bucket.

## Facturas puntuales por Telegram

Para servicios de una sola vez no necesitas tocar el Excel: le escribes al bot.

### Con una frase (lo que usarán los clientes)

Desde el 30-11-2026 el bot entiende una frase, en cualquier orden:

```
factura al rut 13634130-8 por el servicio de reconstrucción año 2024 por un monto de 300000 y envíalo al correo cromero@alterland.cl
```

Lee por palabras clave, sin IA (`src/services/interprete-natural.ts`):

- **RUT** y **correo** se reconocen solos, estén donde estén. Sin guion, el
  RUT solo se acepta pegado a la palabra "rut".
- **Monto**: el número que sigue a "monto", "valor", "$" o "por", o que lleva
  "pesos"/"UF" detrás. Entiende "300 mil" y "1,5 millones". **Sin una de esas
  pistas no toma ningún número** (una glosa puede traer un año): pide el monto.
  Siempre es el **neto**: "IVA incluido", "con IVA", "bruto" o "total" se
  rechazan explicando que hay que mandar el neto; dólares y euros también.
- **Servicio**: lo que sigue a "servicio de", "concepto de" o "por", hasta la
  siguiente palabra clave.
- **Razón social** (solo si el RUT es nuevo): después de "a nombre de" o
  "razón social". Sin comillas. Para un cliente que ya está en el libro basta
  "cliente CLI-022" en vez del RUT; el correo, si viene, es el destinatario
  solo de esa factura.

La regla de diseño es **rechazar explicando, nunca adivinar**: dos RUT en el
mensaje, "cliente X" junto a un RUT, dos montos distintos ("300000, perdón,
350000"), una tarifa ("$30000 la hora") o un RUT referido ("revisión del rut
X") se devuelven como ambiguos. Las dos revisiones de Codex del 30-11-2026
encontraron una docena de lecturas erradas en silencio; cada una tiene su test
en `tests/services/interprete-natural.test.ts`.

Cualquier mensaje que mencione "factura" se encola; el resto recibe la ayuda.
Si falta algo, el bot responde qué entendió y qué le falta, con un ejemplo.
`/factura …` sigue funcionando como forma corta.

### Por WhatsApp (Meta Cloud API)

Mismo flujo que Telegram: el Worker expone `/whatsapp-webhook`. Meta verifica
el webhook con `WHATSAPP_VERIFY_TOKEN` (GET) y firma cada POST con el secreto
de la app (`X-Hub-Signature-256`, verificado contra `WHATSAPP_APP_SECRET`);
sin firma válida no se acepta nada. El teléfono del remitente se resuelve a un
usuario de la plataforma (tabla `usuarios`, columna `whatsapp_phone`) y a su
empresa; un número desconocido se ignora en silencio. Solo se aceptan
mensajes de texto. Las respuestas del bot salen por la misma Cloud API
(`WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID` en el Worker). Ojo: fuera de la ventana
de 24 horas desde el último mensaje del usuario, Meta solo permite plantillas
aprobadas; el enlace de aprobación llega como texto dentro de esa ventana.

### Respaldo con Claude para frases que las reglas no entienden

Si el lector por palabras clave falla y el runner tiene `ANTHROPIC_API_KEY`,
el agente le pide a Claude (`claude-opus-5-5`, salida estructurada) que
EXTRAIGA los campos: RUT, código de cliente, razón social, correo, monto,
moneda y glosa. Claude no decide nada: cada dato extraído tiene que aparecer
literalmente en el mensaje (un RUT, un correo o un monto que no estén se
rechazan), el resultado pasa por el mismo esquema Zod que los demás canales y
la factura sigue necesitando la aprobación humana. La auditoría registra
"interpretada por claude" en el evento de creación. Sin clave, el mensaje de
rechazo es el de las reglas, que dice qué falta.

### Con el comando /factura

```
/factura <cliente> <monto> <descripción>
```

Ejemplos:

- `/factura CLI-022 250000 Asesoría contable julio` — CLP, monto NETO sin IVA
- `/factura "SOCIEDAD PM" 250000 Asesoría contable` — cliente por nombre
- `/factura CLI-025 33,5UF Consultoría especial` — monto en UF del día

El flujo: el bot registra la solicitud → el agente la valida contra
`tblClientes` (el cliente debe existir y estar activo), calcula IVA/UF y crea
la factura `PUNTUAL:...` en `PENDIENTE_APROBACION` → te llega el resumen con
el enlace de aprobación → apruebas → se emite en el próximo ciclo. **Nada se
emite sin tu aprobación**, igual que siempre. Si la solicitud tiene un error
(cliente inexistente, monto malo), el bot te responde explicando qué corregir.

### Factura a un RUT suelto, sin alta previa

Desde el 30-11-2026 el receptor puede venir en el propio mensaje:

```
/factura <rut> <correo> "<razón social>" <monto> <descripción>
```

Ejemplo: `/factura 78123456-7 pagos@fulano.cl "Constructora Fulano SpA" 250000 Asesoría puntual`

- Si el RUT **no está** en `tblClientes`, el agente lo da de alta (igual que
  `/cliente-nuevo`: giro, dirección, comuna y ciudad vacíos, los precarga el
  SII) y crea la factura en el mismo ciclo. **Correo y razón social son
  obligatorios** en ese caso; sin ellos la solicitud se rechaza explicando qué
  falta.
- Si el RUT **ya está**, se usa ese cliente: la razón social del libro manda
  sobre la tipeada (es la que el SII conoce) y el correo del mensaje, si viene,
  es el destinatario **solo de esa factura** —el libro no se toca—. Basta
  `/factura 78123456-7 250000 Asesoría`.
- Correo y razón social pueden ir en cualquier orden después del RUT; el
  primer token que no sea ninguno de los dos es el monto.

Esto no rompe la razón por la que `/cliente-nuevo` nació separado (ver abajo):
el aprobador sigue leyendo una **razón social**, nunca un RUT a secas, porque
para un RUT nuevo se exige en el mensaje y va al payload tal cual. Las otras
defensas siguen: dígito verificador validado antes de tocar nada, y un RUT ya
registrado nunca se duplica.

Requiere la migración `0002_solicitudes_canal.sql` en D1 (columnas `canal` y
`empresa_id` en `solicitudes_facturas`), que se aplica a mano desde
`cloudflare/`:

```bash
npx wrangler d1 migrations apply agente-factura-sii --remote
```

### Clientes nuevos (/cliente-nuevo)

Si el cliente **no existe** en `tblClientes`, `/factura <cliente>` lo rechaza
(con `/factura <rut> …` basta mandar correo y razón social en el mensaje, ver
arriba). Para darlo de alta por separado, también desde el bot:

```
/cliente-nuevo <rut> <correo> <razón social>
```

Ejemplo: `/cliente-nuevo 78123456-7 pagos@fulano.cl Constructora Fulano SpA`

Solo pide esos tres datos. **Giro, dirección, comuna y ciudad quedan vacíos a
propósito**: el formulario del SII los precarga desde el RUT al emitir (el blur
del dígito verificador en `sii-adapter.ts`), y el libro solo los usa como
respaldo.

El alta **no emite ni prepara ninguna factura**. Esa separación es deliberada:
el agente te confirma con qué código y razón social quedó el cliente, y recién
entonces pides la factura con `/factura`. Así lees a quién le estás facturando
**antes** de que exista documento alguno — con un comando único, el mensaje de
aprobación solo podría mostrarte un RUT, y un dedazo en un RUT que igual exista
emite una factura real a un desconocido, que solo se deshace con nota de
crédito.

Dos defensas más: el dígito verificador se valida antes de escribir nada, y un
RUT que ya esté en el libro se rechaza indicándote con qué `cliente_id`
facturarle (un duplicado dejaría a `resolverCliente` ambiguo y sin poder
facturarle a ninguno de los dos).

Configuración (una vez):

1. En Supabase → Edge Functions → Secrets, agregar:
   - `TELEGRAM_BOT_TOKEN` (el mismo token del bot)
   - `TELEGRAM_CHAT_ID` (tu chat id)
   - `TELEGRAM_WEBHOOK_SECRET` (un secreto nuevo: `openssl rand -hex 16`)
2. Registrar el webhook del bot (una sola vez, reemplazando TOKEN y SECRETO):

```bash
curl "https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://ivhvatrfqkrrmnkdjctn.supabase.co/functions/v1/telegram-webhook&secret_token=<SECRETO>"
```

El workflow "Procesar solicitudes de Telegram" corre cada 30 minutos con un
chequeo barato (segundos si no hay solicitudes).

## Cómo se decide el modo (local vs nube)

El mismo código sirve para ambos; el modo se activa por variables de entorno:

| Variable | Efecto |
|---|---|
| `AGENTE_MODO=supabase` + `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` | Auditoría en Postgres y PDFs en el bucket (en vez de SQLite y `cliente/`). Hoy es el plan B: el modo vigente es Cloudflare (`docs/cloudflare.md`) y Supabase solo se activa con `AGENTE_MODO` explícito |
| `AGENTE_CONFIG_JSON` | Configuración desde el entorno (en vez de `.data/config.json`) |
| `GRAPH_CLIENT_SECRET` | Graph con client credentials (en vez de device code) |
| `SII_CLAVE` / `SII_CLAVE_FIRMA` | Claves desde el entorno (en vez del llavero de macOS) |
| `SII_HEADLESS=1` | Navegador del SII sin ventana |

Sin esas variables, todo funciona igual que siempre en tu Mac (SQLite local,
llavero, navegador visible, aprobación por terminal con `APROBAR <id>`).

## Comandos nuevos

| Comando | Efecto |
|---|---|
| `pnpm agent notify` | Envía la solicitud de aprobación remota de cada `PENDIENTE_APROBACION` sin aprobación vigente |
| `pnpm agent emit-approved` | Emite únicamente las facturas con aprobación remota que coincide con el hash actual |

## Seguridad en la nube

- **RLS activo sin políticas**: solo el service role (los workflows y la Edge
  Function) puede leer o escribir; las llaves públicas de Supabase no ven nada.
- **El enlace de aprobación** está firmado (HMAC-SHA256), vence en 48 h, va
  ligado a UNA factura y a UN contenido exacto; si el Excel cambia, no sirve.
  Y abrirlo no aprueba: la aprobación es el botón (un POST), que un prefetch
  de enlaces no envía.
- **Atomicidad servidor**: crear factura y transicionar estado son funciones
  RPC de Postgres con compare-and-swap — mismas garantías que el SQLite local.
- **Bucket privado con `upsert:false`**: un PDF de folio confirmado jamás se
  sobrescribe.
- **Los secretos** viven en GitHub Secrets y en los secrets de Supabase, nunca
  en el código ni en la base.
- **Captcha/MFA jamás se evaden**: sin operador presente, la factura queda en
  `REQUIERE_REVISION` y te enteras por el run fallido + el estado en Excel.

## Datos migrados

La auditoría histórica local (folios 35 y 36, las dos canceladas de julio, sus
eventos, aprobaciones e intentos de correo) ya fue copiada a Supabase el
25-07-2026. El SQLite local sigue existiendo y sigue siendo válido para el modo
local, pero desde la migración **la nube es la fuente de verdad** si operas con
los workflows.

## Consumo de minutos de Actions (repo privado)

- `prepare-notify`: 1 run diario ≈ 2 min → ~60 min/mes.
- `emit-approved`: 24 runs diarios, casi todos solo el gate (<1 min) → ~700
  min/mes en el peor caso.

El plan gratuito de GitHub incluye 2.000 min/mes; el margen es holgado. Si
quieres reducirlo, baja la frecuencia del cron de `emit-approved`.
