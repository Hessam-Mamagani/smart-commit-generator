const fs = require("fs");
const path = require("path");

const LARGE_JSON_BYTES = 128 * 1024;
const LARGE_NON_JSON_BYTES = 512 * 1024;
const MAX_JSON_PARSE_BYTES = 35 * 1024 * 1024;
const MINIFIED_LINE_THRESHOLD = 1000;
const MAX_STRUCTURAL_JSON_CHARS = 6500;
const MAX_SINGLE_FILE_RAW_BYTES = 2 * 1024 * 1024;
const GIT_BLOB_MAX_BUFFER = 40 * 1024 * 1024;

const SOURCE_CODE_EXTENSIONS = new Set([
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".mjs",
  ".cjs",
  ".py",
  ".cs",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".swift",
  ".rb",
  ".php",
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hpp",
  ".vue",
  ".svelte",
  ".astro",
  ".dart",
  ".scala",
  ".ex",
  ".exs",
  ".erl",
  ".hs",
  ".lua",
  ".r",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".sql",
  ".graphql",
  ".gql",
  ".proto",
]);

function normalizeRelPath(p) {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function globToRegExp(pattern) {
  let p = normalizeRelPath(pattern).trim();
  if (!p) return null;
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === "*") {
      if (p[i + 1] === "*") {
        if (p[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += "\\" + ch;
    } else {
      re += ch;
    }
  }
  return new RegExp(`^${re}$`, "i");
}

function compileExcludeMatchers(patterns) {
  const matchers = [];
  if (!Array.isArray(patterns)) return matchers;
  for (const raw of patterns) {
    if (typeof raw !== "string") continue;
    const p = normalizeRelPath(raw).trim();
    if (!p) continue;
    const direct = globToRegExp(p);
    if (direct) matchers.push(direct);
    if (!p.startsWith("**/")) {
      const nested = globToRegExp(`**/${p}`);
      if (nested) matchers.push(nested);
    }
  }
  return matchers;
}

function matchesDiffExclude(relPath, compiledMatchers) {
  if (!compiledMatchers || compiledMatchers.length === 0) return false;
  const normalized = normalizeRelPath(relPath);
  for (const re of compiledMatchers) {
    if (re.test(normalized)) return true;
  }
  return false;
}

function parseNumstatZ(output) {
  const map = new Map();
  if (!output) return map;
  const tokens = output.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i++];
    if (!tok) continue;
    const tab1 = tok.indexOf("\t");
    if (tab1 === -1) continue;
    const tab2 = tok.indexOf("\t", tab1 + 1);
    if (tab2 === -1) continue;

    const addedRaw = tok.slice(0, tab1);
    const deletedRaw = tok.slice(tab1 + 1, tab2);
    const rest = tok.slice(tab2 + 1);

    let filePath = rest;
    let oldPath = null;
    if (rest === "") {
      oldPath = tokens[i++] || "";
      filePath = tokens[i++] || oldPath;
    }
    const normPath = normalizeRelPath(filePath);
    if (!normPath) continue;
    const isBinary = addedRaw === "-" || deletedRaw === "-";
    map.set(normPath, {
      path: normPath,
      oldPath: oldPath ? normalizeRelPath(oldPath) : null,
      added: isBinary ? 0 : parseInt(addedRaw, 10) || 0,
      deleted: isBinary ? 0 : parseInt(deletedRaw, 10) || 0,
      isBinary,
    });
  }
  return map;
}

function parseNameStatusZ(output) {
  const entries = [];
  if (!output) return entries;
  const tokens = output.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const statusRaw = tokens[i++];
    if (!statusRaw) continue;
    const code = statusRaw[0];
    if (code === "R" || code === "C") {
      const oldPath = normalizeRelPath(tokens[i++] || "");
      const newPath = normalizeRelPath(tokens[i++] || "");
      if (newPath) {
        entries.push({ status: code, oldPath, path: newPath });
      }
    } else {
      const filePath = normalizeRelPath(tokens[i++] || "");
      if (filePath) {
        entries.push({ status: code, oldPath: null, path: filePath });
      }
    }
  }
  return entries;
}

function splitDiffByFile(rawDiff) {
  const result = new Map();
  if (!rawDiff) return result;
  const parts = rawDiff.split(/^diff --git /m);
  for (const part of parts) {
    if (!part.trim()) continue;
    const fullChunk = "diff --git " + part;
    const firstNewline = fullChunk.indexOf("\n");
    const headerLine =
      firstNewline === -1 ? fullChunk : fullChunk.slice(0, firstNewline);

    let filePath = "";
    const plusMatch = fullChunk.match(/^\+\+\+ b\/(.+)$/m);
    const minusMatch = fullChunk.match(/^--- a\/(.+)$/m);
    if (plusMatch && plusMatch[1]) {
      filePath = plusMatch[1].trim();
    } else if (minusMatch && minusMatch[1]) {
      filePath = minusMatch[1].trim();
    } else {
      const headerMatch = headerLine.match(/^diff --git a\/.+ b\/(.+)$/);
      if (headerMatch) filePath = headerMatch[1].trim();
    }

    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    const norm = normalizeRelPath(filePath);
    if (norm) {
      result.set(norm, fullChunk.trimEnd());
    }
  }
  return result;
}

function hasUltraLongDiffLine(diffText, threshold = MINIFIED_LINE_THRESHOLD) {
  if (!diffText) return false;
  let lineStart = 0;
  for (let i = 0; i <= diffText.length; i++) {
    if (i === diffText.length || diffText.charCodeAt(i) === 10) {
      const len = i - lineStart;
      if (len > threshold) {
        const ch = diffText[lineStart];
        if (ch === "+" || ch === "-" || ch === " ") {
          return true;
        }
      }
      lineStart = i + 1;
    }
  }
  return false;
}

function hasUltraLongLine(text, threshold = MINIFIED_LINE_THRESHOLD) {
  if (!text) return false;
  let lineStart = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text.charCodeAt(i) === 10) {
      if (i - lineStart > threshold) {
        return true;
      }
      lineStart = i + 1;
    }
  }
  return false;
}

