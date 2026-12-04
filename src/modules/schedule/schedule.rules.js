// Reglas puras de horario: franja efectiva por fecha y generación de turnos.
// No acceden a la base; se comparten entre disponibilidad pública, validación
// del alta/reprogramación y la agenda privada para que todas usen el mismo criterio.
import {
  BUSINESS_TZ,
  combineBusinessDateAndTime,
  parseDateStrInBusinessTz,
} from "../../utils/datetime.js";

export const DEFAULT_OPEN_DAYS = [2, 3, 4, 5, 6]; // Mar..Sáb
export const DEFAULT_INTERVALS = [
  { start: "09:00", end: "12:30" },
  { start: "16:00", end: "20:30" },
];
export const SLOT_STEP_MINUTES = 30;

function hmToMin(hm) {
  const [h, m] = String(hm || "").split(":").map(Number);
  return h * 60 + m;
}

function minToHM(total) {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function isHHMM(v) {
  return /^\d{2}:\d{2}$/.test(String(v || "").trim());
}

/**
 * Ordena y une franjas que se superponen o se tocan (09:00-12:30 + 12:30-16:00
 * => 09:00-16:00). Así un servicio puede ocupar dos franjas contiguas que Nico
 * cargó por separado. Descarta franjas mal formadas.
 */
export function mergeIntervals(intervals) {
  const list = (Array.isArray(intervals) ? intervals : [])
    .filter((i) => isHHMM(i?.start) && isHHMM(i?.end))
    .map((i) => ({ s: hmToMin(i.start), e: hmToMin(i.end) }))
    .filter((i) => i.e > i.s)
    .sort((a, b) => a.s - b.s);

  const out = [];
  for (const cur of list) {
    const last = out[out.length - 1];
    if (last && cur.s <= last.e) {
      last.e = Math.max(last.e, cur.e);
    } else {
      out.push({ ...cur });
    }
  }

  return out.map((i) => ({ start: minToHM(i.s), end: minToHM(i.e) }));
}

export function getWeeklySchedule(business, staff) {
  const override = staff?.scheduleOverrideJson;

  if (override && Array.isArray(override.intervals) && override.intervals.length > 0) {
    return {
      source: "staff",
      openDays: Array.isArray(override.openDays) ? override.openDays : DEFAULT_OPEN_DAYS,
      intervals: override.intervals,
    };
  }

  const raw = business?.scheduleJson || {};
  const intervals = Array.isArray(raw.intervals) && raw.intervals.length > 0
    ? raw.intervals
    : DEFAULT_INTERVALS;

  return {
    source: "business",
    openDays: Array.isArray(raw.openDays) ? raw.openDays : DEFAULT_OPEN_DAYS,
    intervals,
  };
}

/**
 * Franja efectiva de una fecha. Prioridad: excepción por fecha (special day)
 * sobre horario semanal del staff, y éste sobre el del negocio.
 * Devuelve { open, source, intervals } con las franjas ya unidas.
 */
export function getEffectiveDaySchedule({ business, staff, specialDay, dateStr, zone = BUSINESS_TZ }) {
  if (specialDay) {
    if (specialDay.open === false) {
      return { open: false, source: "special_day", intervals: [] };
    }
    if (specialDay.open === true) {
      const intervals = mergeIntervals(specialDay.intervalsJson);
      return { open: intervals.length > 0, source: "special_day", intervals };
    }
  }

  const weekly = getWeeklySchedule(business, staff);
  const dow = parseDateStrInBusinessTz(dateStr, zone).weekday % 7; // 0=Dom

  if (!weekly.openDays.map(Number).includes(dow)) {
    return { open: false, source: weekly.source, intervals: [] };
  }

  const intervals = mergeIntervals(weekly.intervals);
  return { open: intervals.length > 0, source: weekly.source, intervals };
}

function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

/**
 * ¿El turno [startDt, endDt) cabe completo dentro de alguna franja del día?
 * startDt/endDt son DateTime de Luxon en la zona del negocio.
 */
export function fitsInIntervals({ dateStr, startDt, endDt, intervals, zone = BUSINESS_TZ }) {
  return mergeIntervals(intervals).some((intv) => {
    const s = combineBusinessDateAndTime(dateStr, intv.start, zone);
    const e = combineBusinessDateAndTime(dateStr, intv.end, zone);
    return startDt >= s && endDt <= e;
  });
}

/**
 * Genera los turnos libres de un día: inicio cada 30 min (:00/:30), el servicio
 * debe caber entero en la franja, no puede chocar con ocupados y, si es hoy,
 * no puede haber empezado.
 * busy: [{ startAt: Date, endAt: Date }]
 */
export function generateSlots({ dateStr, intervals, durationMin, busy = [], now, zone = BUSINESS_TZ }) {
  const duration = Number(durationMin) > 0 ? Number(durationMin) : SLOT_STEP_MINUTES;
  const slots = [];

  for (const intv of mergeIntervals(intervals)) {
    const intervalStart = combineBusinessDateAndTime(dateStr, intv.start, zone);
    const intervalEnd = combineBusinessDateAndTime(dateStr, intv.end, zone);

    // Primer inicio alineado a :00/:30 dentro de la franja.
    let current = intervalStart;
    const rem = current.minute % SLOT_STEP_MINUTES;
    if (rem !== 0) current = current.plus({ minutes: SLOT_STEP_MINUTES - rem });

    while (current < intervalEnd) {
      const slotEnd = current.plus({ minutes: duration });
      const startUTC = current.toUTC().toJSDate();
      const endUTC = slotEnd.toUTC().toJSDate();

      const fits = slotEnd <= intervalEnd;
      const notPast = !now || current >= now;
      const free = !busy.some((b) => overlaps(startUTC, endUTC, b.startAt, b.endAt));

      if (fits && notPast && free) {
        slots.push({
          startAt: startUTC.toISOString(),
          endAt: endUTC.toISOString(),
          label: current.toFormat("HH:mm"),
        });
      }

      current = current.plus({ minutes: SLOT_STEP_MINUTES });
    }
  }

  return slots;
}
