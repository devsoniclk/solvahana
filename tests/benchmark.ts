import { runReadLoad } from "./read-load.js";
const result = await runReadLoad();
console.log(JSON.stringify(result, null, 2));
if (!result.withinLocalTarget) process.exitCode = 1;
