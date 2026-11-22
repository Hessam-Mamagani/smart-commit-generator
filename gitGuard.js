const fs = require("fs");
const path = require("path");
const { formatBytes, normalizeRelPath } = require("./smartDiff");

const SAFE_ENV_TEMPLATES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.defaults",
  ".env.schema",
  ".env.dist",
]);

const SECRET_FILE_BASENAMES = new Set([
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "credentials.json",
  "serviceaccountkey.json",
  "service-account.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "appsettings.secrets.json",
  ".pypirc",
  ".netrc",
  ".htpasswd",
]);

const SECRET_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".ppk",
]);

const OS_JUNK_BASENAMES = new Set([
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
]);

const TEMP_EXTENSIONS = new Set([
  ".log",
  ".tmp",
  ".bak",
  ".orig",
  ".swp",
  ".swo",
]);

const PACKAGE_ARTIFACT_EXTENSIONS = new Set([
  ".vsix",
  ".nupkg",
  ".apk",
  ".ipa",
]);

const GENERATED_DIR_RULES = [
  { dir: "node_modules", severity: "high", category: "artifact", reason: "Installed dependencies folder" },
  { dir: ".venv", severity: "high", category: "artifact", reason: "Python virtual environment" },
  { dir: "venv", severity: "high", category: "artifact", reason: "Python virtual environment" },
  { dir: "__pycache__", severity: "medium", category: "artifact", reason: "Python bytecode cache" },
  { dir: ".next", severity: "high", category: "artifact", reason: "Next.js build output" },
  { dir: ".nuxt", severity: "high", category: "artifact", reason: "Nuxt build output" },
  { dir: ".turbo", severity: "medium", category: "artifact", reason: "Turborepo cache" },
  { dir: ".cache", severity: "medium", category: "artifact", reason: "Local build cache" },
  { dir: "dist", severity: "high", category: "artifact", reason: "Compiled build output" },
  { dir: "build", severity: "high", category: "artifact", reason: "Compiled build output" },
  { dir: "coverage", severity: "medium", category: "artifact", reason: "Test coverage report output" },
  { dir: "tmp", severity: "medium", category: "scratch", reason: "Temporary scratch folder" },
  { dir: "temp", severity: "medium", category: "scratch", reason: "Temporary scratch folder" },
  { dir: "scratch", severity: "medium", category: "scratch", reason: "Local scratch folder" },
];

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2 };

function getFileSizeSafe(cwd, relPath) {
  try {
    const full = path.join(cwd, relPath);
    const st = fs.statSync(full);
    return st.isFile() ? st.size : null;
  } catch (e) {
    return null;
  }
}

function fileContainsNpmAuthToken(cwd, relPath) {
  try {
    const full = path.join(cwd, relPath);
    const st = fs.statSync(full);
    if (!st.isFile() || st.size > 64 * 1024) return false;
    const text = fs.readFileSync(full, "utf8");
    return /_authToken\s*=|_auth\s*=|\/\/[^/\s]+\/:_auth/i.test(text);
  } catch (e) {
    return false;
  }
}

function findMatchingDirSegment(relPath, targetDirLower) {
  const parts = normalizeRelPath(relPath).split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i].toLowerCase() === targetDirLower) {
      return parts.slice(0, i + 1).join("/") + "/";
    }
  }
  return null;
}

