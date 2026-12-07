// Prints what discovery really finds on this machine, without revealing addresses:
//   npm run live-check
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { inputLimitFor, loadConfig, thinkingVariants } from "../core/config.js";
import { tailscaleCliCandidates, type ExecFn } from "../core/discovery.js";
import { scanAll } from "../core/scan.js";

const run = promisify(execFile);
const exec: ExecFn = async (cmd, args) => {
  const { stdout } = await run(cmd, args, { timeout: 5000, windowsHide: true });
  return { stdout: String(stdout) };
};

const config = loadConfig();
console.log(`platform=${process.platform} node=${process.version}`);
console.log(
  `config: extraHosts=${config.extraHosts.length} lan=${config.enableLanScan} tailscale=${config.enableTailscale}`,
);

for (const cmd of tailscaleCliCandidates()) {
  try {
    const { stdout } = await exec(cmd, ["status", "--json"]);
    const peers = Object.values((JSON.parse(stdout) as { Peer?: Record<string, { Online?: boolean }> }).Peer ?? {});
    console.log(`tailscale CLI: OK via "${cmd}" (${peers.filter((p) => p.Online).length} of ${peers.length} peers online)`);
    break;
  } catch (error) {
    console.log(`tailscale CLI: not usable via "${cmd}" (${(error as NodeJS.ErrnoException).code ?? "error"})`);
  }
}

const started = Date.now();
const { found, scannedHosts, warnings } = await scanAll({ config, exec, hostNames: new Map() });
console.log(`scan: ${Date.now() - started} ms, ${scannedHosts} host(s) scanned, ${found.size} server(s) found`);

for (const { server, models } of found.values()) {
  const name = server.hostName ? ` "${server.hostName}"` : "";
  console.log(`- ${server.label}${name} :${server.port} [${server.source}] ${models.length} model(s)`);
  for (const m of models.slice(0, 5)) {
    const modality = m.vision ? "text+image" : "text";
    // What the plugins declare: context = the window, input = what one request is planned to fill
    // (only set where parallel requests may share one KV pool), output = the output budget.
    const planned = inputLimitFor(m, config);
    const slots = m.parallelSlots ? ` slots=${m.parallelSlots}${m.sharedKv === true ? " shared-kv" : m.sharedKv === null && m.parallelSlots > 1 ? " kv=?" : ""}` : "";
    console.log(
      `    ${m.id.slice(0, 48).padEnd(48)} ctx=${String(m.contextWindow).padStart(7)} (${m.contextSource})` +
        `${planned ? ` input=${planned}` : ""} output=${planned ? Math.min(m.maxTokens, planned) : m.maxTokens}${slots} ${modality}${m.reasoning ? " reasoning" : ""}`,
    );
    const variants = thinkingVariants(m).map((v) => v.id);
    if (variants.length > 0) console.log(`      thinking variants: ${variants.join(", ")}`);
  }
  if (models.length > 5) console.log(`    ... ${models.length - 5} more`);
}
for (const w of warnings) console.log(`warning: ${w}`);