function extractInlineChangeExcerpt(oldLine, newLine, maxExcerpt = 450) {
  let prefix = 0;
  const minLen = Math.min(oldLine.length, newLine.length);
  while (prefix < minLen && oldLine.charCodeAt(prefix) === newLine.charCodeAt(prefix)) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLine.charCodeAt(oldLine.length - 1 - suffix) ===
      newLine.charCodeAt(newLine.length - 1 - suffix)
  ) {
    suffix++;
  }

  const ctx = 80;
  const oldStart = Math.max(0, prefix - ctx);
  const oldEnd = Math.min(oldLine.length, oldLine.length - suffix + ctx);
  const newStart = Math.max(0, prefix - ctx);
  const newEnd = Math.min(newLine.length, newLine.length - suffix + ctx);

  let oldSlice = oldLine.slice(oldStart, oldEnd);
  let newSlice = newLine.slice(newStart, newEnd);

  if (oldSlice.length > maxExcerpt) {
    oldSlice =
      oldSlice.slice(0, Math.floor(maxExcerpt * 0.65)) +
      ` ...[${oldSlice.length - maxExcerpt} chars]... ` +
      oldSlice.slice(-Math.floor(maxExcerpt * 0.35));
  }
  if (newSlice.length > maxExcerpt) {
    newSlice =
      newSlice.slice(0, Math.floor(maxExcerpt * 0.65)) +
      ` ...[${newSlice.length - maxExcerpt} chars]... ` +
      newSlice.slice(-Math.floor(maxExcerpt * 0.35));
  }

  const oldPrefixTag = oldStart > 0 ? `...[+${oldStart} chars]...` : "";
  const oldSuffixTag =
    oldEnd < oldLine.length ? `...[+${oldLine.length - oldEnd} chars]...` : "";
  const newPrefixTag = newStart > 0 ? `...[+${newStart} chars]...` : "";
  const newSuffixTag =
    newEnd < newLine.length ? `...[+${newLine.length - newEnd} chars]...` : "";

  return {
    oldSummary: `-${oldPrefixTag}${oldSlice}${oldSuffixTag}`,
    newSummary: `+${newPrefixTag}${newSlice}${newSuffixTag}`,
  };
}

function compactMinifiedDiff(rawDiff) {
  if (!rawDiff) return "";
  const lines = rawDiff.split("\n");
  const out = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length <= MINIFIED_LINE_THRESHOLD) {
      out.push(line);
      continue;
    }

    if (
      line.startsWith("-") &&
      !line.startsWith("---") &&
      i + 1 < lines.length &&
      lines[i + 1].startsWith("+") &&
      !lines[i + 1].startsWith("+++") &&
      lines[i + 1].length > MINIFIED_LINE_THRESHOLD
    ) {
      const oldBody = line.slice(1);
      const newBody = lines[i + 1].slice(1);
      const excerpt = extractInlineChangeExcerpt(oldBody, newBody);
      out.push(
        `[Minified line change compacted: old ${formatBytes(oldBody.length)} -> new ${formatBytes(newBody.length)}]`,
      );
      out.push(excerpt.oldSummary);
      out.push(excerpt.newSummary);
      i++;
      continue;
    }

    const prefix = line[0] || "";
    const body = line.slice(1);
    const omitted = Math.max(0, body.length - 500);
    out.push(
      `${prefix}${body.slice(0, 320)} ...[${omitted} chars omitted from minified line]... ${body.slice(-180)}`,
    );
  }

  return out.join("\n");
}

// ============================================================
// Smart Structural JSON Diff Engine (zero external deps)
// ============================================================

function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function fastDeepEqual(a, b, depth = 0) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (typeof a !== "object") return false;
  if (depth > 20) return false;

  const aIsArr = Array.isArray(a);
  if (aIsArr !== Array.isArray(b)) return false;

  if (aIsArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!fastDeepEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }

  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!fastDeepEqual(a[k], b[k], depth + 1)) return false;
  }
  return true;
}

function formatScalarPreview(val, maxLen = 100) {
  if (val === null) return "null";
  if (val === undefined) return "undefined";
  if (typeof val === "string") {
    const clean = val.replace(/\s+/g, " ");
    return clean.length > maxLen
      ? `"${clean.slice(0, maxLen)}..."`
      : `"${clean}"`;
  }
  if (typeof val === "number" || typeof val === "boolean") {
    return String(val);
  }
  if (Array.isArray(val)) {
    return `[Array(${val.length})]`;
  }
  if (isPlainObject(val)) {
    const keys = Object.keys(val);
    const preview = keys.slice(0, 5).join(", ");
    return `{${preview}${keys.length > 5 ? `, +${keys.length - 5} more` : ""}}`;
  }
  return String(val);
}

function detectArrayStrategy(arrA, arrB) {
  const sample = [];
  const takeFrom = (arr, limit) => {
    if (!Array.isArray(arr) || arr.length === 0) return;
    const step = Math.max(1, Math.floor(arr.length / limit));
    for (let i = 0; i < arr.length && sample.length < limit * 2; i += step) {
      sample.push(arr[i]);
    }
  };
  takeFrom(arrA, 30);
  takeFrom(arrB, 30);

  if (sample.length === 0) return { mode: "primitive" };

  let objCount = 0;
  let primCount = 0;
  for (const item of sample) {
    if (isPlainObject(item)) objCount++;
    else if (item === null || typeof item !== "object") primCount++;
  }

  if (primCount / sample.length >= 0.85) {
    return { mode: "primitive" };
  }
  if (objCount / sample.length < 0.8) {
    return { mode: "hash" };
  }

  const keyCandidates = [
    "id",
    "key",
    "uuid",
    "uid",
    "$id",
    "name",
    "slug",
    "code",
    "path",
    "url",
  ];
  for (const candidate of keyCandidates) {
    let present = 0;
    const seen = new Set();
    for (const item of sample) {
      if (isPlainObject(item)) {
        const v = item[candidate];
        if (typeof v === "string" || typeof v === "number") {
          present++;
          seen.add(String(v));
        }
      }
    }
    if (present / objCount >= 0.85 && seen.size / present >= 0.75) {
      return { mode: "key", keyName: candidate };
    }
  }

  let edgeCount = 0;
  for (const item of sample) {
    if (
      isPlainObject(item) &&
      (typeof item.source === "string" || typeof item.source === "number") &&
      (typeof item.target === "string" || typeof item.target === "number")
    ) {
      edgeCount++;
    }
  }
  if (edgeCount / objCount >= 0.85) {
    return { mode: "edge" };
  }

  return { mode: "hash" };
}

function getArrayItemKey(item, strategy) {
  if (strategy.mode === "key" && isPlainObject(item)) {
    const v = item[strategy.keyName];
    if (typeof v === "string" || typeof v === "number") {
      return String(v);
    }
  }
  if (strategy.mode === "edge" && isPlainObject(item)) {
    if (item.source !== undefined && item.target !== undefined) {
      const rel = item.relation || item.type || "";
      return rel ? `${item.source} -> ${item.target} [${rel}]` : `${item.source} -> ${item.target}`;
    }
  }
  try {
    return JSON.stringify(item);
  } catch (e) {
    return String(item);
  }
}

function formatArrayItemLabel(item, fallbackKey, strategy) {
  if (!isPlainObject(item)) {
    return formatScalarPreview(item, 110);
  }

  if (strategy.mode === "edge" && item.source !== undefined && item.target !== undefined) {
    const rel = item.relation || item.type || "";
    const srcFile = item.source_file ? ` [${item.source_file}]` : "";
    return `${item.source} -> ${item.target}${rel ? ` (${rel})` : ""}${srcFile}`.slice(0, 140);
  }

  const primary = item.label || item.name || item.title || item.id || item.key || fallbackKey;
  const loc = item.source_file
    ? `${item.source_file}${item.source_location ? `:${item.source_location}` : ""}`
    : item.path || "";

  if (primary && loc && String(primary) !== String(loc)) {
    return `${primary} (${loc})`.slice(0, 140);
  }
  if (primary) {
    return String(primary).slice(0, 130);
  }
  try {
    return JSON.stringify(item).slice(0, 130);
  } catch (e) {
    return String(fallbackKey).slice(0, 130);
  }
}

