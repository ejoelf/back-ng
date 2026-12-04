import { Server } from "socket.io";
import { corsOptions } from "../../config/cors.js";
import { verifyAccessToken } from "../../utils/jwt.js";

let io = null;

/**
 * Inicializa Socket.IO sobre el servidor HTTP. Solo acepta conexiones con un
 * access token válido: las notificaciones incluyen nombres de clientes.
 */
export function initNotificationsGateway(httpServer) {
  io = new Server(httpServer, {
    cors: {
      origin: corsOptions.origin,
      credentials: true,
    },
  });

  io.use((socket, next) => {
    try {
      const token = socket.handshake?.auth?.token;
      if (!token) return next(new Error("No autorizado"));
      verifyAccessToken(token);
      return next();
    } catch {
      return next(new Error("No autorizado"));
    }
  });

  io.on("connection", (socket) => {
    console.log("🟢 Cliente conectado:", socket.id);

    socket.on("disconnect", () => {
      console.log("🔴 Cliente desconectado:", socket.id);
    });
  });

  return io;
}

export function emitNotification(notification) {
  if (io) io.emit("notification:new", notification);
}
