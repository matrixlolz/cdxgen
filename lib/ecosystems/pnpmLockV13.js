/**
 * Reads pnpm's lockfile format v13 (`lockfile.format: v13`) into the shape of
 * v9, which the rest of cdxgen reads.
 *
 * v13 differs from v9 in where things are, not in what is locked: `projects`
 * holds the importers, a dependency whose version follows from its specifier
 * is the specifier alone, an entry of `packages` carries its integrity and
 * its dependencies itself, and a package installed with several sets of peers
 * lists them under `snapshots` instead of having a key for each.
 *
 * See: https://github.com/pnpm/rfcs/pull/72
 */
import { posix } from "node:path";

const IMPORTER_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
];

// What a `packages` entry holds of the graph. v9 keeps these in `snapshots`.
const GRAPH_FIELDS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "snapshots",
  "optional",
];

/** Entries of a map in the lockfile, none for anything else. */
function entriesOf(map) {
  return map && typeof map === "object" ? Object.entries(map) : [];
}

/** v13 spells the `runtime:` protocol of v9 `tool:`. */
function runtimeSpelled(text) {
  return text.replace(/(^|@)tool:/, "$1runtime:");
}

/**
 * Split `name@range` or `name`, keeping the @ of a scope with the name.
 *
 * @param {string} target What follows `npm:` or `workspace:` in a specifier
 * @returns {string[]} The name, and the range where there is one
 */
function splitTarget(target) {
  const at = target.indexOf("@", 1);
  return at < 0 ? [target] : [target.slice(0, at), target.slice(at + 1)];
}

/**
 * Index paths by package name. A name that two paths claim stands for neither.
 *
 * @param {string[][]} claims Name and path pairs
 * @returns {Map<string, string|undefined>} Path by name
 */
function pathsByName(claims) {
  const paths = new Map();
  for (const [name, path] of claims) {
    paths.set(name, paths.has(name) ? undefined : path);
  }
  return paths;
}

/**
 * The version that follows from the specifier of an importer's dependency,
 * where pnpm wrote no version next to it.
 *
 * @param {string} name Name the dependency is installed under
 * @param {string} specifier Specifier as the lockfile records it
 * @param {Object} lock What the specifier can refer to: `catalogs`, the paths
 *   of `injected` packages and of `linked` projects by name, and the
 *   importer's own path, `from`
 * @returns {string|undefined} The version as v9 writes it, undefined when none
 *   follows
 */
function impliedVersion(name, specifier, lock) {
  if (specifier.startsWith("workspace:")) {
    const [target, range] = splitTarget(specifier.slice("workspace:".length));
    // Without a range, the target is the range of the dependency's own name
    const project = range === undefined ? name : target;
    const injected = lock.injected.get(project);
    if (injected !== undefined) {
      return project === name
        ? `file:${injected}`
        : `${project}@file:${injected}`;
    }
    const linked = lock.linked.get(project);
    return linked === undefined
      ? undefined
      : `link:${posix.relative(lock.from, linked) || "."}`;
  }
  if (specifier.startsWith("catalog:")) {
    const catalog = specifier.slice("catalog:".length).trim() || "default";
    const entry = lock.catalogs?.[catalog]?.[name];
    const pinned = entry?.specifier ?? entry;
    if (typeof pinned !== "string") {
      return undefined;
    }
    if (!pinned.startsWith("npm:")) {
      return entry.version ?? pinned;
    }
    const [target, version] = splitTarget(pinned.slice("npm:".length));
    return `${target}@${entry.version ?? version}`;
  }
  return specifier.startsWith("npm:")
    ? specifier.slice("npm:".length)
    : runtimeSpelled(specifier);
}

function readImporter(project, lock) {
  const importer = {};
  for (const field of IMPORTER_FIELDS) {
    const dependencies = [];
    for (const [name, entry] of entriesOf(project?.[field])) {
      const specifier = entry?.specifier ?? entry;
      if (typeof specifier !== "string") {
        continue;
      }
      const version =
        typeof entry.version === "string"
          ? runtimeSpelled(entry.version)
          : impliedVersion(name, specifier, lock);
      if (version) {
        dependencies.push([
          name,
          { specifier: runtimeSpelled(specifier), version },
        ]);
      }
    }
    if (dependencies.length) {
      importer[field] = Object.fromEntries(dependencies);
    }
  }
  return importer;
}

