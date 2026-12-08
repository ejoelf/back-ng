// Pruebas de punta a punta de la API contra una base PostgreSQL de PRUEBA.
// Requisitos: NODE_ENV=test, DB_NAME que contenga "test", migraciones y seeds
// aplicados (npm run db:migrate && npm run db:seed). Borra turnos, ingresos,
// clientes, excepciones y bloqueos de esa base en cada prueba.
import "dotenv/config";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DateTime } from "luxon";

const dbName = String(process.env.DB_NAME || "");
const SAFE = process.env.NODE_ENV === "test" && /test/i.test(dbName);

if (!SAFE) {
  test("integración omitida: requiere NODE_ENV=test y una base cuyo nombre contenga 'test'", { skip: true }, () => {});
} else {
  const TZ = "America/Argentina/Cordoba";
  const NICO = "33333333-3333-3333-3333-333333333331";
  const FERNANDO = "33333333-3333-3333-3333-333333333332";
  const CORTE = "44444444-4444-4444-4444-444444444441"; // 30 min
  const COLOR = "44444444-4444-4444-4444-444444444444"; // 60 min

  let server;
  let base;
  let token;
  let models;

  // Próximo martes y domingo con al menos 7 días de margen (siempre futuros).
  const today = DateTime.now().setZone(TZ).startOf("day");
  const nextDow = (luxonWeekday) => {
    let d = today.plus({ days: 7 });
    while (d.weekday !== luxonWeekday) d = d.plus({ days: 1 });
    return d.toFormat("yyyy-MM-dd");
  };
  const TUESDAY = nextDow(2);
  const WEDNESDAY = nextDow(3);
  const SUNDAY = nextDow(7);
  const iso = (dateStr, hm) => DateTime.fromISO(`${dateStr}T${hm}`, { zone: TZ }).toUTC().toISO();

  async function api(method, path, body, { auth = false } = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(auth ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, body: json };
  }

  const slotLabels = async (dateStr, serviceId = CORTE, staffId = NICO) => {
    const r = await api("GET", `/public/availability?dateStr=${dateStr}&serviceId=${serviceId}&staffId=${staffId}`);
    assert.equal(r.status, 200);
    return r.body.slots.map((s) => s.label);
  };

  const book = (dateStr, hm, n = 1, serviceId = CORTE, staffId = NICO) =>
    api("POST", "/appointments/public", {
      serviceId,
      staffId,
      startAt: iso(dateStr, hm),
      client: {
        firstName: `Sintetico${n}`,
        lastName: "Prueba",
        phone: `000000${String(n).padStart(4, "0")}`,
        email: `sintetico${n}@example.invalid`,
      },
    });

  const openSiesta = (dateStr) =>
    api(
      "POST",
      "/special-days",
      {
        dateStr,
        open: true,
        intervals: [
          { start: "09:00", end: "12:30" },
          { start: "12:30", end: "16:00" },
          { start: "16:00", end: "20:30" },
        ],
      },
      { auth: true }
    );

  before(async () => {
    models = await import("../src/database/models/index.js");
    const { default: app } = await import("../src/app.js");
    const { signAccessToken } = await import("../src/utils/jwt.js");
    const user = await models.User.findOne();
    assert.ok(user, "falta el usuario semilla: corré npm run db:seed en la base de prueba");
    token = signAccessToken({ userId: user.id, username: user.username, role: user.role });
    await new Promise((resolve) => {
      server = app.listen(0, resolve);
    });
    base = `http://127.0.0.1:${server.address().port}/api`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await models.sequelize.close();
  });

  beforeEach(async () => {
    await models.sequelize.query(
      "TRUNCATE incomes, appointments, clients, special_days, blocks, recurring_blocks, notifications CASCADE"
    );
  });

  test("día habitual: siesta cerrada fuera de las opciones y rechazada al confirmar", async () => {
    const labels = await slotLabels(TUESDAY);
    assert.ok(labels.includes("12:00") && labels.includes("16:00"));
    assert.ok(!labels.includes("13:30"));
    const r = await book(TUESDAY, "13:30");
    assert.equal(r.status, 409);
  });

  test("apertura puntual de siesta: persiste, se ofrece solo esa fecha, la reserva se guarda y aparece en la agenda", async () => {
    assert.equal((await openSiesta(TUESDAY)).status, 200);

    const list = await api("GET", "/special-days", null, { auth: true });
    assert.ok(list.body.specialDays.some((d) => d.dateStr === TUESDAY && d.open));

    assert.ok((await slotLabels(TUESDAY)).includes("13:30"));
    assert.ok(!(await slotLabels(WEDNESDAY)).includes("13:30"), "las demás fechas mantienen su horario");

    const r = await book(TUESDAY, "13:30");
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.appointment.dateStr, TUESDAY);
    assert.equal(r.body.appointment.start, "13:30");

    const count = await models.Appointment.count({ where: { startAt: iso(TUESDAY, "13:30") } });
    assert.equal(count, 1);

    const agenda = await api("GET", `/appointments/by-date?dateStr=${TUESDAY}`, null, { auth: true });
    assert.deepEqual(
      agenda.body.appointments.map((a) => `${a.dateStr} ${a.start}-${a.end}`),
      [`${TUESDAY} 13:30-14:00`]
    );

    const sched = await api("GET", `/appointments/day-schedule?dateStr=${TUESDAY}`, null, { auth: true });
    assert.equal(sched.status, 200);
    assert.deepEqual(sched.body.schedule.business.intervals, [{ start: "09:00", end: "20:30" }]);
    assert.equal(sched.body.schedule.staff.find((s) => s.staffId === NICO).source, "special_day");

    assert.ok(!(await slotLabels(TUESDAY)).includes("13:30"), "el turno tomado deja de ofrecerse");
  });

  test("dos tramos y una pausa: servicio de 60 min que excede el tramo queda fuera", async () => {
    const labels = await slotLabels(TUESDAY, COLOR);
    assert.ok(labels.includes("11:30"));
    assert.ok(!labels.includes("12:00"));
    assert.ok(labels.includes("19:30") && !labels.includes("20:00"));
    assert.equal((await book(TUESDAY, "12:00", 1, COLOR)).status, 409);
  });

  test("disponibilidad desactualizada: si Nico cierra la fecha después de cargarla, la confirmación se rechaza", async () => {
    await openSiesta(TUESDAY);
    assert.ok((await slotLabels(TUESDAY)).includes("13:30"));
    await api("POST", "/special-days", { dateStr: TUESDAY, open: false, intervals: [] }, { auth: true });
    const r = await book(TUESDAY, "13:30");
    assert.equal(r.status, 409);
    assert.equal(await models.Appointment.count(), 0);
  });

  test("concurrencia: 6 intentos simultáneos para capacidad uno generan una única reserva", async () => {
    const results = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => book(WEDNESDAY, "10:00", n)));
    const codes = results.map((r) => r.status).sort();
    assert.deepEqual(codes, [201, 409, 409, 409, 409, 409], JSON.stringify(codes));
    const count = await models.Appointment.count({ where: { startAt: iso(WEDNESDAY, "10:00") } });
    assert.equal(count, 1);
  });

  test("horario editado con turno vigente: el turno sigue en la agenda y la disponibilidad refleja la edición", async () => {
    await openSiesta(TUESDAY);
    assert.equal((await book(TUESDAY, "14:00")).status, 201);
    // Nico recorta la fecha: solo mañana
    await api("POST", "/special-days", { dateStr: TUESDAY, open: true, intervals: [{ start: "09:00", end: "12:00" }] }, { auth: true });
    const agenda = await api("GET", `/appointments/by-date?dateStr=${TUESDAY}`, null, { auth: true });
    assert.equal(agenda.body.appointments.length, 1);
    assert.equal(agenda.body.appointments[0].start, "14:00");
    const labels = await slotLabels(TUESDAY);
    assert.equal(labels.at(-1), "11:30");
  });

  test("día cerrado: domingo sin opciones ni reservas; reserva habitual, reprogramación y cancelación por código", async () => {
    assert.deepEqual(await slotLabels(SUNDAY), []);
    assert.equal((await book(SUNDAY, "10:00")).status, 409);

    const r = await book(TUESDAY, "10:00");
    assert.equal(r.status, 201);
    const code = r.body.appointment.confirmationCode;

    // Reprogramación pública fuera de franja: rechazada
    const bad = await api("POST", "/appointments/reschedule-by-code", { code, newStartAtISO: iso(TUESDAY, "14:00") });
    assert.equal(bad.status, 409);

    const ok = await api("POST", "/appointments/reschedule-by-code", { code, newStartAtISO: iso(TUESDAY, "17:00") });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.appointment.start, "17:00");

    const cancel = await api("POST", "/appointments/cancel-by-code", { code });
    assert.equal(cancel.status, 200);
    assert.ok((await slotLabels(TUESDAY)).includes("17:00"));
  });

  test("alta pública en el pasado o fuera de :00/:30 se rechaza; la carga manual de Nico mantiene su libertad", async () => {
    const past = await book(today.minus({ days: 7 }).toFormat("yyyy-MM-dd"), "10:00");
    assert.equal(past.status, 409);
    const odd = await api("POST", "/appointments/public", {
      serviceId: CORTE,
      staffId: NICO,
      startAt: iso(TUESDAY, "10:15"),
      client: { firstName: "X", lastName: "Y", phone: "0000009999", email: "x@example.invalid" },
    });
    assert.equal(odd.status, 400);

    const manual = await api(
      "POST",
      "/appointments",
      { serviceId: CORTE, staffId: FERNANDO, startAt: iso(TUESDAY, "13:00"), client: { name: "Manual Sintetico", phone: "0000008888" } },
      { auth: true }
    );
    assert.equal(manual.status, 201, JSON.stringify(manual.body));
  });

  test("images=0 omite fotos en listados; sin el parámetro la respuesta sigue completa", async () => {
    const img = "data:image/jpeg;base64," + "A".repeat(50000);
    await models.Service.update({ imageUrl: img }, { where: { id: CORTE } });
    await models.Staff.update({ photoUrl: img }, { where: { id: NICO } });
    try {
      const full = await api("GET", "/public/services");
      assert.equal(full.body.services.find((s) => s.id === CORTE).imageUrl, img);
      const slim = await api("GET", "/public/services?images=0");
      assert.equal(slim.body.services.find((s) => s.id === CORTE).imageUrl, "");
      const slimStaff = await api("GET", "/public/staff?images=0");
      assert.equal(slimStaff.body.staff.find((s) => s.id === NICO).photoUrl, "");
      const adminSlim = await api("GET", "/staff?images=0", null, { auth: true });
      assert.equal(adminSlim.body.staff.find((s) => s.id === NICO).photoUrl, "");
      const adminFull = await api("GET", "/services", null, { auth: true });
      assert.equal(adminFull.body.services.find((s) => s.id === CORTE).imageUrl, img);
      assert.ok((await slotLabels(TUESDAY)).length > 0, "la disponibilidad no depende de las imágenes");
    } finally {
      await models.Service.update({ imageUrl: null }, { where: { id: CORTE } });
      await models.Staff.update({ photoUrl: null }, { where: { id: NICO } });
    }
  });

  test("servicio restringido a un staff: los demás no pueden reservarlo", async () => {
    // El seed restringe Color a Nico.
    assert.ok((await slotLabels(TUESDAY, COLOR, NICO)).length > 0);
    const r = await api("GET", `/public/availability?dateStr=${TUESDAY}&serviceId=${COLOR}&staffId=${FERNANDO}`);
    assert.equal(r.status, 400);
    assert.equal((await book(TUESDAY, "10:00", 1, COLOR, FERNANDO)).status, 400);
  });

  test("CORS: un origen no permitido recibe 403, no 500", async () => {
    const res = await fetch(`${base}/public/business`, { headers: { origin: "https://example.org" } });
    assert.equal(res.status, 403);
  });

  test("permisos: el recorrido público funciona sin sesión; configuración y agenda requieren sesión", async () => {
    for (const path of ["/public/business", "/public/services", "/public/staff"]) {
      assert.equal((await api("GET", path)).status, 200, path);
    }
    const privateCalls = [
      ["GET", "/appointments/by-date?dateStr=" + TUESDAY],
      ["GET", "/appointments/day-schedule?dateStr=" + TUESDAY],
      ["POST", "/special-days"],
      ["GET", "/staff"],
      ["POST", "/staff"],
      ["DELETE", `/staff/${NICO}`],
      ["GET", "/services"],
      ["POST", "/services"],
      ["GET", "/incomes/by-date?dateStr=" + TUESDAY],
      ["GET", "/incomes/client-status"],
      ["POST", "/incomes/mark-paid"],
      ["GET", "/notifications"],
      ["PATCH", "/notifications/read-all"],
      ["PATCH", "/business"],
    ];
    for (const [method, path] of privateCalls) {
      assert.equal((await api(method, path, method === "GET" ? null : {})).status, 401, `${method} ${path}`);
    }
    assert.equal((await api("GET", "/staff", null, { auth: true })).status, 200);
  });
}
