import { Op } from "sequelize";
import {
  sequelize,
  Business,
  Staff,
  Service,
  Client,
  Appointment,
  Income,
  Block,
  RecurringBlock,
  SpecialDay,
  ServiceStaff,
} from "../../database/models/index.js";
import { AppError } from "../../utils/app-error.js";
import { env } from "../../config/env.js";
import {
  BUSINESS_TZ,
  nowInBusinessTz,
  parseDateStrInBusinessTz,
  combineBusinessDateAndTime,
  toBusinessDateStr,
  toBusinessHHMM,
  businessDateTimeToUTCDate,
  utcDateToBusinessDateTime,
  addMinutesToDateTime,
  startOfBusinessDayUTC,
  endOfBusinessDayUTC,
} from "../../utils/datetime.js";
import {
  sendAppointmentCancellationEmail,
  sendAppointmentRescheduledEmail,
} from "../../utils/mailer.js";
import { createNotification } from "../notifications/notifications.service.js";
import {
  getEffectiveDaySchedule,
  fitsInIntervals,
  generateSlots,
} from "../schedule/schedule.rules.js";

function generateConfirmationCode() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

function safeString(value) {
  return value == null ? "" : String(value).trim();
}

function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

function only00or30FromDateTime(dt) {
  const m = dt.minute;
  return m === 0 || m === 30;
}

function normalizeApptStatusIn(value) {
  const v = safeString(value).toLowerCase();

  if (!v) return "confirmed";
  if (v === "done") return "completed";
  if (v === "no_show") return "no-show";

  const allowed = ["confirmed", "completed", "cancelled", "rescheduled", "no-show"];
  if (!allowed.includes(v)) {
    throw new AppError("El estado del turno es inválido.", 400);
  }

  return v;
}

