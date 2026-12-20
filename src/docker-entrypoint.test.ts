import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "@jest/globals";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const entrypoint = resolve("docker-entrypoint.sh");
const packages = [
  {
    name: "@actual-app/api",
    version: "1.0.0",
    main: "index.cjs",
    dependencies: { "entrypoint-native-fixture": "1.0.0" },
  },
  { name: "@actual-app/api", version: "1.1.0", main: "index.cjs" },
  {
    name: "entrypoint-native-fixture",
    version: "1.0.0",
    main: "ready.json",
    scripts: {
      install: `node -e "require('fs').writeFileSync('ready.json', 'true')"`,
    },
  },
];
const archives = new Map<string, Buffer>();
let fixture: string;
let app: string;
let registry: string;
let requests: string[];
const server = createServer((request, response) => {
  const url = decodeURIComponent(request.url!);
  requests.push(url);
  const archive = archives.get(url);
  if (archive) {
    response.end(archive);
    return;
  }
  const versions = packages.filter((pkg) => `/${pkg.name}` === url);
  if (!versions.length) {
    response.writeHead(404).end();
    return;
  }
  response.setHeader("Content-Type", "application/json");
  response.end(
    JSON.stringify({
      name: versions[0].name,
      "dist-tags": { latest: versions.at(-1)!.version },
      versions: Object.fromEntries(
        versions.map((pkg) => [
          pkg.version,
          {
            ...pkg,
            dist: { tarball: `${registry}/${pkg.name}-${pkg.version}.tgz` },
          },
        ]),
      ),
    }),
  );
});

beforeAll(async () => {
  fixture = resolve(`.entrypoint-fixture-${randomUUID()}`);
  for (const pkg of packages) {
    const directory = join(fixture, pkg.name, pkg.version);
    await mkdir(join(directory, "package"), { recursive: true });
    await writeFile(
      join(directory, "package/package.json"),
      JSON.stringify(pkg),
    );
    await writeFile(
      join(directory, "package/index.cjs"),
      `module.exports = {version: "${pkg.version}", ready: ${
        pkg.version === "1.0.0" && pkg.name === "@actual-app/api"
          ? `require("entrypoint-native-fixture")`
          : "true"
      }};`,
    );
    await exec("tar", ["-czf", "package.tgz", "package"], { cwd: directory });
    archives.set(
      `/${pkg.name}-${pkg.version}.tgz`,
      await readFile(join(directory, "package.tgz")),
    );
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No registry port");
  registry = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await rm(fixture, { recursive: true, force: true });
});

const program = `
  const fs = require("fs");
  const api = require("@actual-app/api");
  if (!api.ready) process.exit(43);
  console.log("app-version=" + api.version, ...process.argv.slice(1));
  fs.writeSync(process.env.MONEYMAN_UNSAFE_STDOUT === "true" ? 1 : Number(process.env.MONEYMAN_PUBLIC_LOG_FD), "public-status\\n");
`;

beforeEach(async () => {
  requests = [];
  app = join(fixture, `app with spaces-${randomUUID()}`);
  await mkdir(join(app, "node_modules/@actual-app/api"), { recursive: true });
  await mkdir(join(app, "dst"));
  const manifest = {
    name: "entrypoint-app-fixture",
    version: "1.0.0",
    dependencies: { "@actual-app/api": "^1.1.0" },
    scripts: {
      prepare: `node -e "process.exit(42)"`,
      postinstall: `node -e "process.exit(42)"`,
    },
  };
  await writeFile(join(app, "package.json"), JSON.stringify(manifest));
  await writeFile(
    join(app, "package-lock.json"),
    JSON.stringify({
      name: manifest.name,
      version: manifest.version,
      lockfileVersion: 3,
      packages: {
        "": manifest,
        "node_modules/@actual-app/api": {
          version: "1.1.0",
          resolved: `${registry}/@actual-app/api-1.1.0.tgz`,
        },
      },
    }),
  );
  await writeFile(
    join(app, "node_modules/@actual-app/api/package.json"),
    JSON.stringify(packages[1]),
  );
  await writeFile(
    join(app, "node_modules/@actual-app/api/index.cjs"),
    `module.exports = {version: "1.1.0", ready: true};`,
  );
  await writeFile(join(app, "dst/index.js"), program);
});

afterEach(async () => {
  await rm(app, { recursive: true, force: true });
});

function run(version?: string, unsafe = false, args: string[] = []) {
  return exec("sh", [entrypoint, ...args], {
    cwd: app,
    timeout: 20_000,
    env: {
      PATH: process.env.PATH,
      HOME: app,
      NODE_ENV: "production",
      MONEYMAN_ACTUAL_API_VERSION: version ?? "",
      MONEYMAN_UNSAFE_STDOUT: String(unsafe),
      MONEYMAN_LOG_FILE_PATH: join(app, "private.log"),
      MONEYMAN_PUBLIC_LOG_FD: "4",
      npm_config_registry: registry,
      npm_config_cache: join(app, "cache"),
      npm_config_fetch_retries: "0",
      npm_config_update_notifier: "false",
    },
  });
}

test("pins with real npm and dependency lifecycle scripts, without changing manifests or leaking startup logs", async () => {
  const manifest = await readFile(join(app, "package.json"), "utf8");
  const lock = await readFile(join(app, "package-lock.json"), "utf8");
  const result = await run("1.0.0", false, [
    "node",
    "-e",
    program,
    "argument with spaces",
  ]);
  expect(result).toMatchObject({ stdout: "public-status\n", stderr: "" });
  expect(await readFile(join(app, "private.log"), "utf8")).toContain(
    "app-version=1.0.0 argument with spaces",
  );
  expect(await readFile(join(app, "package.json"), "utf8")).toBe(manifest);
  expect(await readFile(join(app, "package-lock.json"), "utf8")).toBe(lock);
}, 30_000);

test.each([undefined, "", "1.1.0"])(
  "uses the bundled version without registry access for %s",
  async (version) => {
    expect(await run(version)).toMatchObject({
      stdout: "public-status\n",
      stderr: "",
    });
    expect(await readFile(join(app, "private.log"), "utf8")).toContain(
      "app-version=1.1.0",
    );
    expect(requests).toEqual([]);
  },
);

test("latest checks the registry even when the newest version is installed", async () => {
  await run("latest");
  expect(requests).toContain("/@actual-app/api");
  expect(await readFile(join(app, "private.log"), "utf8")).toContain(
    "app-version=1.1.0",
  );
}, 30_000);

test.each(["9.9.9", "not a version"])(
  "stops before launch on an unavailable or invalid version: %s",
  async (version) => {
    await expect(run(version)).rejects.toMatchObject({
      code: 1,
      stdout: "",
      stderr: "",
    });
    const log = await readFile(join(app, "private.log"), "utf8");
    expect(log).toContain("failed to install @actual-app/api@");
    expect(log).not.toContain("app-version=");
  },
  30_000,
);

test("unsafe stdout includes startup and application diagnostics", async () => {
  const result = await run("1.0.0", true);
  expect(result.stdout).toContain("app-version=1.0.0");
  expect(result.stderr).toContain("installing @actual-app/api@1.0.0");
}, 30_000);
