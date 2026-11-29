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
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageDirectories = [
  "packages/petri",
  "packages/process-values",
  "packages/expressions",
  "packages/workflow",
  "client/packages/http-client",
  "client/packages/worklist",
];
const packedPackages = new Set<string>();
const root = fileURLToPath(new URL("../", import.meta.url));

const [, , channel, version, outputPath] = process.argv;
const releaseVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const devVersion =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-dev\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
if (
  !version ||
  !outputPath ||
  !(
    (channel === "release" && releaseVersion.test(version)) ||
    (channel === "dev" && devVersion.test(version))
  )
) {
  throw new Error(
    "Usage: pnpm pack:release <version> <output-directory> or pnpm pack:dev <version>-dev.<run>.<attempt> <output-directory>",
  );
}

const outputDirectory = resolve(outputPath);
const stagingDirectory = await mkdtemp(
  join(dirname(outputDirectory), ".getriebe-npm-"),
);
const archivesDirectory = join(stagingDirectory, "archives");

try {
  await mkdir(archivesDirectory);
  for (const [index, relativePath] of packageDirectories.entries()) {
    const sourceDirectory = join(root, relativePath);
    const directory = basename(sourceDirectory);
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
    const files = manifest.files;
    if (
      !Array.isArray(files) ||
      !files.every((file) => typeof file === "string")
    ) {
      throw new Error(`${name} must declare its release files`);
    }
    for (const file of [...files, "README.md"]) {
      const destination = join(packageDirectory, file);
      await mkdir(dirname(destination), { recursive: true });
      await cp(join(sourceDirectory, file), destination, { recursive: true });
    }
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
  process.stdout.write(`Packed npm version ${version} in ${outputDirectory}\n`);
} finally {
  await rm(stagingDirectory, { recursive: true, force: true });
}
