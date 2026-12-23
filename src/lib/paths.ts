// Path utilities: normalization, ignore patterns, binary extensions.
// Pure functions, no side effects.

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "target",
  "obj",
  "bin",
  "out",
  "coverage",
  ".nyc_output",
  "__pycache__",
  ".venv",
  "venv",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  ".turbo",
  ".parcel-cache",
  ".gradle",
  ".dart_tool",
  "Pods",
  "DerivedData",
  ".terraform",
  ".idea",
  ".vs",
  "bower_components",
  "jspm_packages",
  "vendor",
  ".ruff_cache",
  ".pytest_cache",
  ".mypy_cache",
  ".tox",
  ".eggs",
  "htmlcov",
  ".nox",
]);

// Directory substrings: nested Python environments, etc.
const IGNORED_DIR_SUBSTRINGS = ["site-packages"];

const BINARY_EXTS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "tiff", "tif", "ico", "psd", "xcf",
  "pdf", "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "jar", "war",
  "exe", "dll", "so", "dylib", "sys", "com",
  "mp3", "wav", "flac", "ogg", "m4a", "aac",
  "mp4", "avi", "mkv", "mov", "wmv", "flv", "webm",
  "sqlite", "sqlite3", "db", "mdb",
  "wasm", "class", "pyc", "pyo", "pyd", "o", "a", "lib", "obj", "exe",
  "ttf", "otf", "woff", "woff2", "eot",
  "snap", "bin", "dat", "pak", "asar",
  "doc", "xls", "ppt", "docx", "xlsx", "pptx", "odt", "ods", "odp",
  "dmg", "iso", "img",
]);

/** Path normalization: separators → "/", collapsing "//", resolving "." and "..". */
export function normalizePath(p: string): string {
  let s = String(p ?? "").replace(/\\/g, "/");
  const driveMatch = /^([A-Za-z]:)\//.exec(s);
  const drive = driveMatch ? driveMatch[1]! : "";
  if (driveMatch) s = s.slice(driveMatch[0].length);
  const isAbs = s.startsWith("/");
  s = s.replace(/\/{2,}/g, "/");
  const out: string[] = [];
  for (const seg of s.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  const prefix = drive ? `${drive}/` : isAbs ? "/" : "";
  return prefix + out.join("/");
}

/** Whether dependencies/build artifacts are ignored (path with POSIX separators). */
export function isIgnoredPath(relPath: string): boolean {
  const norm = normalizePath(relPath);
  const segments = norm.split("/").filter(Boolean);
  // The last segment is the file name, directories are all the others (but we
  // check it too: a file named like an ignored directory is rare, nesting matters).
  for (let i = 0; i < segments.length - (segments.length > 0 ? 1 : 0); i++) {
    const seg = segments[i]!;
    if (IGNORED_DIRS.has(seg)) return true;
    if (seg.endsWith(".egg-info")) return true;
    for (const sub of IGNORED_DIR_SUBSTRINGS) {
      if (seg.includes(sub)) return true;
    }
  }
  return false;
}

/** Whether the extension is binary (heuristic based on the file name). */
export function isBinaryExt(path: string): boolean {
  const base = fileName(path);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  return BINARY_EXTS.has(base.slice(dot + 1).toLowerCase());
}

/** Path `p` relative to `directory`; null if outside. */
export function relativeTo(directory: string, p: string): string | null {
  const dir = normalizePath(directory).replace(/\/+$/, "");
  const full = normalizePath(p);
  if (!dir) return full;
  if (full === dir) return ".";
  if (full.startsWith(dir + "/")) return full.slice(dir.length + 1);
  // Windows: case-insensitive comparison for drive paths.
  const hasDrive = /^[A-Za-z]:\//.test(dir);
  if (hasDrive && full.toLowerCase().startsWith(dir.toLowerCase() + "/")) {
    return full.slice(dir.length + 1);
  }
  return null;
}

export function fileName(path: string): string {
  const norm = normalizePath(path);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function dirName(path: string): string {
  const norm = normalizePath(path);
  const idx = norm.lastIndexOf("/");
  return idx > 0 ? norm.slice(0, idx) : "";
}