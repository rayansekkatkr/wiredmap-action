import express from "express";
import { requireUser } from "./guards.js";
import { orders } from "./orders.js";
import { refunds } from "./refunds.js";

const app = express();
app.use(requireUser);
app.use("/orders", orders);
app.use("/refunds", refunds);
app.listen(3000);
