// Builds dist/uptime-deploy.js (Remix script with embedded ABI and bytecode)
// and dist/uptime-standard-input.json (Arbiscan "Standard-Json-Input" verification file).
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
const art = (n) => JSON.parse(fs.readFileSync(path.join(root, "artifacts/contracts/Uptime.sol", n + ".json")));
const ART = {};
for (const n of ["MockUSDC", "RobotRegistry", "UptimeLog", "FleetVault"]) {
  const a = art(n);
  ART[n] = { abi: a.abi, bytecode: a.bytecode };
}
const tpl = fs.readFileSync(path.join(__dirname, "remix-template.js"), "utf8");
if (!tpl.includes("__ARTIFACTS__")) throw new Error("placeholder missing");
const out = tpl.replace("__ARTIFACTS__", JSON.stringify(ART));
fs.mkdirSync(path.join(root, "dist"), { recursive: true });
fs.writeFileSync(path.join(root, "dist/uptime-deploy.js"), out);

const biDir = path.join(root, "artifacts/build-info");
const files = fs.readdirSync(biDir);
if (files.length !== 1) throw new Error("expected exactly one build-info file, got " + files.length);
const bi = JSON.parse(fs.readFileSync(path.join(biDir, files[0])));
fs.writeFileSync(path.join(root, "dist/uptime-standard-input.json"), JSON.stringify(bi.input));
console.log("dist/uptime-deploy.js", out.length, "bytes; standard input", JSON.stringify(bi.input).length, "bytes; solc", bi.solcLongVersion);