function indexArrayToMap(arr, strategy) {
  const map = new Map();
  const dupCounts = new Map();
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    const baseKey = getArrayItemKey(item, strategy);
    let finalKey = baseKey;
    if (map.has(finalKey)) {
      const nextCount = (dupCounts.get(baseKey) || 1) + 1;
      dupCounts.set(baseKey, nextCount);
      finalKey = `${baseKey}#${nextCount}`;
    }
    map.set(finalKey, item);
  }
  return map;
}

function getChangedObjectFields(oldObj, newObj) {
  const changed = [];
  if (!isPlainObject(oldObj) || !isPlainObject(newObj)) return changed;
  const keys = new Set([...Object.keys(oldObj), ...Object.keys(newObj)]);
  for (const k of keys) {
    if (!fastDeepEqual(oldObj[k], newObj[k], 0)) {
      changed.push(k);
    }
  }
  return changed;
}

function diffJsonArrays(pathPrefix, oldArr, newArr, lines) {
  const strategy = detectArrayStrategy(oldArr, newArr);

  if (strategy.mode === "primitive") {
    const oldCounts = new Map();
    const newCounts = new Map();
    for (const v of oldArr) {
      const k = JSON.stringify(v);
      oldCounts.set(k, (oldCounts.get(k) || 0) + 1);
    }
    for (const v of newArr) {
      const k = JSON.stringify(v);
      newCounts.set(k, (newCounts.get(k) || 0) + 1);
    }
    const added = [];
    const removed = [];
    for (const [k, count] of newCounts.entries()) {
      const diff = count - (oldCounts.get(k) || 0);
      if (diff > 0) added.push(k);
    }
    for (const [k, count] of oldCounts.entries()) {
      const diff = count - (newCounts.get(k) || 0);
      if (diff > 0) removed.push(k);
    }
    if (added.length === 0 && removed.length === 0) return;
    lines.push(
      `~ ${pathPrefix} (${oldArr.length} -> ${newArr.length}): +${added.length} added, -${removed.length} removed`,
    );
    if (added.length > 0) {
      lines.push(
        `  + added: ${added.slice(0, 10).join(", ")}${added.length > 10 ? ` (+${added.length - 10} more)` : ""}`,
      );
    }
    if (removed.length > 0) {
      lines.push(
        `  - removed: ${removed.slice(0, 10).join(", ")}${removed.length > 10 ? ` (-${removed.length - 10} more)` : ""}`,
      );
    }
    return;
  }

  const oldMap = indexArrayToMap(oldArr, strategy);
  const newMap = indexArrayToMap(newArr, strategy);

  const added = [];
  const removed = [];
  const modified = [];
  const fieldChangeFreq = new Map();
  const addedSourceFiles = new Set();
  const removedSourceFiles = new Set();

  for (const [key, newItem] of newMap.entries()) {
    if (!oldMap.has(key)) {
      added.push({ key, item: newItem });
      if (isPlainObject(newItem) && typeof newItem.source_file === "string") {
        addedSourceFiles.add(newItem.source_file);
      }
    } else {
      const oldItem = oldMap.get(key);
      if (!fastDeepEqual(oldItem, newItem, 0)) {
        const changedFields = getChangedObjectFields(oldItem, newItem);
        for (const f of changedFields) {
          fieldChangeFreq.set(f, (fieldChangeFreq.get(f) || 0) + 1);
        }
        modified.push({ key, oldItem, newItem, changedFields });
      }
    }
  }

  for (const [key, oldItem] of oldMap.entries()) {
    if (!newMap.has(key)) {
      removed.push({ key, item: oldItem });
      if (isPlainObject(oldItem) && typeof oldItem.source_file === "string") {
        removedSourceFiles.add(oldItem.source_file);
      }
    }
  }

  if (added.length === 0 && removed.length === 0 && modified.length === 0) {
    return;
  }

  lines.push(
    `~ ${pathPrefix} (${oldArr.length} -> ${newArr.length} items): +${added.length} added, -${removed.length} removed, ~${modified.length} modified`,
  );

  if (added.length > 0) {
    const sampleAdded = added
      .slice(0, 12)
      .map((e) => formatArrayItemLabel(e.item, e.key, strategy));
    lines.push(
      `  + added (${added.length}): ${sampleAdded.join("; ")}${added.length > 12 ? ` (+${added.length - 12} more)` : ""}`,
    );
    if (addedSourceFiles.size > 0 && added.length > 12) {
      const filesArr = Array.from(addedSourceFiles);
      lines.push(
        `    affected source files (${filesArr.length}): ${filesArr.slice(0, 12).join(", ")}${filesArr.length > 12 ? `, +${filesArr.length - 12} more` : ""}`,
      );
    }
  }

  if (removed.length > 0) {
    const sampleRemoved = removed
      .slice(0, 10)
      .map((e) => formatArrayItemLabel(e.item, e.key, strategy));
    lines.push(
      `  - removed (${removed.length}): ${sampleRemoved.join("; ")}${removed.length > 10 ? ` (-${removed.length - 10} more)` : ""}`,
    );
    if (removedSourceFiles.size > 0 && removed.length > 10) {
      const filesArr = Array.from(removedSourceFiles);
      lines.push(
        `    removed from files (${filesArr.length}): ${filesArr.slice(0, 10).join(", ")}${filesArr.length > 10 ? `, +${filesArr.length - 10} more` : ""}`,
      );
    }
  }

  if (modified.length > 0) {
    const sortedFields = Array.from(fieldChangeFreq.entries()).sort(
      (a, b) => b[1] - a[1],
    );
    if (sortedFields.length > 0) {
      const fieldSummary = sortedFields
        .slice(0, 8)
        .map(([f, count]) => `${f} (${count})`)
        .join(", ");
      lines.push(`  ~ modified fields breakdown: ${fieldSummary}`);
    }

    // Separate noisy bulk-shifted fields (e.g., community re-clustering across hundreds of nodes)
    // from substantive per-item modifications so real edits always surface first.
    const bulkFields = new Set();
    if (modified.length >= 20) {
      for (const [f, count] of sortedFields) {
        if (count / modified.length >= 0.5) {
          bulkFields.add(f);
        }
      }
    }

    const substantive =
      bulkFields.size > 0
        ? modified.filter((m) => m.changedFields.some((f) => !bulkFields.has(f)))
        : modified;

    const toShow = substantive.length > 0 ? substantive : modified;
    const maxSamples = substantive.length > 0 ? 10 : 5;
    for (const m of toShow.slice(0, maxSamples)) {
      const label = formatArrayItemLabel(m.newItem, m.key, strategy);
      const interestingFields =
        bulkFields.size > 0 && substantive.length > 0
          ? m.changedFields.filter((f) => !bulkFields.has(f))
          : m.changedFields;
      const fieldDeltas = interestingFields
        .slice(0, 3)
        .map(
          (f) =>
            `${f}: ${formatScalarPreview(m.oldItem[f], 40)} -> ${formatScalarPreview(m.newItem[f], 40)}`,
        )
        .join(", ");
      lines.push(`  ~ ${label} [${fieldDeltas}]`);
    }
    if (toShow.length > maxSamples) {
      lines.push(`  ~ (+${toShow.length - maxSamples} more modified items)`);
    }
  }
}

