# Modo nube en Cloudflare (reemplaza a Supabase)

Desde el 15-10-2026 el modo nube corre en Cloudflare en vez de Supabase. El
flujo es el mismo de [nube.md](nube.md) (GitHub Actions + aprobación desde el
teléfono). Lo único que cambia es dónde viven los datos:

| Antes (Supabase) | Ahora (Cloudflare) |
|---|---|
| Postgres (6 tablas + vista `facturas_aprobadas_pendientes`) | **D1** `agente-factura-sii` (mismo esquema en SQLite: `cloudflare/migrations/0001_esquema_auditoria.sql`) |
| RPC `crear_factura` / `registrar_transicion` | Endpoints del Worker `/api/crear-factura` y `/api/registrar-transicion` (batch atómico con el mismo compare-and-swap) |
| Edge Function `aprobar` | Worker `/aprobar`: el GET muestra la factura y el botón, el POST del botón confirma (abrir el enlace no aprueba) |
| Edge Function `telegram-webhook` | Worker `POST /telegram-webhook` |
| Storage, bucket privado `facturas` | **R2** `agente-factura-sii-facturas` (mismas claves; PUT nunca sobrescribe) |
| `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` | `CF_API_URL` + `CF_API_TOKEN` |

El agente nunca toca D1/R2 directamente: habla con la API privada del Worker
(`/api/*`, protegida con `Authorization: Bearer AGENT_API_TOKEN`). Solo el
Worker tiene acceso a la base y al bucket. Desde el 30-11-2026 esa API **no
acepta SQL**: el agente pide consultas **por nombre** (`POST /api/consulta
{ consulta, params }`) y el SQL vive en `cloudflare/src/consultas.ts`; un
nombre que no esté en el catálogo responde 400. Antes existía `/api/query`
con SQL libre, con lo que el token del agente equivalía a acceso total a D1.
Agregar una consulta es agregarla al catálogo y a
`src/store/consultas-nombradas.ts` (una prueba exige que calcen).

**Datos ya migrados:** las 6 tablas se copiaron a D1 el 15-10-2026 (25
facturas, 29 líneas, 163 eventos, 23 aprobaciones, 24 intentos de correo) y se
verificaron con un checksum idéntico al de Supabase. Los `pdf_path` históricos
`supabase://facturas/...` se dejan tal cual: el almacén R2 los lee con la misma
clave.

## Puesta en marcha (una sola vez)

### 1. Activar R2

Cloudflare Dashboard → **R2 Object Storage** → *Get started* / *Purchase R2
Plan* (el plan gratuito incluye 10 GB; pide medio de pago aunque no cobre).
Después crear el bucket:

```bash
cd cloudflare
npm install
npx wrangler login
npx wrangler r2 bucket create agente-factura-sii-facturas
```

### 2. Desplegar el Worker

```bash
npx wrangler deploy
```

Anota la URL que imprime, del tipo
`https://agente-factura-sii.<tu-subdominio>.workers.dev`.

Las siguientes veces **no hace falta la terminal**: Actions → **"Desplegar
Worker"** → *Run workflow*. Es solo manual (un `git push` no despliega) y
comparte el grupo `facturacion-sii`, así que espera a que termine cualquier
emisión en curso antes de tocar el Worker. Necesita el secreto
`CLOUDFLARE_API_TOKEN` del paso 4. Ojo: no aplica migraciones de D1.

### 3. Secretos del Worker

```bash
openssl rand -hex 32      # → AGENT_API_TOKEN (nuevo)
npx wrangler secret put AGENT_API_TOKEN
npx wrangler secret put APPROVAL_SECRET          # el MISMO valor que ya está en GitHub
npx wrangler secret put TELEGRAM_BOT_TOKEN       # el mismo del bot
npx wrangler secret put TELEGRAM_CHAT_ID         # el mismo chat id
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET  # el mismo (o uno nuevo con openssl rand -hex 16)
openssl rand -hex 32      # → EDIG_API_TOKEN (token de Control Contable para /api/v1; en Fly va como FACTURACION_API_TOKEN)
npx wrangler secret put EDIG_API_TOKEN
npx wrangler secret put WHATSAPP_VERIFY_TOKEN     # lo que se pega en Meta al registrar el webhook
npx wrangler secret put WHATSAPP_APP_SECRET       # "App secret" de la app de Meta (firma cada POST)
npx wrangler secret put WHATSAPP_TOKEN            # token permanente del usuario de sistema de Meta
npx wrangler secret put WHATSAPP_PHONE_ID         # id del número de WhatsApp Business
```

Los cuatro `WHATSAPP_*` solo hacen falta si se usa WhatsApp; sin ellos el
webhook responde 401 y Telegram sigue igual.

### 4. GitHub Secrets

Repo → Settings → Secrets and variables → Actions:

