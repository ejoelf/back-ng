import { Router } from "express";
import { loginController, refreshController } from "./auth.controller.js";
import { loginLimiter } from "../../middlewares/rateLimit.middleware.js";

const router = Router();

// ✅ pública
router.post("/login", loginLimiter, loginController);

// ✅ nuevo: renueva el access token usando el refresh token
router.post("/refresh", refreshController);

export default router;