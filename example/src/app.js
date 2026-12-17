import express from "express";
import { requireUser } from "./guards.js";
import { orders } from "./orders.js";

const app = express();
app.use(requireUser);
app.use("/orders", orders);
app.listen(3000);