| Secreto | Valor |
|---|---|
| `CF_API_URL` | La URL del paso 2 (sin `/` final) |
| `CF_API_TOKEN` | El `AGENT_API_TOKEN` del paso 3 |
| `APPROVAL_URL` | **Cambiar** a `<CF_API_URL>/aprobar` |
| `CLOUDFLARE_API_TOKEN` | Token de API de Cloudflare (dash → My Profile → API Tokens → plantilla *Edit Cloudflare Workers*, acotado a esta cuenta). Solo lo usa el workflow "Desplegar Worker" |
| `CLOUDFLARE_ACCOUNT_ID` | Opcional: solo si el token ve más de una cuenta (wrangler no puede elegir sola en modo no interactivo) |
| `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID`, `WHATSAPP_TO` | Solo con WhatsApp: los mismos de Meta, para que `notify` y `procesar-solicitudes` respondan por ese canal (`WHATSAPP_TO` es el número del operador para el canal global) |
| `ANTHROPIC_API_KEY` | Opcional: respaldo con Claude para las frases que las reglas no entienden ([nube.md](nube.md)) |

Los secretos `SUPABASE_*` se mantienen solo hasta terminar el paso 5.

### 5. Copiar los PDFs a R2

Actions → **"Migrar PDFs a R2"** → *Run workflow*. Copia los 20 PDFs del bucket
de Supabase a R2 y verifica el SHA-256 de cada uno. Debe terminar con
`"fallas": []`. Es idempotente: se puede repetir.

### 6. Re-apuntar el bot de Telegram

```bash
curl "https://api.telegram.org/bot<TOKEN>/setWebhook?url=<CF_API_URL>/telegram-webhook&secret_token=<TELEGRAM_WEBHOOK_SECRET>"
```

### 7. Probar

1. `curl -H "Authorization: Bearer <CF_API_TOKEN>" <CF_API_URL>/api/gate/aprobadas-pendientes` → `[]`.
2. Actions → "Emitir aprobadas" → *Run workflow*: el gate debe responder `[]` y terminar sin emitir.
3. Escribirle `/ayuda` al bot: debe contestar con la ayuda.

### 8. Apagar Supabase

Cuando el ciclo del día 25 haya funcionado en Cloudflare:

- Borrar los secretos `SUPABASE_URL` y `SUPABASE_SERVICE_ROLE_KEY` de GitHub.
- Pausar o eliminar el proyecto `agente-factura-sii` en Supabase.

## Maestros en D1 (multi-emisor, desde el 30-11-2026)

Desde la etapa 2b del plan multi-emisor las empresas emisoras, sus clientes y
sus cobros recurrentes viven en D1 (migración `0003_maestros_multiempresa.sql`:
tablas `empresas`, `clientes` con clave `(empresa_id, cliente_id)` y
`cobros_recurrentes`, más la columna `empresa_id` en `invoice_runs`). El libro
de OneDrive queda como herramienta de carga y como modo local.

| Variable | Efecto |
|---|---|
| `AGENTE_MAESTROS` ausente | D1 en modo Cloudflare, libro en local |
| `AGENTE_MAESTROS=excel` | Mantiene el libro como maestro también en la nube (transición) |
| `AGENTE_MAESTROS=d1` | Exige el modo Cloudflare; útil para forzarlo en local con credenciales |

Con los maestros en D1 no hay espejo `tblFacturas` (la auditoría ya es la
vista) y el preflight deja de exigir el libro; Graph sigue haciendo falta para
el correo.

Puesta en marcha, una sola vez y en este orden:

1. `cd cloudflare && npx wrangler d1 migrations apply agente-factura-sii --remote`
   (aplica la 0003, la 0004 y la 0005; la columna `empresa_id` se rellena desde los payloads).
2. Desplegar el Worker (Actions → "Desplegar Worker").
3. Con `AGENTE_MAESTROS=excel` todavía vigente, `pnpm agent sync-maestros`
   copia el libro a D1 (upserts: se puede repetir). Cada cliente del libro
   queda bajo todas las empresas activas del libro, porque el libro no
   distingue empresa.
4. Quitar `AGENTE_MAESTROS` (o ponerlo en `d1`) y verificar con
   `pnpm agent prepare --mode simulation --date <fecha>` que prepara lo mismo.
5. Empresas nuevas: `pnpm agent empresa-nueva --id EMP-002 --rut … --razon-social … --email-remitente … --email-copia … [--ciudad …]`.
   Antes de emitir por ella, el operador debe ser usuario autorizado de esa
   empresa en el SII y un `preview-sii` debe mostrar el formulario con su RUT.

## Usuarios y aprobadores por empresa (desde el 30-11-2026)

Migración `0004_usuarios_membresias.sql`: tablas `usuarios` (nombre, RUT,
correo, chat de Telegram, teléfono de WhatsApp) y `membresias`
(`usuario_id`, `empresa_id`, rol `SOLICITANTE` o `APROBADOR`), más
`usuario_id` en `solicitudes_facturas`.