function capitalizeName(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function parseDateStr(dateStr) {
  try {
    return parseDateStrInBusinessTz(dateStr, BUSINESS_TZ);
  } catch {
    throw new AppError("La fecha es inválida. Usá formato YYYY-MM-DD.", 400);
  }
}

function combineDateAndTime(dateStr, hhmm) {
  try {
    return combineBusinessDateAndTime(dateStr, hhmm, BUSINESS_TZ);
  } catch {
    throw new AppError("El horario es inválido.", 400);
  }
}

function fireAndForget(promiseFactory) {
  Promise.resolve()
    .then(() => promiseFactory())
    .catch((error) => {
      console.error("[mailer] error enviando email:", error?.message || error);
    });
}

async function getMainBusiness() {
  const business = await Business.findOne({
    order: [["createdAt", "ASC"]],
  });

  if (!business) {
    throw new AppError("No existe un negocio configurado todavía.", 500);
  }

  return business;
}

async function findSpecialDay({ businessId, dateStr, transaction }) {
  return SpecialDay.findOne({
    where: { businessId, dateStr },
    transaction,
  });
}

/**
 * Serializa las escrituras de turnos de un mismo staff dentro de la
 * transacción (lock consultivo de Postgres, se libera al commit/rollback).
 * Evita que dos reservas simultáneas pasen la verificación de ocupación.
 */
async function lockStaffSchedule({ staffId, transaction }) {
  await sequelize.query("SELECT pg_advisory_xact_lock(hashtext(:key))", {
    replacements: { key: `appointments:staff:${staffId}` },
    transaction,
  });
}

/**
 * Valida que el turno caiga dentro de la franja vigente de la fecha
 * (excepción por fecha o horario semanal) y que no haya empezado.
 */
async function assertWithinOpeningHours({
  business,
  staff,
  dateStr,
  startBusiness,
  endBusiness,
  transaction,
}) {
  if (startBusiness < nowInBusinessTz(BUSINESS_TZ)) {
    throw new AppError("Ese horario ya pasó. Elegí otro.", 409);
  }

  const specialDay = await findSpecialDay({
    businessId: business.id,
    dateStr,
    transaction,
  });

  const day = getEffectiveDaySchedule({ business, staff, specialDay, dateStr });

  const fits = day.open && fitsInIntervals({
    dateStr,
    startDt: startBusiness,
    endDt: endBusiness,
    intervals: day.intervals,
  });

  if (!fits) {
    throw new AppError(
      "Ese horario ya no está habilitado. Actualizá la disponibilidad y elegí otro.",
      409
    );
  }
}

async function getValidatedServiceAndStaff({ serviceId, staffId }) {
  const serviceIdSafe = safeString(serviceId);
  const staffIdSafe = safeString(staffId);

  if (!serviceIdSafe) {
    throw new AppError("El servicio es obligatorio.", 400);
  }

  if (!staffIdSafe) {
    throw new AppError("El staff es obligatorio.", 400);
  }

  // Sin las columnas de imagen: son data URLs de hasta ~2 MB y esta consulta
  // corre en cada pedido de disponibilidad y en cada alta.
  const [service, staff] = await Promise.all([
    Service.findByPk(serviceIdSafe, { attributes: { exclude: ["imageUrl"] } }),
    Staff.findByPk(staffIdSafe, { attributes: { exclude: ["photoUrl"] } }),
  ]);

  if (!service || !service.isActive) {
    throw new AppError("El servicio no existe o está inactivo.", 404);
  }

  if (!staff || !staff.isActive) {
    throw new AppError("El staff no existe o está inactivo.", 404);
  }

  if (service.businessId !== staff.businessId) {
    throw new AppError("El servicio y el staff no pertenecen al mismo negocio.", 400);
  }

  // Una sola consulta sobre la tabla puente (antes traía las filas de staff
  // completas, fotos incluidas, y hacía un segundo conteo).
  const allowedIds = (
    await ServiceStaff.findAll({
      where: { serviceId: service.id },
      attributes: ["staffId"],
    })
  ).map((r) => r.staffId);

  if (allowedIds.length > 0 && !allowedIds.includes(staff.id)) {
    throw new AppError("Ese staff no puede realizar el servicio seleccionado.", 400);
  }

  return { service, staff };
}

async function getBusyItems({ businessId, staffId, dateStr, transaction }) {
  const dayStart = startOfBusinessDayUTC(dateStr, BUSINESS_TZ);
  const dayEnd = endOfBusinessDayUTC(dateStr, BUSINESS_TZ);

  // Dentro de una transacción las consultas usan su conexión y van en serie
  // (antes se ejecutaban fuera de ella y cada alta pedía conexiones extra al
  // pool: con 5 reservas simultáneas se agotaba, timeout de 60 s y 500).
  // Sin transacción (disponibilidad pública) se ejecutan en paralelo.
  const queries = [
    () =>
      Appointment.findAll({
        where: {
          businessId,
          staffId,
          // Turnos que empiezan antes del día pero terminan dentro también ocupan.
          // La cota inferior (24 h) mantiene acotado el uso del índice staff/start_at.
          startAt: {
            [Op.gte]: new Date(dayStart.getTime() - 24 * 60 * 60 * 1000),
            [Op.lt]: dayEnd,
          },
          endAt: { [Op.gt]: dayStart },
          status: {
            [Op.ne]: "cancelled",
          },
        },
        order: [["startAt", "ASC"]],
        transaction,
      }),
    () =>
      Block.findAll({
        where: {
          businessId,
          dateStr,
          [Op.or]: [{ staffId: null }, { staffId }],
        },
        order: [["start", "ASC"]],
        transaction,
      }),
    () =>
      RecurringBlock.findAll({
        where: {
          businessId,
          dayOfWeek: parseDateStr(dateStr).weekday % 7,
          [Op.or]: [{ staffId: null }, { staffId }],
        },
        order: [["start", "ASC"]],
        transaction,
      }),
  ];

  let results;
  if (transaction) {
    results = [];
    for (const q of queries) results.push(await q());
  } else {
    results = await Promise.all(queries.map((q) => q()));
  }
  const [appointments, blocks, recurringBlocks] = results;

  const busy = [];

  for (const a of appointments) {
    busy.push({
      startAt: new Date(a.startAt),
      endAt: new Date(a.endAt),
      type: "appointment",
      id: a.id,
    });
  }

  for (const b of blocks) {
    const startDt = combineDateAndTime(dateStr, b.start);
    const endDt = combineDateAndTime(dateStr, b.end);

    busy.push({
      startAt: businessDateTimeToUTCDate(startDt),
      endAt: businessDateTimeToUTCDate(endDt),
      type: "block",
      id: b.id,
    });
  }

  for (const rb of recurringBlocks) {
    const startDt = combineDateAndTime(dateStr, rb.start);
    const endDt = combineDateAndTime(dateStr, rb.end);

    busy.push({
      startAt: businessDateTimeToUTCDate(startDt),
      endAt: businessDateTimeToUTCDate(endDt),
      type: "recurring_block",
      id: rb.id,
    });
  }

  return busy;
}

function serializeAppointment(row) {
  const client = row.client;
  const service = row.service;
  const staff = row.staff;

  return {
    id: row.id,
    businessId: row.businessId,
    clientId: row.clientId,
    serviceId: row.serviceId,
    staffId: row.staffId,
    startAt: row.startAt,
    endAt: row.endAt,
    status: row.status,
    notes: row.notes || "",
    channel: row.channel || "web",
    allowOverlap: Boolean(row.allowOverlap),

    confirmationCode: row.confirmationCode || "",
    rescheduleCount: Number(row.rescheduleCount ?? 0) || 0,

    clientName: row.clientName || client?.name || "Cliente",
    clientPhone: row.clientPhone || client?.phone || "",
    clientEmail: row.clientEmail || client?.email || "",

    serviceName: row.serviceName || service?.name || "Servicio",
    staffName: row.staffName || staff?.name || "Staff",

    price: Number(row.price ?? service?.price ?? 0) || 0,

    dateStr: row.startAt ? toBusinessDateStr(row.startAt, BUSINESS_TZ) : "",
    start: row.startAt ? toBusinessHHMM(row.startAt, BUSINESS_TZ) : "",
    end: row.endAt ? toBusinessHHMM(row.endAt, BUSINESS_TZ) : "",
  };
}

export async function getAvailability({ dateStr, serviceId, staffId }) {
  const dateStrSafe = safeString(dateStr);
  if (!dateStrSafe) {
    throw new AppError("La fecha es obligatoria.", 400);
  }

  const business = await getMainBusiness();
  const { service, staff } = await getValidatedServiceAndStaff({ serviceId, staffId });

  parseDateStr(dateStrSafe);

  const specialDay = await findSpecialDay({
    businessId: business.id,
    dateStr: dateStrSafe,
  });

  const day = getEffectiveDaySchedule({
    business,
    staff,
    specialDay,
    dateStr: dateStrSafe,
  });

  if (!day.open) {
    return [];
  }

  const busyItems = await getBusyItems({
    businessId: business.id,
    staffId: staff.id,
    dateStr: dateStrSafe,
  });

  return generateSlots({
    dateStr: dateStrSafe,
    intervals: day.intervals,
    durationMin: Number(service.durationMin || 30),
    busy: busyItems,
    now: nowInBusinessTz(BUSINESS_TZ),
  });
}

/**
 * Horario efectivo de una fecha para la agenda privada: franjas del negocio y
 * de cada staff activo, ya resueltas con la excepción por fecha si existe.
 */
export async function getDaySchedule({ dateStr }) {
  const dateStrSafe = safeString(dateStr);
  if (!dateStrSafe) {
    throw new AppError("La fecha es obligatoria.", 400);
  }
  parseDateStr(dateStrSafe);

  const business = await getMainBusiness();
  const [specialDay, staffRows] = await Promise.all([
    findSpecialDay({ businessId: business.id, dateStr: dateStrSafe }),
    Staff.findAll({
      where: { businessId: business.id, isActive: true },
      attributes: ["id", "scheduleOverrideJson", "createdAt"],
      order: [["createdAt", "ASC"]],
    }),
  ]);

  const businessDay = getEffectiveDaySchedule({
    business,
    staff: null,
    specialDay,
    dateStr: dateStrSafe,
  });

  return {
    dateStr: dateStrSafe,
    timeZone: BUSINESS_TZ,
    specialDay: specialDay
      ? {
          open: Boolean(specialDay.open),
          intervals: Array.isArray(specialDay.intervalsJson) ? specialDay.intervalsJson : [],
        }
      : null,
    business: businessDay,
    staff: staffRows.map((st) => ({
      staffId: st.id,
      ...getEffectiveDaySchedule({ business, staff: st, specialDay, dateStr: dateStrSafe }),
    })),
  };
}

export async function listAppointmentsByDate({ dateStr, staffId }) {
  const dateStrSafe = safeString(dateStr);

  if (!dateStrSafe) {
    throw new AppError("La fecha es obligatoria.", 400);
  }

  const business = await getMainBusiness();

  const dayStart = startOfBusinessDayUTC(dateStrSafe, BUSINESS_TZ);
  const dayEnd = endOfBusinessDayUTC(dateStrSafe, BUSINESS_TZ);

  const where = {
    businessId: business.id,
    startAt: {
      [Op.gte]: dayStart,
      [Op.lt]: dayEnd,
    },
    status: {
      [Op.ne]: "cancelled",
    },
  };

  if (safeString(staffId)) {
    where.staffId = safeString(staffId);
  }

  const rows = await Appointment.findAll({
    where,
    include: [
      { model: Client, as: "client" },
      { model: Service, as: "service" },
      { model: Staff, as: "staff" },
      { model: Income, as: "income" },
    ],
    order: [["startAt", "ASC"]],
  });

  return rows.map(serializeAppointment);
}

export async function listAppointments({ clientId }) {
  const business = await getMainBusiness();

  const where = {
    businessId: business.id,
  };

  if (safeString(clientId)) {
    where.clientId = safeString(clientId);
  }

  const rows = await Appointment.findAll({
    where,
    include: [
      { model: Client, as: "client" },
      { model: Service, as: "service" },
      { model: Staff, as: "staff" },
      { model: Income, as: "income" },
    ],
    order: [["startAt", "DESC"]],
  });

  return rows.map(serializeAppointment);
}

async function findOrCreateClient({ transaction, businessId, client }) {
  const phone = safeString(client?.phone);
  const name = safeString(client?.name);
  const email = safeString(client?.email);

  if (!phone) {
    throw new AppError("El teléfono/WhatsApp del cliente es obligatorio.", 400);
  }

  if (!name) {
    throw new AppError("El nombre del cliente es obligatorio.", 400);
  }

  let row = await Client.findOne({
    where: {
      businessId,
      phone,
    },
    transaction,
  });

  if (!row) {
    row = await Client.create(
      {
        businessId,
        name: capitalizeName(name),
        phone,
        email: email || null,
        notes: null,
      },
      { transaction }
    );

    return row;
  }

  const patch = {};

  if (!safeString(row.name)) patch.name = capitalizeName(name);
  if (email && !safeString(row.email)) patch.email = email;

  if (row.isDeleted === true) {
    patch.isDeleted = false;
    patch.deletedAt = null;
  }

  if (Object.keys(patch).length > 0) {
    await row.update(patch, { transaction });
  }

  return row;
}

async function ensureSlotAvailable({
  businessId,
  staffId,
  dateStr,
  startAt,
  endAt,
  allowOverlap,
  excludeAppointmentId = null,
  transaction,
}) {
  if (allowOverlap) return;

  const busy = await getBusyItems({ businessId, staffId, dateStr, transaction });

  const collides = busy.some((item) => {
    if (excludeAppointmentId && item.type === "appointment" && item.id === excludeAppointmentId) {
      return false;
    }

    return overlaps(startAt, endAt, item.startAt, item.endAt);
  });

  if (collides) {
    throw new AppError("Ese horario ya está ocupado o bloqueado. Elegí otro.", 409);
  }
}

export async function createAppointment({
  serviceId,
  staffId,
  startAt,
  notes,
  channel,
  allowOverlap,
  client,
  // true en el canal público: el turno debe caer en la franja vigente.
  // La carga manual de Nico conserva la libertad de agendar fuera de horario.
  enforceOpeningHours = false,
}) {
  const { service, staff } = await getValidatedServiceAndStaff({ serviceId, staffId });

  const start = new Date(startAt);

  if (!startAt || Number.isNaN(start.getTime())) {
    throw new AppError("La fecha/hora del turno es inválida.", 400);
  }

  const startBusiness = utcDateToBusinessDateTime(start, BUSINESS_TZ);

  if (!only00or30FromDateTime(startBusiness) || startBusiness.second !== 0 || startBusiness.millisecond !== 0) {
    throw new AppError("Los turnos solo pueden arrancar en :00 o :30.", 400);
  }

  const businessId = service.businessId;
  const dateStr = toBusinessDateStr(start, BUSINESS_TZ);
  const end = addMinutesToDateTime(startBusiness, Number(service.durationMin || 30));
  const endUTC = businessDateTimeToUTCDate(end);

  // Se lee antes de abrir la transacción: dentro de ella toda consulta debe
  // usar la conexión de la transacción para no pedir otra al pool.
  const business = enforceOpeningHours ? await getMainBusiness() : null;

  return sequelize.transaction(async (transaction) => {
    await lockStaffSchedule({ staffId: staff.id, transaction });

    if (enforceOpeningHours) {
      await assertWithinOpeningHours({
        business,
        staff,
        dateStr,
        startBusiness,
        endBusiness: end,
        transaction,
      });
    }

    await ensureSlotAvailable({
      businessId,
      staffId: staff.id,
      dateStr,
      startAt: start,
      endAt: endUTC,
      allowOverlap: Boolean(allowOverlap),
      transaction,
    });

    const clientRow = await findOrCreateClient({
      transaction,
      businessId,
      client,
    });

    let confirmationCode;
    let exists;

    do {
      confirmationCode = generateConfirmationCode();

      exists = await Appointment.findOne({
        where: { confirmationCode },
        transaction,
      });
    } while (exists);

    const appointment = await Appointment.create(
      {
        businessId,
        clientId: clientRow.id,
        serviceId: service.id,
        staffId: staff.id,
        startAt: start,
        endAt: endUTC,
        status: "confirmed",
        notes: safeString(notes) || null,
        channel: safeString(channel) || "web",
        allowOverlap: Boolean(allowOverlap),

        clientName: clientRow.name,
        clientPhone: clientRow.phone,
        clientEmail: clientRow.email || null,

        serviceName: service.name,
        staffName: staff.name,
        price: Number(service.price || 0),

        confirmationCode,
        rescheduleCount: 0,
      },
      { transaction }
    );

    await Income.create(
      {
        businessId,
        appointmentId: appointment.id,
        serviceId: service.id,
        date: dateStr,
        clientName: clientRow.name,
        serviceName: service.name,
        amountEstimated: Number(service.price || 0),
        amountFinal: null,
        paymentMethod: null,
        paidStatus: "pending",
      },
      { transaction }
    );

    const created = await Appointment.findByPk(appointment.id, {
      include: [
        { model: Client, as: "client" },
        { model: Service, as: "service" },
        { model: Staff, as: "staff" },
      ],
      transaction,
    });

    const serialized = serializeAppointment(created);

    fireAndForget(() =>
      createNotification({
        type: "new",
        title: "Nuevo turno",
        message: `${serialized.clientName} - ${serialized.serviceName} con ${serialized.staffName}`,
        data: {
          appointmentId: serialized.id,
          dateStr: serialized.dateStr,
          startAt: serialized.startAt,
        },
      })
    );

    return serialized;
  });
}

export async function updateAppointmentStatus({ appointmentId, status }) {
  const normalized = normalizeApptStatusIn(status);

  const row = await Appointment.findByPk(appointmentId);

  if (!row) {
    throw new AppError("Turno no encontrado.", 404);
  }

  row.status = normalized;
  await row.save();

  const income = await Income.findOne({
    where: { appointmentId: row.id },
  });

  if (income && normalized === "no-show" && income.paidStatus !== "paid") {
    income.paidStatus = "void";
    income.paymentMethod = null;
    income.amountFinal = 0;
    income.paidAt = null;
    await income.save();
  }

  return row;
}

export async function cancelAppointment({ appointmentId }) {
  const business = await getMainBusiness();

  const row = await Appointment.findByPk(appointmentId);

  if (!row) {
    throw new AppError("Turno no encontrado.", 404);
  }

  if (row.status === "cancelled") {
    throw new AppError("El turno ya está cancelado.", 400);
  }

  row.status = "cancelled";
  await row.save();

  const income = await Income.findOne({
    where: { appointmentId: row.id },
  });

  if (income && income.paidStatus !== "paid") {
    income.paidStatus = "void";
    income.paymentMethod = null;
    income.amountFinal = 0;
    income.paidAt = null;
    await income.save();
  }

  const serialized = serializeAppointment(row);

  fireAndForget(() =>
    createNotification({
      type: "cancelled",
      title: "Turno cancelado",
      message: `${serialized.clientName} - ${serialized.serviceName}`,
      data: {
        appointmentId: serialized.id,
        dateStr: serialized.dateStr,
        startAt: serialized.startAt,
      },
    })
  );

  if (serialized.clientEmail) {
    fireAndForget(() =>
      sendAppointmentCancellationEmail({
        appointment: serialized,
        businessName: business.publicName || env.businessPublicName,
        businessWhatsapp: business.whatsapp || env.businessWhatsapp,
      })
    );
  }

  return row;
}

export async function rescheduleAppointment({
  appointmentId,
  newStartAtISO,
  newStaffId,
  enforceOpeningHours = false,
}) {
  const business = await getMainBusiness();

  const row = await Appointment.findByPk(appointmentId, {
    include: [
      { model: Service, as: "service" },
      { model: Staff, as: "staff" },
      { model: Client, as: "client" },
    ],
  });

  if (!row) {
    throw new AppError("Turno no encontrado.", 404);
  }

  if (row.status === "cancelled") {
    throw new AppError("No se puede reprogramar un turno cancelado.", 400);
  }

  const previousSerialized = serializeAppointment(row);
  const targetStaffId = safeString(newStaffId) || row.staffId;

  const { service, staff } = await getValidatedServiceAndStaff({
    serviceId: row.serviceId,
    staffId: targetStaffId,
  });

  const start = new Date(newStartAtISO);

  if (!newStartAtISO || Number.isNaN(start.getTime())) {
    throw new AppError("La nueva fecha/hora es inválida.", 400);
  }

  const startBusiness = utcDateToBusinessDateTime(start, BUSINESS_TZ);

  if (!only00or30FromDateTime(startBusiness) || startBusiness.second !== 0 || startBusiness.millisecond !== 0) {
    throw new AppError("Los turnos solo pueden arrancar en :00 o :30.", 400);
  }

  const endBusiness = addMinutesToDateTime(startBusiness, Number(service.durationMin || 30));
  const endUTC = businessDateTimeToUTCDate(endBusiness);
  const dateStr = toBusinessDateStr(start, BUSINESS_TZ);

  await sequelize.transaction(async (transaction) => {
    await lockStaffSchedule({ staffId: targetStaffId, transaction });

    if (enforceOpeningHours) {
      await assertWithinOpeningHours({
        business,
        staff,
        dateStr,
        startBusiness,
        endBusiness,
        transaction,
      });
    }

    await ensureSlotAvailable({
      businessId: row.businessId,
      staffId: targetStaffId,
      dateStr,
      startAt: start,
      endAt: endUTC,
      allowOverlap: false,
      excludeAppointmentId: row.id,
      transaction,
    });

    row.staffId = targetStaffId;
    row.staffName = staff.name;
    row.startAt = start;
    row.endAt = endUTC;
    row.status = "rescheduled";

    await row.save({ transaction });

    const income = await Income.findOne({
      where: { appointmentId: row.id },
      transaction,
    });

    if (income) {
      income.date = dateStr;
      await income.save({ transaction });
    }
  });

  const updated = await Appointment.findByPk(row.id, {
    include: [
      { model: Client, as: "client" },
      { model: Service, as: "service" },
      { model: Staff, as: "staff" },
    ],
  });

  const updatedSerialized = serializeAppointment(updated);

  fireAndForget(() =>
    createNotification({
      type: "rescheduled",
      title: "Turno reprogramado",
      message: `${updatedSerialized.clientName} - ${updatedSerialized.serviceName}`,
      data: {
        appointmentId: updatedSerialized.id,
        startAt: updatedSerialized.startAt,
        dateStr: updatedSerialized.dateStr,
      },
    })
  );

  if (updatedSerialized.clientEmail) {
    fireAndForget(() =>
      sendAppointmentRescheduledEmail({
        previousAppointment: previousSerialized,
        updatedAppointment: updatedSerialized,
        businessName: business.publicName || env.businessPublicName,
        businessWhatsapp: business.whatsapp || env.businessWhatsapp,
      })
    );
  }

  return updatedSerialized;
}

export async function getAppointmentByCode({ code }) {
  const codeSafe = safeString(code);

  if (!codeSafe) {
    throw new AppError("El código es obligatorio.", 400);
  }

  const row = await Appointment.findOne({
    where: {
      confirmationCode: codeSafe,
    },
    include: [
      { model: Client, as: "client" },
      { model: Service, as: "service" },
      { model: Staff, as: "staff" },
    ],
  });

  if (!row) {
    throw new AppError("Turno no encontrado.", 404);
  }

  return serializeAppointment(row);
}

export async function rescheduleAppointmentByCode({
  code,
  newStartAtISO,
  newStaffId,
}) {
  const codeSafe = safeString(code);

  if (!codeSafe) {
    throw new AppError("El código es obligatorio.", 400);
  }

  const row = await Appointment.findOne({
    where: { confirmationCode: codeSafe },
  });

  if (!row) {
    throw new AppError("Turno no encontrado.", 404);
  }

  if (row.status === "cancelled") {
    throw new AppError("No se puede reprogramar un turno cancelado.", 400);
  }

  if ((Number(row.rescheduleCount ?? 0) || 0) >= 2) {
    throw new AppError(
      "Este turno ya fue reprogramado demasiadas veces. Contactá con la peluquería.",
      400
    );
  }

  const updatedAppointment = await rescheduleAppointment({
    appointmentId: row.id,
    newStartAtISO,
    newStaffId,
    enforceOpeningHours: true,
  });

  await row.update({
    rescheduleCount: (Number(row.rescheduleCount ?? 0) || 0) + 1,
  });

  const refreshed = await Appointment.findByPk(row.id, {
    include: [
      { model: Client, as: "client" },
      { model: Service, as: "service" },
      { model: Staff, as: "staff" },
    ],
  });

  return serializeAppointment(refreshed || updatedAppointment);
}

export async function cancelAppointmentByCode({ code }) {
  const codeSafe = safeString(code);

  if (!codeSafe) {
    throw new AppError("El código es obligatorio.", 400);
  }

  const row = await Appointment.findOne({
    where: { confirmationCode: codeSafe },
  });

  if (!row) {
    throw new AppError("Turno no encontrado.", 404);
  }

  if (row.status === "cancelled") {
    throw new AppError("El turno ya está cancelado.", 400);
  }

  return cancelAppointment({ appointmentId: row.id });
}