/** The versions of a dependency map. An entry can be a declaration alone. */
function readVersions(dependencies) {
  return entriesOf(dependencies)
    .map(([name, entry]) => [name, entry?.version ?? entry])
    .filter(([, version]) => typeof version === "string")
    .map(([name, version]) => [name, runtimeSpelled(version)]);
}

/**
 * The v9 snapshots of a `packages` entry, one for each set of peers.
 *
 * @param {string} key Key of the entry, `name@version`
 * @param {Object} entry The entry
 * @returns {Array[]} Key and snapshot pairs. A key names the peers the way v9
 *   does, but not the peers of those peers
 */
function readSnapshots(key, entry) {
  const variants = entry.snapshots?.length ? entry.snapshots : [{}];
  const keys = new Set();
  return variants.map((variant) => {
    const bound = [entry, variant].flatMap((holder) =>
      entriesOf(holder.peerDependencies).filter(([, peer]) => peer?.version),
    );
    // `below` marks a peer of a dependency further down, not of this package
    const peers = (optional) =>
      Object.fromEntries(
        bound.filter(
          ([name, peer]) =>
            !peer.below &&
            Boolean(entry.peerDependencies?.[name]?.optional) === optional,
        ),
      );
    const merged = (field, ownPeers) =>
      Object.fromEntries(
        [entry[field], variant[field], ownPeers].flatMap(readVersions),
      );
    const suffix = readVersions(Object.fromEntries(bound))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, version]) =>
        version.indexOf("@", 1) > 0 ? `(${version})` : `(${name}@${version})`,
      )
      .join("");
    let snapshotKey = `${key}${suffix}`;
    for (let copy = 2; keys.has(snapshotKey); copy++) {
      snapshotKey = `${key}${suffix}(${copy})`;
    }
    keys.add(snapshotKey);
    const snapshot = {
      dependencies: merged("dependencies", peers(false)),
      optionalDependencies: merged("optionalDependencies", peers(true)),
    };
    if (entry.optional || variant.optional) {
      snapshot.optional = true;
    }
    return [snapshotKey, snapshot];
  });
}

/**
 * Give a parsed pnpm lockfile the shape of format v9.
 *
 * @param {Object} lock Parsed lockfile document
 * @returns {Object} The same document unless it is in format v13
 */
export function toPnpmLockV9(lock) {
  if (
    !(Number.parseFloat(lock?.lockfileVersion) >= 13) ||
    // node_modules/.pnpm/lock.yaml keeps the v9 shape under the new version
    lock.importers
  ) {
    return lock;
  }
  const { catalogs, patchedDependencies } = lock.settings || {};
  const packages = [];
  const snapshots = [];
  for (const [rawKey, entry] of entriesOf(lock.packages)) {
    const key = runtimeSpelled(rawKey);
    const metadata = { ...entry };
    for (const field of GRAPH_FIELDS) {
      delete metadata[field];
    }
    if (entry?.integrity) {
      metadata.resolution = {
        ...entry.resolution,
        integrity: entry.integrity,
      };
      delete metadata.integrity;
    }
    packages.push([key, metadata]);
    snapshots.push(...readSnapshots(key, entry || {}));
  }
  const projects = entriesOf(lock.projects);
  const injected = pathsByName(
    packages.flatMap(([key]) => {
      const [name, version] = splitTarget(key);
      return version?.startsWith("file:")
        ? [[name, version.slice("file:".length)]]
        : [];
    }),
  );
  const linked = pathsByName(
    projects.flatMap(([path, project]) =>
      project?.name ? [[project.name, path]] : [],
    ),
  );
  return {
    ...lock,
    catalogs,
    patchedDependencies,
    importers: Object.fromEntries(
      projects.map(([path, project]) => [
        path,
        readImporter(project, { catalogs, injected, linked, from: path }),
      ]),
    ),
    packages: Object.fromEntries(packages),
    snapshots: Object.fromEntries(snapshots),
  };
}
