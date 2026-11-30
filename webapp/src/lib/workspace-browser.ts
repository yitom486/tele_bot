export interface WorkspaceBreadcrumb {
  label: string;
  path: string;
}

export function normalizePosixPath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const collapsed = trimmed.replace(/\/+/g, "/");
  if (collapsed === "/") return "/";
  return collapsed.replace(/\/+$/, "");
}

function isSameOrChildPath(target: string, root: string): boolean {
  if (!target || !root) return false;
  if (root === "/") return target.startsWith("/");
  return target === root || target.startsWith(`${root}/`);
}

export function isInsideAnyRoot(
  targetPath: string,
  rootPaths: readonly string[],
): boolean {
  const normTarget = normalizePosixPath(targetPath);
  if (!normTarget) return false;
  return rootPaths.some((root) => {
    const normRoot = normalizePosixPath(root);
    return isSameOrChildPath(normTarget, normRoot);
  });
}

function formatRootLabel(normRoot: string, normHome: string): string {
  if (!normHome) return normRoot;
  if (normRoot === normHome) return "~";
  if (isSameOrChildPath(normRoot, normHome)) {
    const rel = normRoot.slice(normHome.length).replace(/^\/+/, "");
    return rel ? `~/${rel}` : "~";
  }
  return normRoot;
}

export function buildWorkspaceBreadcrumbs(
  currentPath: string,
  homePath: string,
  rootPaths: readonly string[] = [],
): WorkspaceBreadcrumb[] {
  const normCurrent = normalizePosixPath(currentPath) || "/";
  const normHome = normalizePosixPath(homePath);

  let matchedRoot = "";
  for (const rawRoot of rootPaths) {
    const normRoot = normalizePosixPath(rawRoot);
    if (isSameOrChildPath(normCurrent, normRoot) && normRoot.length > matchedRoot.length) {
      matchedRoot = normRoot;
    }
  }

  if (matchedRoot) {
    const rel =
      matchedRoot === "/"
        ? normCurrent.replace(/^\/+/, "")
        : normCurrent.slice(matchedRoot.length).replace(/^\/+/, "");
    const parts = rel ? rel.split("/").filter(Boolean) : [];
    const crumbs: WorkspaceBreadcrumb[] = [
      { label: formatRootLabel(matchedRoot, normHome), path: matchedRoot },
    ];
    let acc = matchedRoot === "/" ? "" : matchedRoot;
    for (const part of parts) {
      acc = `${acc}/${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  if (normHome && isSameOrChildPath(normCurrent, normHome)) {
    const rel = normCurrent.slice(normHome.length).replace(/^\/+/, "");
    const parts = rel ? rel.split("/").filter(Boolean) : [];
    const crumbs: WorkspaceBreadcrumb[] = [{ label: "~", path: normHome }];
    let acc = normHome === "/" ? "" : normHome;
    for (const part of parts) {
      acc = `${acc}/${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  const parts = normCurrent.split("/").filter(Boolean);
  const crumbs: WorkspaceBreadcrumb[] = [{ label: "/", path: "/" }];
  let acc = "";
  for (const part of parts) {
    acc = `${acc}/${part}`;
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}
