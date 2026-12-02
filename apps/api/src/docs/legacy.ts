// T-32: every path that says `clients` also answers as `departments`. The documentation is written once, under the new
// name; this adds the old path as a deprecated twin of each operation. Deleted with the old names in the removal commit.

type Operation = Record<string, unknown>;
type PathItem = Record<string, Operation>;

export function withLegacyPaths(paths: Record<string, PathItem>) {
  const out: Record<string, PathItem> = {};
  for (const [path, item] of Object.entries(paths)) {
    out[path] = item;
    if (!path.includes('/departments')) continue;
    const old = path.replace('/departments', '/clients');
    out[old] = Object.fromEntries(
      Object.entries(item).map(([method, op]) => [
        method,
        {
          ...op,
          deprecated: true,
          summary: `${String(op.summary)} (deprecated path: use ${path})`,
        },
      ]),
    );
  }
  return out;
}
