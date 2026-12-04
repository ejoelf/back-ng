import { requireAuth } from "../../middlewares/auth.middleware.js";
import { Router } from "express";
import {
  listServicesController,
  createServiceController,
  updateServiceController,
  deleteServiceController,
} from "./service.controller.js";

const router = Router();

// Todas las operaciones son del panel: requieren sesión.
router.use(requireAuth);

router.get("/", listServicesController);
router.post("/", createServiceController);
router.patch("/:id", updateServiceController);
router.delete("/:id", deleteServiceController);

export default router;