import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { assert, describe, it } from "poku";

import { parseAllDocuments } from "../core/yaml.js";
import { loadBundleLockfile } from "./bundlePackages.js";
import { parsePnpmLock } from "./parsers-js.js";
import { toPnpmLockV9 } from "./pnpmLockV13.js";

// pnpm 12.31.0 wrote both lockfiles from the same manifests, which hold
// workspace and `file:` dependencies, catalogs, aliases, an override, a
// tarball, an optional dependency and packages with two sets of peers.
const FIXTURES = resolve("test/data/pnpm-lock-v13");
const readFixture = (format) =>
  parseAllDocuments(
    readFileSync(join(FIXTURES, format, "pnpm-lock.yaml"), "utf8"),
  )
    .at(-1)
    .toJS();

/** A document in format v13 with one project, `.`, unless others are given. */
const lockOf = (rest) => ({
  lockfileVersion: "13.0",
  projects: { ".": {} },
  ...rest,
});

const rootVersions = (rest) => {
  const { dependencies } = toPnpmLockV9(lockOf(rest)).importers["."];
  return Object.fromEntries(
    Object.entries(dependencies || {}).map(([name, dep]) => [
      name,
      dep.version,
    ]),
  );
};

describe("pnpm lockfile format v13", () => {
  it("gives the same BOM as the v9 lockfile of the same project", async () => {
    const [v9, v13] = await Promise.all(
      ["v9", "v13"].map((format) =>
        parsePnpmLock(
          join(FIXTURES, format, "pnpm-lock.yaml"),
          { name: "root", version: "1.0.0" },
          [],
          {},
          {},
          {},
          join(FIXTURES, format),
        ),
      ),
    );
    assert.strictEqual(v13.pkgList.length, 21);
    assert.strictEqual(
      v13.pkgList.filter((pkg) => pkg._integrity).length,
      19,
      "all but the two directories have a checksum",
    );
    assert.deepStrictEqual(v13, v9);
  });

  it("resolves the dependencies of every project as v9 records them", () => {
    const withoutPeers = (importers) =>
      JSON.parse(JSON.stringify(importers).replace(/\([^)]*\)/g, ""));
    const v9 = readFixture("v9");
    const read = toPnpmLockV9(readFixture("v13"));
    assert.deepStrictEqual(read.importers, withoutPeers(v9.importers));
    assert.deepStrictEqual(
      Object.keys(read.snapshots).sort(),
      Object.keys(v9.snapshots).sort(),
    );
  });

  it("matches a bundle to the packages and projects of a v13 lockfile", async () => {
    const [v9, v13] = await Promise.all(
      ["v9", "v13"].map((format) =>
        loadBundleLockfile(
          join(FIXTURES, format, "pnpm-lock.yaml"),
          join(FIXTURES, format),
        ),
      ),
    );
    assert.ok(v13.direct.get("renamed")?.name === "is-odd");
    for (const field of ["direct", "members", "byStoreDir"]) {
      assert.deepStrictEqual(
        [...v13[field].keys()].sort(),
        [...v9[field].keys()].sort(),
        field,
      );
    }
  });

  it("leaves every other lockfile as it is", () => {
    const v9 = readFixture("v9");
    assert.strictEqual(toPnpmLockV9(v9), v9);
    // node_modules/.pnpm/lock.yaml of a project whose lockfile is in v13
    const installed = { ...v9, lockfileVersion: "13.0" };
    assert.strictEqual(toPnpmLockV9(installed), installed);
    assert.strictEqual(toPnpmLockV9(undefined), undefined);
  });

  it("links a workspace dependency from the project that declares it", () => {
    const { importers } = toPnpmLockV9(
      lockOf({
        projects: {
          ".": { name: "root" },
          "packages/a": {
            dependencies: { b: "workspace:*", root: "workspace:^" },
          },
          "packages/b": { name: "b" },
        },
      }),
    );
    assert.deepStrictEqual(importers["packages/a"].dependencies, {
      b: { specifier: "workspace:*", version: "link:../b" },
      root: { specifier: "workspace:^", version: "link:../.." },
    });
  });

  it("reads an injected workspace dependency as its file: entry", () => {
    assert.deepStrictEqual(
      rootVersions({
        projects: {
          ".": {
            dependencies: {
              "@my/b": { specifier: "workspace:*", injected: true },
              other: { specifier: "workspace:@my/b@^1.0.0", injected: true },
            },
          },
        },
        packages: { "@my/b@file:packages/b": {} },
      }),
      {
        "@my/b": "file:packages/b",
        other: "@my/b@file:packages/b",
      },
    );
  });

  it("leaves out a dependency whose version does not follow", () => {
    // pnpm writes a version next to such a specifier and refuses a lockfile
    // without it
    assert.deepStrictEqual(
      rootVersions({
        projects: {
          ".": {
            dependencies: { a: "workspace:*", b: "catalog:", c: null },
          },
        },
      }),
      {},
    );
  });

  it("spells the runtime protocol the way v9 does", () => {
    const { importers, packages } = toPnpmLockV9(
      lockOf({
        projects: { ".": { devDependencies: { node: "tool:24.0.0" } } },
        packages: { "node@tool:24.0.0": { hasBin: true } },
      }),
    );
    assert.deepStrictEqual(importers["."].devDependencies.node, {
      specifier: "runtime:24.0.0",
      version: "runtime:24.0.0",
    });
    assert.deepStrictEqual(packages, {
      "node@runtime:24.0.0": { hasBin: true },
    });
  });

  it("keeps the peers of dependencies further down out of the edges", () => {
    const { snapshots } = toPnpmLockV9(
      lockOf({
        packages: {
          "a@1.0.0": {
            dependencies: { b: { version: "2.0.0", with: { c: "3.0.0" } } },
            peerDependencies: {
              c: { version: "3.0.0", below: true },
              d: { specifier: "*", version: "4.0.0", optional: true },
              e: "*",
            },
          },
        },
      }),
    );
    assert.deepStrictEqual(snapshots, {
      "a@1.0.0(c@3.0.0)(d@4.0.0)": {
        dependencies: { b: "2.0.0" },
        optionalDependencies: { d: "4.0.0" },
      },
    });
  });

  it("adds what a snapshot differs in to what all of them share", () => {
    const { packages, snapshots } = toPnpmLockV9(
      lockOf({
        packages: {
          "a@1.0.0": {
            integrity: "sha512-AAAA",
            resolution: { tarball: "https://example.com/a-1.0.0.tgz" },
            dependencies: { b: "2.0.0" },
            snapshots: [
              { dependencies: { c: "3.0.0" }, optional: true },
              { dependencies: { c: "3.1.0" } },
            ],
          },
        },
      }),
    );
    assert.deepStrictEqual(packages["a@1.0.0"], {
      resolution: {
        tarball: "https://example.com/a-1.0.0.tgz",
        integrity: "sha512-AAAA",
      },
    });
    assert.deepStrictEqual(snapshots, {
      "a@1.0.0": {
        dependencies: { b: "2.0.0", c: "3.0.0" },
        optionalDependencies: {},
        optional: true,
      },
      "a@1.0.0(2)": {
        dependencies: { b: "2.0.0", c: "3.1.0" },
        optionalDependencies: {},
      },
    });
  });
});
