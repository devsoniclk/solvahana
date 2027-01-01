import { configuration } from "./config.js";
import { recovery } from "./recovery.js";
try {
  if (!configuration(process.env).local) throw Error();
  const result = await recovery(
    ".local",
    process.argv.slice(2),
    process.env.SOLVAHANA_BACKUP_KEY,
  );
  console.log(JSON.stringify(result, null, 2));
  if ("verified" in result && result.blocked) process.exitCode = 2;
} catch (error: any) {
  console.error(
    error.code === "EEXIST"
      ? "Destination exists or database locked. Use an unused destination and stop the local service."
      : "Recovery failed. Check the embedded workspace, backup key, archive and reconciliation status. See the recovery guide.",
  );
  process.exitCode = 1;
}