function diffJsonValues(pathPrefix, oldVal, newVal, lines, depth = 0) {
  if (lines.length > 140) return;
  if (oldVal === newVal) return;

  if (Array.isArray(oldVal) && Array.isArray(newVal)) {
    diffJsonArrays(pathPrefix || "(root array)", oldVal, newVal, lines);
    return;
  }

  if (isPlainObject(oldVal) && isPlainObject(newVal)) {
    const oldKeys = Object.keys(oldVal);
    const newKeys = Object.keys(newVal);
    const oldSet = new Set(oldKeys);
    const newSet = new Set(newKeys);

    const addedKeys = newKeys.filter((k) => !oldSet.has(k));
    const removedKeys = oldKeys.filter((k) => !newSet.has(k));
    const commonKeys = newKeys.filter((k) => oldSet.has(k));

    if (addedKeys.length > 0) {
      if (addedKeys.length <= 15) {
        for (const k of addedKeys) {
          const fullKey = pathPrefix ? `${pathPrefix}.${k}` : k;
          lines.push(`+ ${fullKey}: ${formatScalarPreview(newVal[k], 90)}`);
        }
      } else {
        const preview = addedKeys
          .slice(0, 12)
          .map((k) => `${k}=${formatScalarPreview(newVal[k], 35)}`)
          .join(", ");
        lines.push(
          `+ ${pathPrefix || "(root)"} added ${addedKeys.length} keys: ${preview} (+${addedKeys.length - 12} more)`,
        );
      }
    }

    if (removedKeys.length > 0) {
      if (removedKeys.length <= 15) {
        for (const k of removedKeys) {
          const fullKey = pathPrefix ? `${pathPrefix}.${k}` : k;
          lines.push(`- ${fullKey}: ${formatScalarPreview(oldVal[k], 90)}`);
        }
      } else {
        lines.push(
          `- ${pathPrefix || "(root)"} removed ${removedKeys.length} keys: ${removedKeys.slice(0, 12).join(", ")} (+${removedKeys.length - 12} more)`,
        );
      }
    }

    const modifiedScalarKeys = [];
    for (const k of commonKeys) {
      if (lines.length > 140) break;
      const a = oldVal[k];
      const b = newVal[k];
      if (a === b) continue;
      const fullKey = pathPrefix ? `${pathPrefix}.${k}` : k;

      if (depth < 5 && ((isPlainObject(a) && isPlainObject(b)) || (Array.isArray(a) && Array.isArray(b)))) {
        diffJsonValues(fullKey, a, b, lines, depth + 1);
      } else if (!fastDeepEqual(a, b, 0)) {
        modifiedScalarKeys.push({
          fullKey,
          oldPreview: formatScalarPreview(a, 65),
          newPreview: formatScalarPreview(b, 65),
        });
      }
    }

    if (modifiedScalarKeys.length > 0) {
      for (const m of modifiedScalarKeys.slice(0, 20)) {
        lines.push(`~ ${m.fullKey}: ${m.oldPreview} -> ${m.newPreview}`);
      }
      if (modifiedScalarKeys.length > 20) {
        lines.push(
          `~ (+${modifiedScalarKeys.length - 20} more modified keys under ${pathPrefix || "(root)"})`,
        );
      }
    }
    return;
  }

  lines.push(
    `~ ${pathPrefix || "(root)"}: ${formatScalarPreview(oldVal, 80)} -> ${formatScalarPreview(newVal, 80)}`,
  );
}

function summarizeSingleJson(relPath, parsed, actionLabel, sizeBytes) {
  const lines = [
    `=== JSON STRUCTURAL SUMMARY (${actionLabel}): ${relPath} (${formatBytes(sizeBytes)}) ===`,
  ];

  if (Array.isArray(parsed)) {
    lines.push(`Root type: Array (${parsed.length} items)`);
    if (parsed.length > 0) {
      const strategy = detectArrayStrategy(parsed, []);
      const samples = parsed
        .slice(0, 10)
        .map((it) => formatArrayItemLabel(it, getArrayItemKey(it, strategy), strategy));
      lines.push(`Sample items: ${samples.join("; ")}`);
    }
    return lines.join("\n").slice(0, MAX_STRUCTURAL_JSON_CHARS);
  }

  if (isPlainObject(parsed)) {
    const keys = Object.keys(parsed);
    lines.push(
      `Top-level keys (${keys.length}): ${keys.slice(0, 20).join(", ")}${keys.length > 20 ? `, +${keys.length - 20} more` : ""}`,
    );

    for (const k of keys.slice(0, 25)) {
      const v = parsed[k];
      if (v === null || typeof v !== "object") {
        lines.push(`  ${k}: ${formatScalarPreview(v, 100)}`);
      } else if (Array.isArray(v)) {
        const strategy = detectArrayStrategy(v, []);
        const samples = v
          .slice(0, 6)
          .map((it) => formatArrayItemLabel(it, getArrayItemKey(it, strategy), strategy));
        const sourceFiles = new Set();
        for (let i = 0; i < Math.min(v.length, 5000); i++) {
          if (isPlainObject(v[i]) && typeof v[i].source_file === "string") {
            sourceFiles.add(v[i].source_file);
          }
        }
        lines.push(
          `  ${k}: Array(${v.length} items)${sourceFiles.size > 0 ? ` across ${sourceFiles.size}+ source files` : ""}`,
        );
        if (samples.length > 0) {
          lines.push(`    samples: ${samples.join("; ")}`);
        }
      } else if (isPlainObject(v)) {
        const subKeys = Object.keys(v);
        if (subKeys.length <= 8) {
          const kv = subKeys
            .map((sk) => `${sk}=${formatScalarPreview(v[sk], 50)}`)
            .join(", ");
          lines.push(`  ${k}: { ${kv} }`);
        } else {
          lines.push(
            `  ${k}: Object(${subKeys.length} keys: ${subKeys.slice(0, 8).join(", ")}, ...)`,
          );
        }
      }
    }
    return lines.join("\n").slice(0, MAX_STRUCTURAL_JSON_CHARS);
  }

  lines.push(`Value: ${formatScalarPreview(parsed, 120)}`);
  return lines.join("\n");
}

function buildHeadTailFallback(relPath, oldText, newText, status, oldSize, newSize) {
  const lines = [
    `=== LARGE / STRUCTURED FILE SUMMARY (${status}): ${relPath} ===`,
    `Size: ${oldSize !== null ? formatBytes(oldSize) : "N/A"} -> ${newSize !== null ? formatBytes(newSize) : "N/A"}`,
  ];

  const sampleText = newText || oldText || "";
  if (sampleText) {
    const head = sampleText.slice(0, 350).replace(/\s+/g, " ");
    const tail =
      sampleText.length > 700
        ? sampleText.slice(-350).replace(/\s+/g, " ")
        : "";
    lines.push(`Head preview: ${head}`);
    if (tail) lines.push(`Tail preview: ${tail}`);
  }
  return lines.join("\n");
}

