import { requireAuth } from "../../middlewares/auth.middleware.js";
import { Router } from "express";
import {
  getNotificationsController,
  readAllNotificationsController,
} from "./notifications.controller.js";

const router = Router();

// Todas las operaciones son del panel: requieren sesión.
router.use(requireAuth);

router.get("/", getNotificationsController);
router.patch("/read-all", readAllNotificationsController);

export default router;