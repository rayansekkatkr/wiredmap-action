import { Router } from "express";
import { Order } from "./models.js";

export const orders = Router();
orders.get("/", async (req, res) => res.json(await Order.find()));
orders.put("/:id", async (req, res) => res.json(await Order.findByIdAndUpdate(req.params.id, req.body)));
orders.delete("/:id", async (req, res) => res.json(await Order.findByIdAndDelete(req.params.id)));
