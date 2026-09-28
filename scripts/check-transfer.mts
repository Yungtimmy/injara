import { getTransferById } from "../src/services/flutterwave.js";

const id = Number(process.argv[2] ?? 117606275);
const t = await getTransferById(id);
console.log(JSON.stringify(t, null, 2));
