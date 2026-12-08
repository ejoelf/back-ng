import http from "http";

import app from "./app.js";
import { env } from "./config/env.js";
import { testDatabaseConnection } from "./database/models/index.js";
import { initNotificationsGateway } from "./modules/notifications/notifications.gateway.js";

const server = http.createServer(app);

// Socket.IO para notificaciones en tiempo real del panel.
initNotificationsGateway(server);

async function bootstrap() {
  try {
    await testDatabaseConnection();

    server.listen(env.port, () => {
      console.log(`🚀 Backend corriendo en http://localhost:${env.port}`);
    });
  } catch (error) {
    console.error("❌ No se pudo iniciar el servidor:", error.message);
    process.exit(1);
  }
}

bootstrap();
