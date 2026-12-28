import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import * as icons from "lucide-react";
import { expect, it } from "vitest";

it("uses one source location per icon, including Lucide aliases", () => {
  const seen = new Map<unknown, string>();
  const collisions: string[] = [];
  for (const file of readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" })
    .map(String)
    .filter((f) => f.endsWith(".tsx"))) {
    const source = readFileSync(resolve(import.meta.dirname, file), "utf8");
    for (const match of source.matchAll(/import\s*\{([^}]+)\}\s*from\s*["']lucide-react["']/g)) {
      for (const token of match[1]!.split(",")) {
        const name = token.trim().split(/\s/)[0] as keyof typeof icons;
        if (!name || !icons[name]) continue;
        const label = file + " / " + name;
        const other = seen.get(icons[name]);
        if (other) collisions.push(other + " = " + label);
        seen.set(icons[name], label);
      }
    }
  }
  expect(seen.size).toBeGreaterThan(0);
  expect(collisions).toEqual([]);
});
