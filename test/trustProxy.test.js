// Cómo se obtiene la IP del cliente detrás de Cloudflare y Render.
import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { TRUSTED_PROXIES } from "../src/config/trustProxy.js";

async function ipFor(xff) {
  const app = express();
  app.set("trust proxy", TRUSTED_PROXIES);
  app.get("/ip", (req, res) => res.json({ ip: req.ip }));
  const server = await new Promise((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/ip`, {
      headers: xff ? { "x-forwarded-for": xff } : {},
    });
    return (await res.json()).ip;
  } finally {
    server.close();
  }
}

test("cadena de Render: cliente, borde de Cloudflare e IP interna → IP del cliente", async () => {
  assert.equal(await ipFor("181.10.20.30, 172.70.1.2, 10.1.2.3"), "181.10.20.30");
  assert.equal(await ipFor("181.10.20.30, 2606:4700::1"), "181.10.20.30");
});

test("una IP inventada por el cliente a la izquierda se ignora", async () => {
  assert.equal(await ipFor("1.2.3.4, 181.10.20.30, 162.158.5.6"), "181.10.20.30");
});

test("cada cliente distinto obtiene una clave distinta aunque pase por el mismo borde", async () => {
  const a = await ipFor("181.10.20.30, 172.70.1.2, 10.0.0.9");
  const b = await ipFor("190.55.1.1, 172.70.1.2, 10.0.0.9");
  assert.notEqual(a, b);
});

test("sin proxies (local) se usa la conexión", async () => {
  assert.equal(await ipFor(null), "127.0.0.1");
});
