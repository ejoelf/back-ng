import rateLimit, { ipKeyGenerator } from "express-rate-limit";

// La API está detrás de Cloudflare (Render): CF-Connecting-IP trae la IP real
// del cliente y Cloudflare la sobrescribe, así que no se puede falsificar.
// Fuera de Cloudflare (local, tests) se usa la IP de la conexión.
function clientKey(req) {
  const cf = req.headers["cf-connecting-ip"];
  if (typeof cf === "string" && cf.trim()) return cf.trim();
  return ipKeyGenerator(req.ip || "");
}

function limiter({ windowMs, limit, message, skipSuccessfulRequests = false, failStatus = 401 }) {
  return rateLimit({
    windowMs,
    limit,
    skipSuccessfulRequests,
    // Con skipSuccessfulRequests solo cuenta una contraseña incorrecta
    // (failStatus): un error de tipeo en el formulario (400) no gasta intentos.
    requestWasSuccessful: (req, res) => res.statusCode !== failStatus,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: clientKey,
    // El limitador vive en memoria: alcanza para una sola instancia (Render).
    handler: (req, res) =>
      res.status(429).json({
        ok: false,
        error: { message, code: "TOO_MANY_REQUESTS" },
      }),
  });
}

const FIFTEEN_MIN = 15 * 60 * 1000;

// Login: solo cuentan las contraseñas incorrectas.
export const loginLimiter = limiter({
  windowMs: FIFTEEN_MIN,
  limit: Number(process.env.RATE_LIMIT_LOGIN || 10),
  skipSuccessfulRequests: true,
  message: "Demasiados intentos de ingreso. Probá de nuevo en 15 minutos.",
});

// "Mi turno": buscar, ver, cancelar y reprogramar por código.
export const publicLookupLimiter = limiter({
  windowMs: FIFTEEN_MIN,
  limit: Number(process.env.RATE_LIMIT_LOOKUP || 20),
  message: "Demasiados intentos. Probá de nuevo en 15 minutos.",
});

// Cambio de credenciales: solo cuentan las contraseñas actuales incorrectas.
export const credentialsLimiter = limiter({
  windowMs: FIFTEEN_MIN,
  limit: Number(process.env.RATE_LIMIT_CREDENTIALS || 5),
  skipSuccessfulRequests: true,
  // 403 y no 401: el panel interpreta 401 como sesión vencida y reintenta.
  failStatus: 403,
  message: "Demasiados intentos. Probá de nuevo en 15 minutos.",
});