function buildStructuralJsonDiff(relPath, oldText, newText, status) {
  const oldSize = typeof oldText === "string" ? Buffer.byteLength(oldText, "utf8") : null;
  const newSize = typeof newText === "string" ? Buffer.byteLength(newText, "utf8") : null;

  try {
    if ((status === "A" || status === "U" || oldText === null) && typeof newText === "string") {
      if (newSize > MAX_JSON_PARSE_BYTES) {
        return buildHeadTailFallback(relPath, null, newText, "ADDED", null, newSize);
      }
      const parsedNew = JSON.parse(newText);
      return summarizeSingleJson(relPath, parsedNew, "ADDED", newSize);
    }

    if ((status === "D" || newText === null) && typeof oldText === "string") {
      if (oldSize > MAX_JSON_PARSE_BYTES) {
        return buildHeadTailFallback(relPath, oldText, null, "DELETED", oldSize, null);
      }
      const parsedOld = JSON.parse(oldText);
      return summarizeSingleJson(relPath, parsedOld, "DELETED", oldSize);
    }

    if (
      typeof oldText !== "string" ||
      typeof newText !== "string" ||
      oldSize > MAX_JSON_PARSE_BYTES ||
      newSize > MAX_JSON_PARSE_BYTES
    ) {
      return buildHeadTailFallback(relPath, oldText, newText, "MODIFIED", oldSize, newSize);
    }

    const parsedOld = JSON.parse(oldText);
    const parsedNew = JSON.parse(newText);

    const diffLines = [];
    diffJsonValues("", parsedOld, parsedNew, diffLines, 0);

    const header = [
      `=== JSON STRUCTURAL DIFF: ${relPath} (${formatBytes(oldSize)} -> ${formatBytes(newSize)}) ===`,
    ];

    // Include concise identity metadata if present (e.g., graphify_version, name, version)
    if (isPlainObject(parsedNew)) {
      const metaHints = [];
      if (isPlainObject(parsedNew.graph) && parsedNew.graph.graphify_version) {
        metaHints.push(`graphify_version=${parsedNew.graph.graphify_version}`);
      }
      if (typeof parsedNew.name === "string" && parsedNew.name.length < 60) {
        metaHints.push(`name="${parsedNew.name}"`);
      }
      if (typeof parsedNew.version === "string" && parsedNew.version.length < 30) {
        metaHints.push(`version="${parsedNew.version}"`);
      }
      if (metaHints.length > 0) {
        header.push(`Metadata: ${metaHints.join(", ")}`);
      }
    }

    if (diffLines.length === 0) {
      header.push(
        "No semantic JSON differences detected (only formatting, key ordering, or whitespace changed).",
      );
      return header.join("\n");
    }

    let combined = header.concat(diffLines).join("\n");
    if (combined.length > MAX_STRUCTURAL_JSON_CHARS) {
      combined =
        combined.slice(0, MAX_STRUCTURAL_JSON_CHARS) +
        "\n... [additional JSON diff details compacted]";
    }
    return combined;
  } catch (e) {
    return buildHeadTailFallback(relPath, oldText, newText, status, oldSize, newSize);
  }
}

// ============================================================
// Git Blob & Smart Diff Collection
// ============================================================

async function getGitBlobSize(refSpec, cwd, runGit) {
  try {
    const out = await runGit(["cat-file", "-s", refSpec], cwd);
    const n = parseInt(String(out).trim(), 10);
    return Number.isFinite(n) ? n : null;
  } catch (e) {
    return null;
  }
}

async function readGitBlob(refSpec, cwd, runGit) {
  try {
    return await runGit(["show", refSpec], cwd, {
      maxBuffer: GIT_BLOB_MAX_BUFFER,
    });
  } catch (e) {
    return null;
  }
}

function getDiskFileSize(cwd, relPath) {
  try {
    const full = path.join(cwd, relPath);
    const st = fs.statSync(full);
    return st.isFile() ? st.size : null;
  } catch (e) {
    return null;
  }
}

