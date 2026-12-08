// Pruebas unitarias de las reglas de horario (sin base de datos).
import { test } from "node:test";
import assert from "node:assert/strict";
import { DateTime } from "luxon";
import {
  mergeIntervals,
  getEffectiveDaySchedule,
  generateSlots,
  fitsInIntervals,
} from "../src/modules/schedule/schedule.rules.js";

const TZ = "America/Argentina/Cordoba";
const business = {
  scheduleJson: {
    openDays: [2, 3, 4, 5, 6],
    intervals: [
      { start: "09:00", end: "12:30" },
      { start: "16:00", end: "20:30" },
    ],
  },
};
const TUESDAY = "2026-12-08";
const SUNDAY = "2026-12-13";

const labels = (slots) => slots.map((s) => s.label);

test("mergeIntervals une franjas contiguas y superpuestas", () => {
  assert.deepEqual(
    mergeIntervals([
      { start: "16:00", end: "20:30" },
      { start: "09:00", end: "12:30" },
      { start: "12:30", end: "16:00" },
    ]),
    [{ start: "09:00", end: "20:30" }]
  );
  assert.deepEqual(mergeIntervals([{ start: "10:00", end: "09:00" }, { start: "x", end: "y" }]), []);
});

test("día habitual: siesta cerrada fuera de las opciones", () => {
  const day = getEffectiveDaySchedule({ business, staff: null, specialDay: null, dateStr: TUESDAY });
  assert.equal(day.open, true);
  const slots = generateSlots({ dateStr: TUESDAY, intervals: day.intervals, durationMin: 30 });
  assert.ok(labels(slots).includes("12:00"));
  assert.ok(!labels(slots).includes("12:30"));
  assert.ok(!labels(slots).includes("14:00"));
  assert.ok(labels(slots).includes("16:00"));
  assert.equal(labels(slots).at(-1), "20:00");
});

test("apertura puntual de siesta por fecha (feriado como caso de uso)", () => {
  const specialDay = {
    open: true,
    intervalsJson: [
      { start: "09:00", end: "12:30" },
      { start: "12:30", end: "16:00" },
      { start: "16:00", end: "20:30" },
    ],
  };
  const day = getEffectiveDaySchedule({ business, staff: null, specialDay, dateStr: TUESDAY });
  assert.equal(day.source, "special_day");
  const slots = generateSlots({ dateStr: TUESDAY, intervals: day.intervals, durationMin: 30 });
  for (const hm of ["12:30", "13:00", "13:30", "14:00", "15:30"]) {
    assert.ok(labels(slots).includes(hm), `falta ${hm}`);
  }
  // Un servicio de 50 min a las 12:00 cruza el límite entre franjas contiguas.
  const long = generateSlots({ dateStr: TUESDAY, intervals: day.intervals, durationMin: 50 });
  assert.ok(labels(long).includes("12:00"));
});

test("excepción cerrada y día no laborable", () => {
  assert.equal(
    getEffectiveDaySchedule({ business, specialDay: { open: false, intervalsJson: [] }, dateStr: TUESDAY }).open,
    false
  );
  assert.equal(getEffectiveDaySchedule({ business, specialDay: null, dateStr: SUNDAY }).open, false);
  // Apertura puntual de un domingo
  const sunday = getEffectiveDaySchedule({
    business,
    specialDay: { open: true, intervalsJson: [{ start: "10:00", end: "13:00" }] },
    dateStr: SUNDAY,
  });
  assert.deepEqual(sunday.intervals, [{ start: "10:00", end: "13:00" }]);
});

test("override semanal del staff tiene prioridad sobre el negocio, la excepción sobre ambos", () => {
  const staff = { scheduleOverrideJson: { openDays: [1], intervals: [{ start: "08:00", end: "10:00" }] } };
  assert.equal(getEffectiveDaySchedule({ business, staff, dateStr: TUESDAY }).open, false);
  const withSpecial = getEffectiveDaySchedule({
    business,
    staff,
    specialDay: { open: true, intervalsJson: [{ start: "13:00", end: "15:00" }] },
    dateStr: TUESDAY,
  });
  assert.deepEqual(withSpecial.intervals, [{ start: "13:00", end: "15:00" }]);
});

