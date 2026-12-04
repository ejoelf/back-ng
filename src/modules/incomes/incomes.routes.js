import { requireAuth } from "../../middlewares/auth.middleware.js";
import { Router } from "express";
import {
  getIncomeByAppointmentIdController,
  listIncomesByDateController,
  markIncomePaidController,
  setIncomeStatusController,
  createManualIncomeController,
  listIncomesByRangeController,
  getClientsDebtStatusController,
} from "./incomes.controller.js";

const router = Router();

router.get("/incomes/by-appointment/:appointmentId", requireAuth, getIncomeByAppointmentIdController);
router.get("/incomes/by-date", requireAuth, listIncomesByDateController);
router.get("/incomes/range", requireAuth, listIncomesByRangeController);
router.get("/incomes/client-status", requireAuth, getClientsDebtStatusController);

router.post("/incomes/mark-paid", requireAuth, markIncomePaidController);
router.post("/incomes/manual", requireAuth, createManualIncomeController);

router.patch("/incomes/:id/status", requireAuth, setIncomeStatusController);

export default router;