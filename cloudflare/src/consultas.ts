// cloudflare/src/consultas.ts
// Catálogo de las consultas que el agente puede pedirle al Worker por nombre
// (`POST /api/consulta { consulta, params }`). Reemplaza al antiguo
// `/api/query`, que aceptaba SQL arbitrario: con ese endpoint el token del
// agente equivalía a acceso total a D1 (leer y borrar cualquier tabla, incluida
// `approvals`). Ahora el token solo puede ejecutar lo que está escrito aquí,
// siempre parametrizado. Agregar una consulta es agregarla a esta lista (y a
// `src/store/consultas-nombradas.ts`, que la prueba mantiene igual).
const COLUMNAS_USUARIO = 'id, nombre, rut, email, telegram_chat_id, whatsapp_phone, activo';

export const CONSULTAS = {
  // Auditoría (audit-store-cloudflare.ts). crear-factura y registrar-transicion
  // siguen siendo endpoints propios porque son batches atómicos con CAS.
  factura_ids: 'SELECT factura_id FROM invoice_runs ORDER BY factura_id',
  factura_por_id: 'SELECT factura_id, estado, payload_json, payload_hash, folio_sii, pdf_path FROM invoice_runs WHERE factura_id = ?',
  lineas_de_factura:
    `SELECT cobro_id, descripcion, moneda, monto_neto_original, cantidad, precio_unitario_clp, total_linea_clp
     FROM invoice_lines WHERE factura_id = ? ORDER BY cobro_id`,
  eventos_de_factura: 'SELECT factura_id, desde, hacia, detalle, creado_en FROM state_events WHERE factura_id = ? ORDER BY id',
  registrar_aprobacion:
    `INSERT INTO approvals (factura_id, actor, payload_hash, aprobado_en) VALUES (?, ?, ?, ?)
     ON CONFLICT(factura_id) DO UPDATE SET actor = excluded.actor, payload_hash = excluded.payload_hash, aprobado_en = excluded.aprobado_en`,
  aprobacion_de_factura: 'SELECT actor, payload_hash, aprobado_en FROM approvals WHERE factura_id = ?',
  registrar_intento_correo: 'INSERT INTO email_attempts (factura_id, exito, detalle) VALUES (?, ?, ?)',
  intentos_correo_de_factura: 'SELECT exito, detalle FROM email_attempts WHERE factura_id = ? ORDER BY id',
  facturas_en_emision: "SELECT factura_id FROM invoice_runs WHERE estado = 'EMITIENDO' ORDER BY factura_id",
  guardar_folio: 'UPDATE invoice_runs SET folio_sii = ? WHERE factura_id = ?',
  guardar_ruta_pdf: 'UPDATE invoice_runs SET pdf_path = ? WHERE factura_id = ?',
  pdfs_con_prefijo: 'SELECT pdf_path FROM invoice_runs WHERE pdf_path LIKE ? ORDER BY pdf_path',

  // Solicitudes de factura puntual (solicitudes-cloudflare.ts).
  solicitudes_nuevas: "SELECT id, chat_id, texto, empresa_id, canal FROM solicitudes_facturas WHERE estado = 'NUEVA' ORDER BY id",
  solicitud_procesada: "UPDATE solicitudes_facturas SET estado = 'PROCESADA', factura_id = ?, procesado_en = ? WHERE id = ?",
  solicitud_rechazada: "UPDATE solicitudes_facturas SET estado = 'RECHAZADA', error = ?, procesado_en = ? WHERE id = ?",

  // Maestros (maestros-d1.ts).
  empresas: 'SELECT empresa_id, rut, razon_social, email_remitente, email_copia, tipo_venta, tipo_compra, ciudad_emisor, activo FROM empresas ORDER BY empresa_id',
  clientes_de_empresa:
    'SELECT cliente_id, rut, razon_social, nombre_carpeta, email_facturacion, giro, direccion, comuna, ciudad, activo FROM clientes WHERE empresa_id = ? ORDER BY cliente_id',
  cobros:
    'SELECT cobro_id, empresa_id, cliente_id, descripcion_servicio, moneda, monto_neto, cantidad, frecuencia, dia_emision, forma_pago, dias_vencimiento, fecha_inicio, fecha_fin, activo FROM cobros_recurrentes ORDER BY empresa_id, cobro_id',
  insertar_cliente:
    `INSERT INTO clientes (empresa_id, cliente_id, rut, razon_social, nombre_carpeta, email_facturacion, giro, direccion, comuna, ciudad, activo)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  guardar_empresa:
    `INSERT INTO empresas (empresa_id, rut, razon_social, email_remitente, email_copia, tipo_venta, tipo_compra, ciudad_emisor, activo)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(empresa_id) DO UPDATE SET rut = excluded.rut, razon_social = excluded.razon_social,
       email_remitente = excluded.email_remitente, email_copia = excluded.email_copia, tipo_venta = excluded.tipo_venta,
       tipo_compra = excluded.tipo_compra, ciudad_emisor = excluded.ciudad_emisor, activo = excluded.activo`,
  guardar_cliente:
    `INSERT INTO clientes (empresa_id, cliente_id, rut, razon_social, nombre_carpeta, email_facturacion, giro, direccion, comuna, ciudad, activo)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(empresa_id, cliente_id) DO UPDATE SET rut = excluded.rut, razon_social = excluded.razon_social,
       nombre_carpeta = excluded.nombre_carpeta, email_facturacion = excluded.email_facturacion, giro = excluded.giro,
       direccion = excluded.direccion, comuna = excluded.comuna, ciudad = excluded.ciudad, activo = excluded.activo`,
  guardar_cobro:
    `INSERT INTO cobros_recurrentes (cobro_id, empresa_id, cliente_id, descripcion_servicio, moneda, monto_neto, cantidad, frecuencia,
       dia_emision, forma_pago, dias_vencimiento, fecha_inicio, fecha_fin, activo)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(empresa_id, cobro_id) DO UPDATE SET cliente_id = excluded.cliente_id, descripcion_servicio = excluded.descripcion_servicio,
       moneda = excluded.moneda, monto_neto = excluded.monto_neto, cantidad = excluded.cantidad, frecuencia = excluded.frecuencia,
       dia_emision = excluded.dia_emision, forma_pago = excluded.forma_pago, dias_vencimiento = excluded.dias_vencimiento,
       fecha_inicio = excluded.fecha_inicio, fecha_fin = excluded.fecha_fin, activo = excluded.activo`,

  // Usuarios y membresías (usuarios-d1.ts).
  aprobadores_de_empresa:
    `SELECT ${COLUMNAS_USUARIO.split(', ').map((c) => `u.${c}`).join(', ')} FROM usuarios u
     JOIN membresias m ON m.usuario_id = u.id
     WHERE m.empresa_id = ? AND m.rol = 'APROBADOR' ORDER BY u.id`,
  crear_usuario: `INSERT INTO usuarios (nombre, rut, email, telegram_chat_id, whatsapp_phone) VALUES (?, ?, ?, ?, ?) RETURNING ${COLUMNAS_USUARIO}`,
  empresa_existe: 'SELECT 1 AS x FROM empresas WHERE empresa_id = ?',
  agregar_membresia: 'INSERT OR IGNORE INTO membresias (usuario_id, empresa_id, rol) VALUES (?, ?, ?)',
  usuarios: `SELECT ${COLUMNAS_USUARIO} FROM usuarios ORDER BY id`,
  membresias: 'SELECT usuario_id, empresa_id, rol FROM membresias ORDER BY usuario_id, empresa_id, rol',
  desactivar_usuario: 'UPDATE usuarios SET activo = 0 WHERE id = ?',
} as const satisfies Record<string, string>;

export type NombreConsulta = keyof typeof CONSULTAS;

export function esNombreConsulta(valor: unknown): valor is NombreConsulta {
  return typeof valor === 'string' && Object.prototype.hasOwnProperty.call(CONSULTAS, valor);
}
