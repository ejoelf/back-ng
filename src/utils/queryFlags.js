// ?images=0 omite fotos/imágenes (data URLs de hasta ~2 MB cada una) en
// listados que no las muestran: reserva, gestión de turno, agenda, caja.
// Sin el parámetro se mantiene la respuesta completa (compatibilidad).
export function wantsImages(query) {
  return String(query?.images ?? "1").trim() !== "0";
}