function classifySingleFile(cwd, file, options = {}) {
  const relPath = normalizeRelPath(file.path || file.relPath || "");
  if (!relPath) return null;

  // Never warn when deleting a file (removing bad files is desirable)
  const status = String(file.status || "M").toUpperCase();
  if (status === "D") return null;

  const isNewOrUntracked = status === "U" || status === "A";
  const largeThresholdBytes =
    typeof options.largeFileThresholdBytes === "number"
      ? options.largeFileThresholdBytes
      : 2 * 1024 * 1024;

  const parts = relPath.split("/");
  const baseName = parts[parts.length - 1];
  const baseLower = baseName.toLowerCase();
  const extLower = path.extname(baseLower);
  const relLower = relPath.toLowerCase();

  // 1. CRITICAL: Private folders (.private/)
  const privateDir = findMatchingDirSegment(relPath, ".private");
  if (privateDir) {
    return {
      path: relPath,
      status,
      severity: "critical",
      category: "secret",
      badge: "Private",
      reason: "Private local folder should not be committed",
      suggestedRule: privateDir,
      isFolderRule: true,
    };
  }

  // 2. CRITICAL: Environment secret files (.env, .env.local, .env.production, etc.)
  if (
    (baseLower === ".env" || baseLower.startsWith(".env.")) &&
    !SAFE_ENV_TEMPLATES.has(baseLower)
  ) {
    return {
      path: relPath,
      status,
      severity: "critical",
      category: "secret",
      badge: "Secret",
      reason: "Environment file may contain API keys or credentials",
      suggestedRule: relPath,
      isFolderRule: false,
    };
  }

  // 3. CRITICAL: Private keys, certs, and credential JSON files
  if (
    SECRET_FILE_BASENAMES.has(baseLower) ||
    SECRET_EXTENSIONS.has(extLower) ||
    /^firebase-adminsdk.*\.json$/i.test(baseName) ||
    /service[-_]?account.*\.json$/i.test(baseName)
  ) {
    return {
      path: relPath,
      status,
      severity: "critical",
      category: "secret",
      badge: "Secret",
      reason: "Private key or credential file",
      suggestedRule: relPath,
      isFolderRule: false,
    };
  }

  // 4. CRITICAL: .npmrc containing live auth tokens
  if (baseLower === ".npmrc" && fileContainsNpmAuthToken(cwd, relPath)) {
    return {
      path: relPath,
      status,
      severity: "critical",
      category: "secret",
      badge: "Secret",
      reason: ".npmrc contains an authentication token",
      suggestedRule: relPath,
      isFolderRule: false,
    };
  }

  // 5. HIGH: Graphify transient caches / local visualizations / scratch states
  if (relLower.includes("graphify-out/")) {
    const graphifyCacheDir = findMatchingDirSegment(relPath, "cache");
    if (graphifyCacheDir && graphifyCacheDir.toLowerCase().includes("graphify-out/")) {
      return {
        path: relPath,
        status,
        severity: "high",
        category: "artifact",
        badge: "Cache",
        reason: "Graphify local cache folder",
        suggestedRule: graphifyCacheDir,
        isFolderRule: true,
      };
    }
    if (
      baseLower === "cost.json" ||
      baseLower === "graph.html" ||
      baseLower.startsWith(".graphify_") ||
      baseLower.endsWith(".sig")
    ) {
      return {
        path: relPath,
        status,
        severity: "medium",
        category: "artifact",
        badge: "Generated",
        reason: "Graphify local/transient generated file",
        suggestedRule: relPath,
        isFolderRule: false,
      };
    }
  }

  // 6. HIGH: Packaged binaries (.vsix, .nupkg, .apk, .ipa) on new/untracked files
  if (isNewOrUntracked && PACKAGE_ARTIFACT_EXTENSIONS.has(extLower)) {
    return {
      path: relPath,
      status,
      severity: "high",
      category: "artifact",
      badge: "Package",
      reason: `Compiled package artifact (${extLower})`,
      suggestedRule: `*${extLower}`,
      isFolderRule: false,
    };
  }

  // 7. HIGH / MEDIUM: Common generated, cache, and scratch directories (only for newly added / untracked files)
  if (isNewOrUntracked) {
    for (const rule of GENERATED_DIR_RULES) {
      const matchedDir = findMatchingDirSegment(relPath, rule.dir);
      if (matchedDir) {
        return {
          path: relPath,
          status,
          severity: rule.severity,
          category: rule.category,
          badge: rule.category === "scratch" ? "Temp" : "Build",
          reason: rule.reason,
          suggestedRule: matchedDir,
          isFolderRule: true,
        };
      }
    }
  }

  // 8. MEDIUM: OS junk files & temporary/log files
  if (OS_JUNK_BASENAMES.has(baseLower)) {
    return {
      path: relPath,
      status,
      severity: "medium",
      category: "junk",
      badge: "OS Junk",
      reason: "Operating system metadata file",
      suggestedRule: baseName,
      isFolderRule: false,
    };
  }

  if (
    isNewOrUntracked &&
    (TEMP_EXTENSIONS.has(extLower) ||
      baseLower.endsWith("~") ||
      baseLower.startsWith("npm-debug.log") ||
      baseLower.startsWith("yarn-error.log"))
  ) {
    return {
      path: relPath,
      status,
      severity: "medium",
      category: "junk",
      badge: extLower === ".log" ? "Log" : "Temp",
      reason: "Temporary or log file",
      suggestedRule: extLower ? `*${extLower}` : relPath,
      isFolderRule: false,
    };
  }

  // 9. HIGH: Oversized newly added / untracked files (e.g. 11.7 MB graph.json, dumps, archives, media)
  if (isNewOrUntracked && largeThresholdBytes > 0) {
    const size =
      typeof file.size === "number" ? file.size : getFileSizeSafe(cwd, relPath);
    if (size !== null && size >= largeThresholdBytes) {
      return {
        path: relPath,
        status,
        severity: size >= 10 * 1024 * 1024 ? "high" : "medium",
        category: "large",
        badge: formatBytes(size),
        size,
        reason: `Large newly added file (${formatBytes(size)}) may bloat Git history`,
        suggestedRule: relPath,
        isFolderRule: false,
      };
    }
  }

  // 10. MEDIUM: Local SQLite database files when newly added/untracked
  if (
    isNewOrUntracked &&
    (extLower === ".sqlite" ||
      extLower === ".sqlite3" ||
      baseLower.endsWith(".db-wal") ||
      baseLower.endsWith(".db-shm"))
  ) {
    return {
      path: relPath,
      status,
      severity: "medium",
      category: "artifact",
      badge: "Local DB",
      reason: "Local SQLite database or WAL file",
      suggestedRule: relPath,
      isFolderRule: false,
    };
  }

  return null;
}

