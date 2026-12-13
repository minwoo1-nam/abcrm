#!/usr/bin/env node
import { createApp } from "../app.js";
import { seed } from "../seed.js";

const app = await createApp();
const results = await seed(app.store, app.pipeline);
for (const r of results) console.log(r.status, r.reason ?? r.activityId);
await app.close();
