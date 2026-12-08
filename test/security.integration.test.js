// Límites de intentos y cambio de credenciales, contra la base de PRUEBA.
// Mismos requisitos que appointments.integration.test.js. Usa límites bajos
// (variables de entorno) y deja la contraseña semilla como estaba al final.
import "dotenv/config";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.RATE_LIMIT_LOGIN = "3";
process.env.RATE_LIMIT_LOOKUP = "3";
process.env.RATE_LIMIT_CREDENTIALS = "3";

const dbName = String(process.env.DB_NAME || "");
const SAFE = process.env.NODE_ENV === "test" && /test/i.test(dbName);

if (!SAFE) {
  test("seguridad omitida: requiere NODE_ENV=test y una base cuyo nombre contenga 'test'", { skip: true }, () => {});
} else {
  const SEED_PASS = "nico789";
  let server;
  let base;
  let models;
  let user;
  let token;
  let originalHash;
  let originalUsername;

  async function api(method, path, body, { ip, auth } = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(ip ? { "cf-connecting-ip": ip } : {}),
        ...(auth ? { authorization: `Bearer ${auth}` } : {}),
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

  before(async () => {
    models = await import("../src/database/models/index.js");
    const { default: app } = await import("../src/app.js");
    const { signAccessToken } = await import("../src/utils/jwt.js");
    const { hashPassword } = await import("../src/utils/password.js");
    user = await models.User.findOne();
    assert.ok(user, "falta el usuario semilla");
    originalHash = user.passwordHash;
    originalUsername = user.username;
    // Contraseña conocida para la prueba, sin depender de la semilla.
    user.passwordHash = await hashPassword(SEED_PASS);
    await user.save();
    token = signAccessToken({ userId: user.id, username: user.username, role: user.role });
    await new Promise((resolve) => {
      server = app.listen(0, resolve);
    });
    base = `http://127.0.0.1:${server.address().port}/api`;
  });

  after(async () => {
    await models.User.update(
      { passwordHash: originalHash, username: originalUsername },
      { where: { id: user.id } }
    );
    await new Promise((resolve) => server.close(resolve));
    await models.sequelize.close();
  });

  test("login: los ingresos correctos no cuentan; tras 3 fallidos la IP queda frenada, otra IP no", async () => {
    const ip = "198.51.100.1";
    for (let i = 0; i < 4; i++) {
      const ok = await api("POST", "/auth/login", { username: originalUsername, password: SEED_PASS }, { ip });
      assert.equal(ok.status, 200);
    }
    for (let i = 0; i < 3; i++) {
      const bad = await api("POST", "/auth/login", { username: originalUsername, password: "incorrecta" }, { ip });
      assert.equal(bad.status, 401);
    }
    const blocked = await api("POST", "/auth/login", { username: originalUsername, password: SEED_PASS }, { ip });
    assert.equal(blocked.status, 429);
    assert.match(blocked.body.error.message, /Demasiados intentos/);

    const other = await api("POST", "/auth/login", { username: originalUsername, password: SEED_PASS }, { ip: "198.51.100.2" });
    assert.equal(other.status, 200);
  });

  test("Mi turno: búsqueda y códigos quedan frenados tras el límite", async () => {
    const ip = "198.51.100.3";
    for (let i = 0; i < 3; i++) {
      const r = await api("GET", `/appointments/by-code/00000${i}`, null, { ip });
      assert.notEqual(r.status, 429);
    }
    assert.equal((await api("GET", "/appointments/by-code/000009", null, { ip })).status, 429);
    assert.equal((await api("POST", "/appointments/cancel-by-code", { code: "000009" }, { ip })).status, 429);
    assert.equal((await api("POST", "/appointments/search-public", { phone: "0" }, { ip })).status, 429);

    // La reserva y la disponibilidad no están limitadas.
    assert.notEqual((await api("GET", "/public/services", null, { ip })).status, 429);
  });

  test("credenciales: exigen la contraseña actual y una nueva de 8 o más caracteres", async () => {
    const ip = "198.51.100.4";
    const patch = (body) => api("PATCH", "/account/credentials", body, { ip, auth: token });

    assert.equal((await api("PATCH", "/account/credentials", { username: "x", password: "nuevaClave1" })).status, 401);

    let r = await patch({ username: originalUsername, password: "nuevaClave1" });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /contraseña actual/);

    r = await patch({ username: originalUsername, password: "nuevaClave1", currentPassword: "incorrecta" });
    assert.equal(r.status, 401);

    r = await patch({ username: originalUsername, password: "corta", currentPassword: SEED_PASS });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /8 caracteres/);

    r = await patch({ username: originalUsername, password: "nuevaClave1", currentPassword: SEED_PASS });
    assert.equal(r.status, 200);

    const loginIp = "198.51.100.5";
    assert.equal((await api("POST", "/auth/login", { username: originalUsername, password: SEED_PASS }, { ip: loginIp })).status, 401);
    assert.equal((await api("POST", "/auth/login", { username: originalUsername, password: "nuevaClave1" }, { ip: loginIp })).status, 200);
  });

  test("credenciales: tras 3 contraseñas actuales incorrectas se frena el cambio", async () => {
    const ip = "198.51.100.6";
    for (let i = 0; i < 3; i++) {
      const r = await api("PATCH", "/account/credentials", { username: originalUsername, currentPassword: "mal" }, { ip, auth: token });
      assert.equal(r.status, 401);
    }
    const r = await api("PATCH", "/account/credentials", { username: originalUsername, currentPassword: "mal" }, { ip, auth: token });
    assert.equal(r.status, 429);
  });
}