test("dos tramos y una pausa: servicios que exceden el tramo quedan fuera", () => {
  const intervals = [
    { start: "09:00", end: "12:30" },
    { start: "16:00", end: "20:30" },
  ];
  const slots = generateSlots({ dateStr: TUESDAY, intervals, durationMin: 60 });
  assert.ok(labels(slots).includes("11:30"));
  assert.ok(!labels(slots).includes("12:00")); // 12:00-13:00 excede el tramo
  assert.ok(labels(slots).includes("19:30"));
  assert.ok(!labels(slots).includes("20:00"));
  assert.ok(!labels(slots).some((l) => l >= "12:30" && l < "16:00"));
});

test("ocupados y bloqueos excluyen turnos; hoy no se ofrecen horarios pasados", () => {
  const intervals = [{ start: "09:00", end: "12:00" }];
  const busy = [
    {
      startAt: DateTime.fromISO(`${TUESDAY}T10:00`, { zone: TZ }).toUTC().toJSDate(),
      endAt: DateTime.fromISO(`${TUESDAY}T10:30`, { zone: TZ }).toUTC().toJSDate(),
    },
  ];
  const now = DateTime.fromISO(`${TUESDAY}T09:10`, { zone: TZ });
  const slots = generateSlots({ dateStr: TUESDAY, intervals, durationMin: 30, busy, now });
  assert.deepEqual(labels(slots), ["09:30", "10:30", "11:00", "11:30"]);
});

test("franja que no empieza en :00/:30 se alinea al siguiente inicio válido", () => {
  const slots = generateSlots({ dateStr: TUESDAY, intervals: [{ start: "09:15", end: "10:30" }], durationMin: 30 });
  assert.deepEqual(labels(slots), ["09:30", "10:00"]);
});

test("fecha y hora en zona del negocio: 13:30 ART = 16:30Z", () => {
  const slots = generateSlots({ dateStr: TUESDAY, intervals: [{ start: "13:30", end: "14:00" }], durationMin: 30 });
  assert.equal(slots[0].startAt, "2026-12-08T16:30:00.000Z");
  // Un turno 21:30 ART cae al día siguiente en UTC, pero pertenece al día local.
  const late = generateSlots({ dateStr: TUESDAY, intervals: [{ start: "21:30", end: "22:00" }], durationMin: 30 });
  assert.equal(late[0].startAt, "2026-12-09T00:30:00.000Z");
});

test("fitsInIntervals exige que el servicio quepa completo", () => {
  const intervals = [{ start: "09:00", end: "12:30" }];
  const at = (hm) => DateTime.fromISO(`${TUESDAY}T${hm}`, { zone: TZ });
  assert.equal(fitsInIntervals({ dateStr: TUESDAY, startDt: at("12:00"), endDt: at("12:30"), intervals }), true);
  assert.equal(fitsInIntervals({ dateStr: TUESDAY, startDt: at("12:00"), endDt: at("12:50"), intervals }), false);
  assert.equal(fitsInIntervals({ dateStr: TUESDAY, startDt: at("13:30"), endDt: at("14:00"), intervals }), false);
});

test("franjas repetidas en una excepción no duplican horarios (caso real 14/12)", () => {
  const specialDay = {
    open: true,
    intervalsJson: [
      { start: "16:00", end: "20:30" },
      { start: "16:00", end: "20:30" },
    ],
  };
  const day = getEffectiveDaySchedule({ business, specialDay, dateStr: "2026-12-14" });
  const slots = generateSlots({ dateStr: "2026-12-14", intervals: day.intervals, durationMin: 30 });
  assert.equal(slots.length, 9);
  assert.equal(new Set(labels(slots)).size, slots.length);
});