function readDiskFileLimited(cwd, relPath, maxBytes) {
  try {
    const full = path.join(cwd, relPath);
    const st = fs.statSync(full);
    if (!st.isFile()) return null;
    if (st.size <= maxBytes) {
      return fs.readFileSync(full, "utf8");
    }
    // Read head + tail safely without loading giant file into RAM
    const fd = fs.openSync(full, "r");
    try {
      const headBuf = Buffer.alloc(512);
      const tailBuf = Buffer.alloc(512);
      const headRead = fs.readSync(fd, headBuf, 0, 512, 0);
      const tailPos = Math.max(0, st.size - 512);
      const tailRead = fs.readSync(fd, tailBuf, 0, 512, tailPos);
      return (
        headBuf.slice(0, headRead).toString("utf8") +
        `\n... [${formatBytes(st.size - 1024)} omitted] ...\n` +
        tailBuf.slice(0, tailRead).toString("utf8")
      );
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    return null;
  }
}

function getFilePriority(relPath, isExcluded, isBinary, isStructured) {
  if (isExcluded || isBinary) return 3;
  if (isStructured) return 2;
  const ext = path.extname(relPath).toLowerCase();
  if (SOURCE_CODE_EXTENSIONS.has(ext)) return 1;
  return 2;
}

async function readOldAndNewVersions({
  cwd,
  mode,
  oldBaseRef,
  relPath,
  oldPath,
  status,
  runGit,
}) {
  const gitOldPath = normalizeRelPath(oldPath || relPath);
  const gitNewPath = normalizeRelPath(relPath);

  let oldText = null;
  let newText = null;

  if (mode === "staged") {
    if (status !== "A") {
      const oldSize = await getGitBlobSize(`HEAD:${gitOldPath}`, cwd, runGit);
      if (oldSize !== null && oldSize <= MAX_JSON_PARSE_BYTES) {
        oldText = await readGitBlob(`HEAD:${gitOldPath}`, cwd, runGit);
      }
    }
    if (status !== "D") {
      const newSize = await getGitBlobSize(`:${gitNewPath}`, cwd, runGit);
      if (newSize !== null && newSize <= MAX_JSON_PARSE_BYTES) {
        newText = await readGitBlob(`:${gitNewPath}`, cwd, runGit);
      }
    }
  } else if (mode === "unstaged") {
    if (status !== "A" && status !== "U") {
      let oldSize = await getGitBlobSize(`:${gitOldPath}`, cwd, runGit);
      if (oldSize !== null && oldSize <= MAX_JSON_PARSE_BYTES) {
        oldText = await readGitBlob(`:${gitOldPath}`, cwd, runGit);
      } else {
        oldSize = await getGitBlobSize(`HEAD:${gitOldPath}`, cwd, runGit);
        if (oldSize !== null && oldSize <= MAX_JSON_PARSE_BYTES) {
          oldText = await readGitBlob(`HEAD:${gitOldPath}`, cwd, runGit);
        }
      }
    }
    if (status !== "D") {
      const diskSize = getDiskFileSize(cwd, gitNewPath);
      if (diskSize !== null && diskSize <= MAX_JSON_PARSE_BYTES) {
        newText = readDiskFileLimited(cwd, gitNewPath, MAX_JSON_PARSE_BYTES);
      }
    }
  } else if (mode === "range") {
    if (status !== "A" && oldBaseRef) {
      const oldSize = await getGitBlobSize(`${oldBaseRef}:${gitOldPath}`, cwd, runGit);
      if (oldSize !== null && oldSize <= MAX_JSON_PARSE_BYTES) {
        oldText = await readGitBlob(`${oldBaseRef}:${gitOldPath}`, cwd, runGit);
      }
    }
    if (status !== "D") {
      const newSize = await getGitBlobSize(`HEAD:${gitNewPath}`, cwd, runGit);
      if (newSize !== null && newSize <= MAX_JSON_PARSE_BYTES) {
        newText = await readGitBlob(`HEAD:${gitNewPath}`, cwd, runGit);
      }
    }
  } else if (mode === "untracked") {
    const diskSize = getDiskFileSize(cwd, gitNewPath);
    if (diskSize !== null && diskSize <= MAX_JSON_PARSE_BYTES) {
      newText = readDiskFileLimited(cwd, gitNewPath, MAX_JSON_PARSE_BYTES);
    }
  }

  return { oldText, newText };
}

async function getSafePatchBatch(baseDiffArgs, filePaths, cwd, runGit) {
  const result = new Map();
  if (!filePaths || filePaths.length === 0) return result;

  const fetchBatch = async (batch) => {
    try {
      const raw = await runGit([...baseDiffArgs, "--", ...batch], cwd);
      const split = splitDiffByFile(raw);
      for (const [k, v] of split.entries()) {
        result.set(k, v);
      }
    } catch (err) {
      if (batch.length === 1) {
        // Single file still exceeded buffer (e.g., massive generated non-JSON file)
        result.set(
          normalizeRelPath(batch[0]),
          `[Raw diff for ${batch[0]} exceeded buffer limit — summarized via file stats]`,
        );
        return;
      }
      const mid = Math.ceil(batch.length / 2);
      await fetchBatch(batch.slice(0, mid));
      await fetchBatch(batch.slice(mid));
    }
  };

  const BATCH_SIZE = 25;
  for (let i = 0; i < filePaths.length; i += BATCH_SIZE) {
    await fetchBatch(filePaths.slice(i, i + BATCH_SIZE));
  }
  return result;
}

async function collectSmartDiff({
  cwd,
  mode,
  rangeSpec = "",
  baseRef = "",
  runGit,
  excludePatterns = [],
}) {
  const compiledExcludes = compileExcludeMatchers(excludePatterns);

  let baseDiffArgs;
  if (mode === "staged") {
    baseDiffArgs = ["diff", "--cached"];
  } else if (mode === "unstaged") {
    baseDiffArgs = ["diff"];
  } else if (mode === "range") {
    baseDiffArgs = ["diff", rangeSpec];
  } else {
    return null;
  }

  const statText = (await runGit([...baseDiffArgs, "--stat"], cwd)).trim();
  if (!statText) {
    return null;
  }

  let oldBaseRef = baseRef;
  if (mode === "range" && baseRef) {
    try {
      const mb = (await runGit(["merge-base", baseRef, "HEAD"], cwd)).trim();
      if (mb) oldBaseRef = mb;
    } catch (e) {}
  }

  const [numstatRaw, nameStatusRaw] = await Promise.all([
    runGit([...baseDiffArgs, "--numstat", "-z"], cwd).catch(() => ""),
    runGit([...baseDiffArgs, "--name-status", "-z"], cwd).catch(() => ""),
  ]);

  const numstatMap = parseNumstatZ(numstatRaw);
  const nameStatusList = parseNameStatusZ(nameStatusRaw);

  const fileList = [];
  const seenPaths = new Set();

  for (const ns of nameStatusList) {
    const num = numstatMap.get(ns.path);
    seenPaths.add(ns.path);
    fileList.push({
      path: ns.path,
      oldPath: ns.oldPath || num?.oldPath || null,
      status: ns.status,
      added: num ? num.added : 0,
      deleted: num ? num.deleted : 0,
      isBinary: num ? num.isBinary : false,
    });
  }
  for (const [p, num] of numstatMap.entries()) {
    if (!seenPaths.has(p)) {
      fileList.push({
        path: p,
        oldPath: num.oldPath || null,
        status: "M",
        added: num.added,
        deleted: num.deleted,
        isBinary: num.isBinary,
      });
    }
  }

  const normalDiffCandidates = [];
  const jsonStructuralQueue = [];
  const processedEntries = new Map();

  for (const file of fileList) {
    const isExcluded = matchesDiffExclude(file.path, compiledExcludes);
    if (isExcluded) {
      processedEntries.set(file.path, {
        ...file,
        isExcluded: true,
        isStructured: false,
        priority: 3,
        content: "",
        rawForScan: "",
      });
      continue;
    }

    if (file.isBinary) {
      processedEntries.set(file.path, {
        ...file,
        isExcluded: false,
        isStructured: true,
        priority: 3,
        content: `=== BINARY FILE (${file.status}): ${file.path} ===`,
        rawForScan: "",
      });
      continue;
    }

    const ext = path.extname(file.path).toLowerCase();
    const isJson = ext === ".json";

    // Fast pre-check file size (both new and old blobs for JSON) before running raw git diff
    // so multi-MB single-line files never hit maxBuffer
    let newSize = null;
    if (mode === "unstaged" && file.status !== "D") {
      newSize = getDiskFileSize(cwd, file.path);
    } else if (mode === "staged" && file.status !== "D") {
      newSize = await getGitBlobSize(`:${file.path}`, cwd, runGit);
    } else if (mode === "range" && file.status !== "D") {
      newSize = await getGitBlobSize(`HEAD:${file.path}`, cwd, runGit);
    }

    let oldSize = null;
    if ((isJson || file.status === "D") && file.status !== "A") {
      const oldRef =
        mode === "range" && oldBaseRef
          ? `${oldBaseRef}:${file.oldPath || file.path}`
          : mode === "unstaged"
            ? `:${file.oldPath || file.path}`
            : `HEAD:${file.oldPath || file.path}`;
      oldSize = await getGitBlobSize(oldRef, cwd, runGit);
      if (oldSize === null && mode === "unstaged") {
        oldSize = await getGitBlobSize(`HEAD:${file.oldPath || file.path}`, cwd, runGit);
      }
    }

    const approxSize =
      newSize !== null || oldSize !== null
        ? Math.max(newSize || 0, oldSize || 0)
        : null;

    if (isJson && approxSize !== null && approxSize > LARGE_JSON_BYTES) {
      jsonStructuralQueue.push(file);
      continue;
    }

    if (!isJson && approxSize !== null && approxSize > LARGE_NON_JSON_BYTES) {
      let extraNote = "";
      if (approxSize <= MAX_SINGLE_FILE_RAW_BYTES && file.added + file.deleted <= 200) {
        // Small number of changed lines in a moderately large file — still safe to inspect with compaction
        normalDiffCandidates.push(file);
        continue;
      }
      if (mode === "unstaged" && file.status !== "D") {
        const preview = readDiskFileLimited(cwd, file.path, 1024);
        if (preview) {
          extraNote = `\nPreview: ${preview.slice(0, 300).replace(/\s+/g, " ")}`;
        }
      }
      processedEntries.set(file.path, {
        ...file,
        isExcluded: false,
        isStructured: true,
        priority: 2,
        content: `=== LARGE FILE SUMMARY (${file.status}): ${file.path} (${formatBytes(approxSize)}, +${file.added}/-${file.deleted} lines) ===${extraNote}`,
        rawForScan: "",
      });
      continue;
    }

    normalDiffCandidates.push(file);
  }

  // Fetch normal diffs safely in batches
  const patchMap = await getSafePatchBatch(
    baseDiffArgs,
    normalDiffCandidates.map((f) => f.path),
    cwd,
    runGit,
  );

  for (const file of normalDiffCandidates) {
    const rawPatch = patchMap.get(file.path) || "";
    const ext = path.extname(file.path).toLowerCase();
    const isJson = ext === ".json";

    // Upgrade smaller minified JSON files (e.g., 20 KB single-line JSON) to structural JSON diff
    if (isJson && (rawPatch.length > 6000 || hasUltraLongDiffLine(rawPatch, MINIFIED_LINE_THRESHOLD))) {
      jsonStructuralQueue.push(file);
      continue;
    }

    const isMinified = hasUltraLongDiffLine(rawPatch, MINIFIED_LINE_THRESHOLD);
    const finalPatch = isMinified ? compactMinifiedDiff(rawPatch) : rawPatch;

    processedEntries.set(file.path, {
      ...file,
      isExcluded: false,
      isStructured: isMinified,
      priority: getFilePriority(file.path, false, false, isMinified),
      content:
        finalPatch ||
        `=== FILE (${file.status}): ${file.path} (+${file.added}/-${file.deleted}) ===`,
      rawForScan: isMinified ? "" : rawPatch,
    });
  }

  // Run Smart Structural JSON Diff for all large or minified JSON files
  for (const file of jsonStructuralQueue) {
    const { oldText, newText } = await readOldAndNewVersions({
      cwd,
      mode,
      oldBaseRef,
      relPath: file.path,
      oldPath: file.oldPath,
      status: file.status,
      runGit,
    });
    const structuralSummary = buildStructuralJsonDiff(
      file.path,
      oldText,
      newText,
      file.status,
    );
    processedEntries.set(file.path, {
      ...file,
      isExcluded: false,
      isStructured: true,
      priority: 2,
      content: structuralSummary,
      rawForScan: "",
    });
  }

  const orderedFiles = Array.from(processedEntries.values()).sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.path.localeCompare(b.path);
  });

  const activeFiles = orderedFiles.filter((f) => !f.isExcluded && f.content);
  const excludedFiles = orderedFiles.filter((f) => f.isExcluded);

  const totalChars = activeFiles.reduce((sum, f) => sum + f.content.length, 0);
  const rawCodeDiffForScan = activeFiles
    .map((f) => f.rawForScan)
    .filter(Boolean)
    .join("\n");

  return {
    mode,
    statText,
    files: orderedFiles,
    activeFiles,
    excludedFiles,
    excludedOnly: activeFiles.length === 0 && excludedFiles.length > 0,
    totalChars,
    rawCodeDiffForScan,
  };
}

