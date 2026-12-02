import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

function filesUnder(directory: string, extension: string): string[] {
  return readdirSync(join(root, directory), { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(extension))
    .map((path) => join(directory, path).split(sep).join("/"));
}

/** `server/api/flow/gestion-donacion/[id].post.ts` → `/api/flow/gestion-donacion/[^/]+` */
function routePattern(serverFile: string): RegExp {
  const path = serverFile
    .replace(/^server/, "")
    .replace(/\.(get|post)\.ts$/, "")
    .replace(/\[[^\]]+\]/g, "[^/]+");
  return new RegExp(`^${path}$`);
}

it("sends every flow page request to an endpoint that exists", () => {
  const routes = filesUnder("server/api/flow", ".ts").map(routePattern);

  const missing = filesUnder("pages", ".vue").flatMap((page) => {
    const source = readFileSync(join(root, page), "utf8");
    return [...source.matchAll(/(["`])(\/api\/flow\/[^"`]*)\1/g)]
      .map((match) => match[2].split("?")[0].replace(/\$\{[^}]+\}/g, "param"))
      .filter((url) => !routes.some((route) => route.test(url)))
      .map((url) => `${relative(root, join(root, page)).split(sep).join("/")} → ${url}`);
  });

  expect(missing).toEqual([]);
});
