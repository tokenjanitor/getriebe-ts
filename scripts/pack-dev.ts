import { execFileSync } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageDirectories = [
  "petri",
  "process-values",
  "expressions",
  "workflow",
];
const packedPackages = new Set<string>();
const packagesRoot = fileURLToPath(new URL("../packages/", import.meta.url));

const [, , version, outputPath] = process.argv;
if (
  !version ||
  !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-dev\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(
    version,
  ) ||
  !outputPath
) {
  throw new Error(
    "Usage: pnpm pack:dev <version>-dev.<run>.<attempt> <output-directory>",
  );
}

const outputDirectory = resolve(outputPath);
const stagingDirectory = await mkdtemp(
  join(dirname(outputDirectory), ".getriebe-npm-"),
);
const archivesDirectory = join(stagingDirectory, "archives");

try {
  await mkdir(archivesDirectory);
  for (const [index, directory] of packageDirectories.entries()) {
    const sourceDirectory = join(packagesRoot, directory);
    const packageDirectory = join(stagingDirectory, directory);
    const manifest = JSON.parse(
      await readFile(join(sourceDirectory, "package.json"), "utf8"),
    ) as Record<string, unknown>;
    const name = `@getriebe/${directory}`;
    if (manifest.name !== name) {
      throw new Error(`Expected ${name} in ${sourceDirectory}`);
    }

    const dependencies = (manifest.dependencies ?? {}) as Record<
      string,
      string
    >;
    for (const [dependency, range] of Object.entries(dependencies)) {
      if (!range.startsWith("workspace:")) {
        continue;
      }
      if (range !== "workspace:*" || !packedPackages.has(dependency)) {
        throw new Error(
          `${name} has an unsupported workspace dependency: ${dependency}@${range}`,
        );
      }
      dependencies[dependency] = version;
    }

    manifest.version = version;
    delete manifest.private;
    await mkdir(packageDirectory);
    await cp(join(sourceDirectory, "dist"), join(packageDirectory, "dist"), {
      recursive: true,
    });
    await cp(
      join(sourceDirectory, "README.md"),
      join(packageDirectory, "README.md"),
    );
    await writeFile(
      join(packageDirectory, "package.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    execFileSync(
      "npm",
      ["pack", "--ignore-scripts", "--pack-destination", stagingDirectory],
      {
        cwd: packageDirectory,
        stdio: "inherit",
      },
    );

    const archive = `getriebe-${directory}-${version}.tgz`;
    const order = String(index + 1).padStart(2, "0");
    await rename(
      join(stagingDirectory, archive),
      join(archivesDirectory, `${order}-${archive}`),
    );
    packedPackages.add(name);
  }
  await rename(archivesDirectory, outputDirectory);
  process.stdout.write(
    `Packed development version ${version} in ${outputDirectory}\n`,
  );
} finally {
  await rm(stagingDirectory, { recursive: true, force: true });
}
