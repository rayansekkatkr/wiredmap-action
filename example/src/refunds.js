import { Router } from "express";
import Stripe from "stripe";
import { Order } from "./models.js";

const stripe = new Stripe(process.env.STRIPE_KEY);
export const refunds = Router();
refunds.post("/", async (req, res) => {
  await stripe.refunds.create({ charge: req.body.charge });
  res.json(await Order.findByIdAndUpdate(req.body.order, { paid: false }));
});
