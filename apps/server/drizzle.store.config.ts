import { readdirSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "drizzle-kit";

const schema = readdirSync("./src", { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .flatMap((folder) =>
    readdirSync(join("./src", folder.name))
      .filter((file) => /^schema(\.[a-z-]+)?\.ts$/.test(file))
      .map((file) => `./src/${folder.name}/${file}`),
  )
  .sort();

export default defineConfig({
  dialect: "sqlite",
  schema: [...schema, "./drizzle/preserved-schema.ts"],
  out: "./drizzle/store",
});
