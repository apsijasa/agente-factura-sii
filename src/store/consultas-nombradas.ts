// src/store/consultas-nombradas.ts
// Nombres de las consultas que el Worker acepta en `POST /api/consulta`. El
// SQL vive en cloudflare/src/consultas.ts (solo el Worker toca D1); aquí solo
// los nombres, para que el compilador rechace un nombre que no existe. La
// prueba tests/cloudflare/consultas.test.ts exige que las dos listas calcen.
export const NOMBRES_CONSULTA = [
  'factura_ids', 'factura_por_id', 'lineas_de_factura', 'eventos_de_factura', 'registrar_aprobacion', 'aprobacion_de_factura', 'registrar_intento_correo',
  'intentos_correo_de_factura', 'facturas_en_emision', 'guardar_folio', 'guardar_ruta_pdf', 'pdfs_con_prefijo',
  'solicitudes_nuevas', 'solicitud_procesada', 'solicitud_rechazada',
  'empresas', 'clientes_de_empresa', 'cobros', 'insertar_cliente', 'guardar_empresa', 'guardar_cliente', 'guardar_cobro',
  'aprobadores_de_empresa', 'crear_usuario', 'empresa_existe', 'agregar_membresia', 'usuarios', 'membresias', 'desactivar_usuario',
] as const;

export type NombreConsulta = (typeof NOMBRES_CONSULTA)[number];