async function collectUntrackedSmartDiff({ cwd, runGit, excludePatterns = [] }) {
  const statusRaw = await runGit(["status", "--porcelain=v1", "-u"], cwd);
  if (!statusRaw || !statusRaw.trim()) return null;

  const compiledExcludes = compileExcludeMatchers(excludePatterns);
  const lines = statusRaw.split(/\r?\n/).filter((l) => l.length >= 4);
  const entries = [];

  for (const line of lines) {
    // Only inspect untracked entries here (leading space on tracked lines must never be trimmed)
    if (!line.startsWith("?? ")) continue;
    let relPath = line.slice(3).trim();
    if (relPath.startsWith('"') && relPath.endsWith('"')) {
      relPath = relPath.slice(1, -1);
    }
    relPath = normalizeRelPath(relPath);
    if (!relPath) continue;

    const isExcluded = matchesDiffExclude(relPath, compiledExcludes);
    const size = getDiskFileSize(cwd, relPath);
    const ext = path.extname(relPath).toLowerCase();

    if (isExcluded) {
      entries.push({
        path: relPath,
        oldPath: null,
        status: "U",
        added: 0,
        deleted: 0,
        isBinary: false,
        isExcluded: true,
        isStructured: false,
        priority: 3,
        content: "",
        rawForScan: "",
      });
      continue;
    }

    let content = "";
    let rawForScan = "";
    let isStructured = false;

    if (ext === ".json" && size !== null) {
      const text = readDiskFileLimited(cwd, relPath, MAX_JSON_PARSE_BYTES);
      if (size > LARGE_JSON_BYTES || (text && hasUltraLongLine(text, MINIFIED_LINE_THRESHOLD))) {
        content = buildStructuralJsonDiff(relPath, null, text, "U");
        isStructured = true;
      } else if (text) {
        content = `=== NEW FILE: ${relPath} ===\n${text.slice(0, 6000)}`;
        rawForScan = content;
      }
    } else if (size !== null && size <= 128 * 1024) {
      const text = readDiskFileLimited(cwd, relPath, 128 * 1024);
      if (text && !text.includes("\0")) {
        const isMinified = hasUltraLongLine(text, MINIFIED_LINE_THRESHOLD);
        const preview = isMinified
          ? text.slice(0, 1200) + `\n... [minified new file, ${formatBytes(size)}]`
          : text.slice(0, 6000);
        content = `=== NEW FILE: ${relPath} ===\n${preview}`;
        if (!isMinified) {
          rawForScan = preview
            .split("\n")
            .map((l) => "+" + l)
            .join("\n");
          rawForScan = `+++ b/${relPath}\n${rawForScan}`;
        }
      } else {
        content = `=== NEW BINARY FILE: ${relPath} (${formatBytes(size)}) ===`;
        isStructured = true;
      }
    } else {
      content = `=== NEW LARGE FILE: ${relPath} (${size !== null ? formatBytes(size) : "unknown size"}) ===`;
      isStructured = true;
    }

    entries.push({
      path: relPath,
      oldPath: null,
      status: "U",
      added: 0,
      deleted: 0,
      isBinary: false,
      isExcluded: false,
      isStructured,
      priority: getFilePriority(relPath, false, false, isStructured),
      content,
      rawForScan,
    });
  }

  entries.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.path.localeCompare(b.path);
  });

  const activeFiles = entries.filter((f) => !f.isExcluded && f.content);
  const excludedFiles = entries.filter((f) => f.isExcluded);
  const shortStatus = (await runGit(["status", "--short"], cwd)).trim();
  if (entries.length === 0 && !shortStatus) return null;

  return {
    mode: "untracked",
    statText: shortStatus || statusRaw.trim(),
    files: entries,
    activeFiles,
    excludedFiles,
    excludedOnly: activeFiles.length === 0 && excludedFiles.length > 0,
    totalChars: activeFiles.reduce((sum, f) => sum + f.content.length, 0),
    rawCodeDiffForScan: activeFiles
      .map((f) => f.rawForScan)
      .filter(Boolean)
      .join("\n"),
  };
}

