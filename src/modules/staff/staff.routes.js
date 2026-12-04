import { requireAuth } from "../../middlewares/auth.middleware.js";
import { Router } from "express";
import {
  listStaffController,
  getStaffByIdController,
  createStaffController,
  updateStaffController,
  deleteStaffController,
} from "./staff.controller.js";

const router = Router();

// Todas las operaciones son del panel: requieren sesión.
router.use(requireAuth);

router.get("/", listStaffController);
router.get("/:id", getStaffByIdController);
router.post("/", createStaffController);
router.patch("/:id", updateStaffController);
router.delete("/:id", deleteStaffController);

export default router;