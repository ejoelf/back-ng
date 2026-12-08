import { Router } from "express";
import {
  getPublicAvailabilityController,
  getAppointmentsAvailableController,
  listAppointmentsByDateController,
  getDayScheduleController,
  listAppointmentsController,
  createPublicAppointmentController,
  createManualAppointmentController,
  updateAppointmentStatusController,
  cancelAppointmentController,
  rescheduleAppointmentController,
  getAppointmentByCodeController,
  cancelAppointmentByCodeController,
  rescheduleAppointmentByCodeController,
} from "./appointments.controller.js";
import { requireAuth } from "../../middlewares/auth.middleware.js";
import { searchPublicAppointments } from "./appointments.public.controller.js";

import { publicLookupLimiter } from "../../middlewares/rateLimit.middleware.js";

const router = Router();

// =========================
// Públicas
// =========================
router.get("/public/availability", getPublicAvailabilityController);
router.post("/appointments/public", createPublicAppointmentController);
router.post("/appointments/search-public", publicLookupLimiter, searchPublicAppointments);

// Gestión pública por código
router.get("/appointments/by-code/:code", publicLookupLimiter, getAppointmentByCodeController);
router.post("/appointments/cancel-by-code", publicLookupLimiter, cancelAppointmentByCodeController);
router.post("/appointments/reschedule-by-code", publicLookupLimiter, rescheduleAppointmentByCodeController);

// =========================
// Privadas
// =========================
router.get("/appointments", requireAuth, listAppointmentsController);
router.get("/appointments/available", requireAuth, getAppointmentsAvailableController);
router.get("/appointments/by-date", requireAuth, listAppointmentsByDateController);
router.get("/appointments/day-schedule", requireAuth, getDayScheduleController);
router.post("/appointments", requireAuth, createManualAppointmentController);
router.patch("/appointments/:id/status", requireAuth, updateAppointmentStatusController);
router.post("/appointments/:id/cancel", requireAuth, cancelAppointmentController);
router.post("/appointments/:id/reschedule", requireAuth, rescheduleAppointmentController);

export default router;