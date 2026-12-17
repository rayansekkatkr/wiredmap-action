import { Router } from "express";
import { requireAdmin } from "./guards.js";
import { Order } from "./models.js";

export const orders = Router();
orders.get("/", async (req, res) => res.json(await Order.find({ user: req.session.user.id })));
orders.put("/:id", requireAdmin, async (req, res) => res.json(await Order.findByIdAndUpdate(req.params.id, req.body)));
orders.delete("/:id", requireAdmin, async (req, res) => res.json(await Order.findByIdAndDelete(req.params.id)));
