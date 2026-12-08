import { User, Business } from "../../database/models/index.js";
import { AppError } from "../../utils/app-error.js";
import { comparePassword, hashPassword } from "../../utils/password.js";
import { signAccessToken, signRefreshToken, verifyRefreshToken } from "../../utils/jwt.js";

function sanitizeUser(user) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    isActive: user.isActive,
    lastLoginAt: user.lastLoginAt,
  };
}

function sanitizeBusiness(business) {
  if (!business) return null;

  return {
    id: business.id,
    name: business.name,
    address: business.address,
    whatsapp: business.whatsapp,
  };
}

export async function loginUser({ username, password }) {
  const cleanUsername = String(username || "").trim();
  const cleanPassword = String(password || "").trim();

  if (!cleanUsername || !cleanPassword) {
    throw new AppError("Completá usuario y contraseña.", 400);
  }

  const user = await User.findOne({
    where: { username: cleanUsername },
  });

  if (!user) {
    throw new AppError("Usuario o contraseña incorrectos.", 401);
  }

  if (!user.isActive) {
    throw new AppError("Tu usuario está inactivo. Contactá al administrador.", 403);
  }

  const matches = await comparePassword(cleanPassword, user.passwordHash);

  if (!matches) {
    throw new AppError("Usuario o contraseña incorrectos.", 401);
  }

  user.lastLoginAt = new Date();
  await user.save();

  const business = await Business.findOne({
    order: [["createdAt", "ASC"]],
  });

  const accessToken = signAccessToken({
    userId: user.id,
    username: user.username,
    role: user.role,
  });

  const refreshToken = signRefreshToken({
    userId: user.id,
    username: user.username,
    role: user.role,
  });

  return {
    accessToken,
    refreshToken,
    user: sanitizeUser(user),
    business: sanitizeBusiness(business),
  };
}

// ✅ nuevo: verifica el refresh token y emite un nuevo access token
export async function refreshSession({ refreshToken }) {
  if (!refreshToken) {
    throw new AppError("Refresh token requerido.", 401);
  }

  // verifyRefreshToken lanza error si el token es inválido o expiró
  let payload;
  try {
    payload = verifyRefreshToken(refreshToken);
  } catch {
    throw new AppError("Sesión expirada. Iniciá sesión nuevamente.", 401);
  }

  // verificamos que el usuario siga existiendo y activo
  const user = await User.findByPk(payload.userId);

  if (!user || !user.isActive) {
    throw new AppError("Usuario no encontrado o inactivo.", 401);
  }

  const accessToken = signAccessToken({
    userId: user.id,
    username: user.username,
    role: user.role,
  });

  return { accessToken };
}

export async function getCurrentSession({ userId }) {
  const user = await User.findByPk(userId);

  if (!user) {
    throw new AppError("Usuario no encontrado.", 404);
  }

  const business = await Business.findOne({
    order: [["createdAt", "ASC"]],
  });

  return {
    user: sanitizeUser(user),
    business: sanitizeBusiness(business),
  };
}

export async function updateCredentials({ userId, username, password, currentPassword }) {
  const cleanUsername = String(username || "").trim();
  const cleanPassword = String(password || "").trim();
  const cleanCurrent = String(currentPassword || "").trim();

  if (!cleanUsername) {
    throw new AppError("El usuario no puede estar vacío.", 400);
  }

  const user = await User.findByPk(userId);

  if (!user) {
    throw new AppError("Usuario no encontrado.", 404);
  }

  // Cualquier cambio de usuario o contraseña exige la contraseña actual:
  // un token robado o una sesión abierta no alcanzan para tomar la cuenta.
  if (!cleanCurrent) {
    throw new AppError("Ingresá tu contraseña actual.", 400);
  }

  const matches = await comparePassword(cleanCurrent, user.passwordHash);

  if (!matches) {
    throw new AppError("La contraseña actual no es correcta.", 403);
  }

  const existing = await User.findOne({
    where: { username: cleanUsername },
  });

  if (existing && existing.id !== user.id) {
    throw new AppError("Ese nombre de usuario ya está en uso.", 409);
  }

  user.username = cleanUsername;

  if (cleanPassword) {
    if (cleanPassword.length < 8) {
      throw new AppError("La contraseña debe tener al menos 8 caracteres.", 400);
    }

    if (cleanPassword === cleanCurrent) {
      throw new AppError("La nueva contraseña tiene que ser distinta de la actual.", 400);
    }

    user.passwordHash = await hashPassword(cleanPassword);
  }

  await user.save();

  return {
    user: sanitizeUser(user),
  };
}
