import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

const dir = fileURLToPath(new URL("../migrations/", import.meta.url));
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
    console.log(`applying ${file}`);
    await client.query(await readFile(dir + file, "utf8"));
  }
} finally {
  await client.end();
}
