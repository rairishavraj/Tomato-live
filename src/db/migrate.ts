import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Database } from "./pool.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export async function runMigrations(db: Database): Promise<void> {
  const schemaPath = join(__dirname, "schema.sql");
  const sql = await readFile(schemaPath, "utf-8");
  await db.exec(sql);
}