- **Quién pide**: el webhook resuelve el chat (o el teléfono) a un usuario y
  a sus empresas `SOLICITANTE`. Con una sola empresa, la solicitud es de esa;
  con varias, el mensaje tiene que nombrarla (`EMP-002: factura al rut …`) o
  el bot pide aclarar. Un chat desconocido se ignora en silencio. El chat de
  `TELEGRAM_CHAT_ID` (el del operador) sigue funcionando sin usuario, con la
  empresa sin fijar (vale solo mientras haya una empresa activa).
- **Quién aprueba**: `notify` manda a cada `APROBADOR` de la empresa su propio
  enlace, por su canal (Telegram, WhatsApp o correo), con su usuario dentro
  del token. `/aprobar` exige que el token sea de un aprobador **vigente** de
  la empresa de la factura (desactivarlo invalida sus enlaces, aunque fuera el
  único) y registra `actor = usuario:<id>`. La regla legada es explícita y la
  comparten `notify` y `/aprobar`: solo una empresa **sin ningún aprobador
  configurado** (activo o no) sigue en el modo de un solo emisor, con el
  enlace al chat del operador. Una empresa con aprobadores todos inactivos no
  recibe enlace: el operador recibe un aviso sin token. Una factura sin
  empresa (ni en la columna ni en el payload) no se puede aprobar.
- **WhatsApp**: `/whatsapp-webhook` (GET de verificación con
  `WHATSAPP_VERIFY_TOKEN`; POST firmado con `WHATSAPP_APP_SECRET`), mismo
  núcleo que Telegram resolviendo el teléfono (`usuarios.whatsapp_phone`).
  Respuestas por la Cloud API con `WHATSAPP_TOKEN` + `WHATSAPP_PHONE_ID`.
  Meta reintenta la entrega si no recibe 200 a tiempo, y dos entregas pueden
  llegar a la vez: la migración `0005_solicitudes_origen.sql` agrega
  `origen_id` único a `solicitudes_facturas` y el webhook encola con
  `INSERT OR IGNORE` sobre `whatsapp:<wamid>` (Telegram, `telegram:<update_id>`),
  así un reintento nunca deja dos solicitudes. Si el encolado falla, el
  webhook responde 500 a propósito para que Meta lo reintente.
- Las respuestas del agente (rechazos, altas) vuelven al chat o teléfono de
  quien escribió, no al canal del operador. Para eso el workflow "Procesar
  solicitudes" necesita los mismos secretos `WHATSAPP_TOKEN` y
  `WHATSAPP_PHONE_ID` en GitHub (y `ANTHROPIC_API_KEY` si se quiere el
  respaldo con Claude).

Alta de un cliente de CTA, en orden:

```bash
pnpm agent empresa-nueva --id EMP-002 --rut 76.543.210-3 --razon-social "Segunda SpA" --email-remitente facturas@cta.cl --email-copia copia@segunda.cl
pnpm agent usuario-nuevo --nombre "Ana Pérez" --telegram 123456789 --email ana@segunda.cl
pnpm agent membresia --usuario 1 --empresa EMP-002 --roles APROBADOR,SOLICITANTE
pnpm agent usuarios
```

El chat de Telegram de un usuario se obtiene pidiéndole que le escriba al bot
y leyendo `message.chat.id` en el log del Worker, o con `@userinfobot`.

La lista completa de pasos para dar de alta una empresa (autorización en el
SII, `preview-sii`, aprobadores, prueba real con el RCV de esa empresa) está
en [multiempresa.md](multiempresa.md).

## Importante: hacer el corte antes del próximo ciclo

D1 tiene una copia de Supabase tomada el 15-10-2026. Los workflows que hoy
están en GitHub siguen usando Supabase hasta que subas estos cambios
(`git push`); desde ese momento, y mientras falten los secretos `CF_*`, no
hacen nada (terminan en el chequeo de configuración). Haz el corte completo
(pasos 1–7) antes del ciclo del 25. Si algo alcanzó a escribirse en Supabase
después del 15-10 (otra factura, una aprobación, un `/factura`), hay que
volver a copiar esas filas a D1 antes de operar en Cloudflare.

## Volver a Supabase (plan B)

El código de Supabase sigue en el repo, pero **ya no se elige por omisión**:
hay que fijar `AGENTE_MODO=supabase` (y tener `SUPABASE_URL` +
`SUPABASE_SERVICE_ROLE_KEY`). Sin esa variable, encontrar credenciales de
Supabase sin las de Cloudflare es un error, no un plan B silencioso. Y un par
incompleto de cualquiera de los dos (`CF_API_*` o `SUPABASE_*`) también lanza:
perder media credencial no debe desviar la escritura a otra fuente de verdad
(ver `esNubeCloudflare` / `esNubeSupabase` en `src/cli/entorno.ts`).
Para volver también hay que revertir los gates de los workflows.

## Costos

Con el volumen actual (unas 10 facturas al mes) todo cabe en los planes
gratuitos: Workers (100.000 solicitudes/día), D1 (5 GB y 5 millones de
lecturas/día) y R2 (10 GB). La diferencia práctica con Supabase Free es que
**D1 no se pausa por inactividad**.