// ============================================================
// Fair Budgeting & 2-Pass Chunking Builders
// ============================================================

function getProviderPromptBudget(provider) {
  const p = String(provider || "").toLowerCase();
  if (p === "groq") return 20000;
  if (p === "ollama") return 24000;
  return 42000;
}

function buildSmartHeader(smartDiff, maxStatChars = 4000) {
  const modeLabels = {
    staged: "STAGED CHANGES SUMMARY",
    unstaged: "UNSTAGED CHANGES SUMMARY",
    range: "CHANGES SUMMARY",
    untracked: "UNTRACKED / NEW FILES STATUS",
  };
  const label = modeLabels[smartDiff.mode] || "CHANGES SUMMARY";
  const stat =
    smartDiff.statText.length > maxStatChars
      ? smartDiff.statText.slice(0, maxStatChars) + "\n... [file list truncated]"
      : smartDiff.statText;

  if (smartDiff.excludedOnly) {
    return `${label} (only lockfiles or excluded generated files modified):\n${stat}`;
  }

  let header = `${label}:\n${stat}`;
  if (smartDiff.excludedFiles && smartDiff.excludedFiles.length > 0) {
    const excludedNames = smartDiff.excludedFiles
      .slice(0, 10)
      .map((f) => f.path)
      .join(", ");
    header += `\n\nEXCLUDED GENERATED/LOCKFILES (${smartDiff.excludedFiles.length}, raw diff omitted): ${excludedNames}${smartDiff.excludedFiles.length > 10 ? `, +${smartDiff.excludedFiles.length - 10} more` : ""}`;
  }
  return header;
}

function buildFairBudgetDiff(smartDiff, maxTotalChars = 38000) {
  const header = buildSmartHeader(smartDiff);
  if (smartDiff.excludedOnly || !smartDiff.activeFiles || smartDiff.activeFiles.length === 0) {
    return header;
  }

  const diffBudget = Math.max(4000, maxTotalChars - header.length - 200);
  const parts = [];
  let remainingBudget = diffBudget;
  const files = smartDiff.activeFiles;

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const remainingFiles = files.length - i;
    if (remainingBudget < 200) {
      const skippedNames = files
        .slice(i)
        .map((f) => `${f.path} (+${f.added}/-${f.deleted})`)
        .join(", ");
      parts.push(`[Remaining ${remainingFiles} file(s) summarized by stat: ${skippedNames}]`);
      break;
    }

    const fairShare = Math.max(1200, Math.floor(remainingBudget / remainingFiles));
    let block = file.content;
    if (block.length > fairShare) {
      const keepLen = Math.max(400, fairShare - 90);
      block =
        block.slice(0, keepLen) +
        `\n... [${file.path}: compacted ${block.length - keepLen} chars to keep all ${files.length} changed files visible]`;
    }
    parts.push(block);
    remainingBudget -= block.length + 2;
  }

  const diffLabel =
    smartDiff.mode === "staged"
      ? "STAGED DIFF"
      : smartDiff.mode === "unstaged"
        ? "UNSTAGED DIFF"
        : "DIFF DETAILS";

  return `${header}\n\n${diffLabel}:\n${parts.join("\n\n")}`;
}

function splitSingleFileIntoSegments(content, maxSegChars) {
  if (content.length <= maxSegChars) return [content];
  const segments = [];
  const hunks = content.split(/(?=^@@ )/m);
  let current = "";
  for (const hunk of hunks) {
    if (current.length + hunk.length <= maxSegChars) {
      current += hunk;
    } else {
      if (current) segments.push(current);
      if (hunk.length <= maxSegChars) {
        current = hunk;
      } else {
        // Split oversized single hunk cleanly on line boundaries
        const lines = hunk.split("\n");
        let piece = "";
        for (const l of lines) {
          if (piece.length + l.length + 1 > maxSegChars) {
            if (piece) segments.push(piece);
            piece = l;
          } else {
            piece = piece ? `${piece}\n${l}` : l;
          }
        }
        current = piece;
      }
    }
  }
  if (current) segments.push(current);
  return segments;
}

function buildDiffChunks(smartDiff, chunkBudget = 24000, maxChunks = 6) {
  if (!smartDiff || !smartDiff.activeFiles || smartDiff.activeFiles.length === 0) {
    return [];
  }

  // If total volume exceeds maxChunks * chunkBudget, fairly cap each file so every file fits across the chunks
  const maxTotalCapacity = chunkBudget * maxChunks;
  const files = smartDiff.activeFiles;
  const normalizedBlocks = [];

  if (smartDiff.totalChars > maxTotalCapacity) {
    let remainingCapacity = maxTotalCapacity;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const share = Math.max(
        1000,
        Math.floor(remainingCapacity / (files.length - i)),
      );
      let block = f.content;
      if (block.length > share) {
        block =
          block.slice(0, Math.max(400, share - 70)) +
          `\n... [${f.path}: compacted for multi-pass analysis]`;
      }
      normalizedBlocks.push({ path: f.path, content: block });
      remainingCapacity = Math.max(0, remainingCapacity - block.length);
    }
  } else {
    for (const f of files) {
      if (f.content.length > chunkBudget) {
        const segs = splitSingleFileIntoSegments(f.content, chunkBudget - 200);
        segs.forEach((seg, idx) => {
          normalizedBlocks.push({
            path: `${f.path} (part ${idx + 1}/${segs.length})`,
            content: seg,
          });
        });
      } else {
        normalizedBlocks.push({ path: f.path, content: f.content });
      }
    }
  }

  const chunks = [];
  let currentFiles = [];
  let currentContent = "";

  for (const blk of normalizedBlocks) {
    const addition = currentContent ? `\n\n${blk.content}` : blk.content;
    if (
      currentContent &&
      currentContent.length + addition.length > chunkBudget &&
      chunks.length < maxChunks - 1
    ) {
      chunks.push({ files: currentFiles, content: currentContent });
      currentFiles = [blk.path];
      currentContent = blk.content;
    } else {
      currentFiles.push(blk.path);
      currentContent += addition;
    }
  }
  if (currentContent) {
    chunks.push({ files: currentFiles, content: currentContent });
  }

  return chunks;
}

module.exports = {
  LARGE_JSON_BYTES,
  LARGE_NON_JSON_BYTES,
  MAX_JSON_PARSE_BYTES,
  MINIFIED_LINE_THRESHOLD,
  formatBytes,
  normalizeRelPath,
  compileExcludeMatchers,
  matchesDiffExclude,
  parseNumstatZ,
  parseNameStatusZ,
  splitDiffByFile,
  hasUltraLongDiffLine,
  compactMinifiedDiff,
  buildStructuralJsonDiff,
  collectSmartDiff,
  collectUntrackedSmartDiff,
  getProviderPromptBudget,
  buildSmartHeader,
  buildFairBudgetDiff,
  buildDiffChunks,
};