function analyzeFilesForGitHygiene(cwd, files, options = {}) {
  const allowedSet = new Set(
    Array.isArray(options.allowedPaths)
      ? options.allowedPaths.map((p) => normalizeRelPath(p).toLowerCase())
      : [],
  );

  const findings = [];
  for (const file of files || []) {
    const relPath = normalizeRelPath(file.path || file.relPath || "");
    if (!relPath) continue;
    if (allowedSet.has(relPath.toLowerCase())) continue;

    const finding = classifySingleFile(cwd, file, options);
    if (finding) {
      findings.push(finding);
    }
  }

  findings.sort((a, b) => {
    const rankDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (rankDiff !== 0) return rankDiff;
    return a.path.localeCompare(b.path);
  });

  return findings;
}

function normalizeGitignorePattern(rawPattern) {
  let p = String(rawPattern || "").trim().replace(/\\/g, "/");
  p = p.replace(/^\.\//, "");
  return p;
}

function buildIgnoreOptionsForPath(relPath, isDirectory = false) {
  const norm = normalizeRelPath(relPath).replace(/\/+$/, "");
  if (!norm) return [];

  const options = [];
  const seen = new Set();
  const addOpt = (pattern, label, description, kind) => {
    const clean = normalizeGitignorePattern(pattern);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    options.push({ pattern: clean, label, description, kind });
  };

  if (isDirectory) {
    addOpt(
      `${norm}/`,
      `Ignore folder: ${norm}/`,
      "Ignore this directory and everything inside it",
      "folder",
    );
    const parts = norm.split("/");
    if (parts.length > 1) {
      const topDir = `${parts[0]}/`;
      addOpt(
        topDir,
        `Ignore top folder: ${topDir}`,
        "Ignore the entire parent directory",
        "folder",
      );
    }
    return options;
  }

  const parts = norm.split("/");
  const baseName = parts[parts.length - 1];
  const ext = path.extname(baseName);

  // 1. Exact file path
  addOpt(
    norm,
    `Ignore exact file: ${norm}`,
    "Ignore only this specific file",
    "file",
  );

  // 2. Immediate parent folder (if file is in a subdirectory)
  if (parts.length > 1) {
    const parentDir = `${parts.slice(0, -1).join("/")}/`;
    addOpt(
      parentDir,
      `Ignore folder: ${parentDir}`,
      `Ignore all files inside ${parentDir}`,
      "folder",
    );

    if (parts.length > 2) {
      const topDir = `${parts[0]}/`;
      addOpt(
        topDir,
        `Ignore top folder: ${topDir}`,
        `Ignore everything under ${topDir}`,
        "folder",
      );
    }

    // 3. Same filename anywhere in the repository
    addOpt(
      baseName,
      `Ignore filename anywhere: ${baseName}`,
      `Ignore any file named "${baseName}" in any folder`,
      "basename",
    );
  }

  // 4. All files with the same extension (with caution note for common source extensions)
  if (ext && ext !== baseName) {
    const commonCodeExts = new Set([
      ".js",
      ".jsx",
      ".ts",
      ".tsx",
      ".py",
      ".cs",
      ".go",
      ".rs",
      ".java",
      ".json",
      ".md",
      ".css",
      ".html",
    ]);
    const caution = commonCodeExts.has(ext.toLowerCase())
      ? `Caution: ignores ALL *${ext} files across the entire repo`
      : `Ignore all *${ext} files across the repository`;
    addOpt(`*${ext}`, `Ignore file type: *${ext}`, caution, "extension");
  }

  return options;
}

function addEntriesToGitignore(cwd, rawPatterns) {
  const gitignorePath = path.join(cwd, ".gitignore");
  const patterns = (Array.isArray(rawPatterns) ? rawPatterns : [rawPatterns])
    .map(normalizeGitignorePattern)
    .filter(Boolean);

  if (patterns.length === 0) {
    return { added: [], alreadyPresent: [], gitignorePath };
  }

  let existingContent = "";
  let fileExists = false;
  if (fs.existsSync(gitignorePath)) {
    existingContent = fs.readFileSync(gitignorePath, "utf8");
    fileExists = true;
  }

  const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
  const existingLines = new Set();
  for (const line of existingContent.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    existingLines.add(trimmed);
    // Also register normalized variant without leading slash so /Test/ matches Test/
    if (trimmed.startsWith("/")) {
      existingLines.add(trimmed.slice(1));
    }
  }

  const added = [];
  const alreadyPresent = [];
  const toAppend = [];

  for (const p of patterns) {
    const stripped = p.startsWith("/") ? p.slice(1) : p;
    if (existingLines.has(p) || existingLines.has(stripped)) {
      alreadyPresent.push(p);
    } else {
      existingLines.add(p);
      existingLines.add(stripped);
      added.push(p);
      toAppend.push(p);
    }
  }

  if (toAppend.length === 0) {
    return { added, alreadyPresent, gitignorePath };
  }

  const headerComment = "# Added by Smart Commit Generator AI";
  const hasHeaderAlready = existingContent.includes(headerComment);

  let nextContent = existingContent;
  if (fileExists && nextContent.length > 0 && !nextContent.endsWith("\n")) {
    nextContent += eol;
  }
  if (fileExists && nextContent.length > 0 && !hasHeaderAlready) {
    nextContent += eol;
  }
  if (!hasHeaderAlready) {
    nextContent += headerComment + eol;
  }
  nextContent += toAppend.join(eol) + eol;

  fs.writeFileSync(gitignorePath, nextContent, "utf8");
  return { added, alreadyPresent, gitignorePath };
}

async function untrackIgnoredPaths(cwd, patterns, runGit) {
  const uniqueTargets = new Set();
  for (const raw of Array.isArray(patterns) ? patterns : [patterns]) {
    const clean = normalizeGitignorePattern(raw).replace(/^\/+/, "").replace(/\/+$/, "");
    // Skip wildcard-only patterns like *.log for `git rm --cached` unless matched explicitly
    if (!clean || clean.includes("*") || clean.includes("?")) continue;
    uniqueTargets.add(clean);
  }

  const untracked = [];
  for (const target of uniqueTargets) {
    try {
      await runGit(["rm", "--cached", "-r", "--ignore-unmatch", "--", target], cwd);
      untracked.push(target);
    } catch (e) {
      // Ignore failures when path is not in index
    }
  }
  return untracked;
}

module.exports = {
  analyzeFilesForGitHygiene,
  buildIgnoreOptionsForPath,
  addEntriesToGitignore,
  untrackIgnoredPaths,
  normalizeGitignorePattern,
};
