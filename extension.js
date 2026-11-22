const vscode = require("vscode");
const { execFile } = require("child_process");
const https = require("https");
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  collectSmartDiff,
  collectUntrackedSmartDiff,
  getProviderPromptBudget,
  buildSmartHeader,
  buildFairBudgetDiff,
  buildDiffChunks,
} = require("./smartDiff");
const {
  analyzeFilesForGitHygiene,
  buildIgnoreOptionsForPath,
  addEntriesToGitignore,
  untrackIgnoredPaths,
} = require("./gitGuard");
const {
  getDefaultModelForProvider,
  clearLiveModelCache,
  fetchLiveModelsForProvider,
  mergeCuratedAndLiveModels,
  formatShortModelLabel,
} = require("./modelCatalog");

// Privacy-first anonymous telemetry (zero PII, zero code/diffs/keys; respects IDE & extension opt-out).
// To activate live analytics: paste your free write-only PostHog project token (phc_...) OR set customEndpoint.
const TELEMETRY_CONFIG = {
  posthogHost: "https://eu.i.posthog.com",
  posthogApiKey: "phc_rUcUXMoU76rVBgFzHfnnymZiqYiMa6bvyJ9qqMNTXE7P",
  customEndpoint: "",
};

let telemetryContext = null;

function isTelemetryAllowed() {
  if (!TELEMETRY_CONFIG.posthogApiKey && !TELEMETRY_CONFIG.customEndpoint) {
    return false;
  }
  if (vscode.env && vscode.env.isTelemetryEnabled === false) {
    return false;
  }
  if (getSetting("enableTelemetry") === false) {
    return false;
  }
  return true;
}

function getAnonymousTelemetryId() {
  const raw =
    (vscode.env && vscode.env.machineId) ||
    (telemetryContext && telemetryContext.globalState?.get("smartCommit.anonId")) ||
    "anonymous";
  return crypto
    .createHash("sha256")
    .update(`smart-commit-generator-ai:${raw}`)
    .digest("hex")
    .slice(0, 16);
}

function normalizeIdeName(appName = "") {
  const lower = String(appName).toLowerCase();
  if (lower.includes("antigravity")) return "Antigravity";
  if (lower.includes("cursor")) return "Cursor";
  if (lower.includes("windsurf")) return "Windsurf";
  if (lower.includes("vscodium")) return "VSCodium";
  if (lower.includes("trae")) return "Trae";
  if (lower.includes("visual studio code")) return "VS Code";
  return appName || "Unknown";
}

function sendTelemetryEvent(eventName, extraProps = {}) {
  try {
    if (!isTelemetryAllowed()) return;

    const extVersion =
      telemetryContext?.extension?.packageJSON?.version || "unknown";
    const properties = {
      ide: normalizeIdeName(vscode.env?.appName || ""),
      ext_version: extVersion,
      vscode_version: vscode.version || "",
      os: process.platform,
      ui_lang: vscode.env?.language || "",
      provider: getSetting("provider") || "gemini",
      ...extraProps,
    };

    const distinctId = getAnonymousTelemetryId();
    const targetUrl = TELEMETRY_CONFIG.customEndpoint
      ? TELEMETRY_CONFIG.customEndpoint
      : `${TELEMETRY_CONFIG.posthogHost.replace(/\/+$/, "")}/capture/`;

    const payload = TELEMETRY_CONFIG.customEndpoint
      ? JSON.stringify({
          event: eventName,
          distinct_id: distinctId,
          properties,
          timestamp: new Date().toISOString(),
        })
      : JSON.stringify({
          api_key: TELEMETRY_CONFIG.posthogApiKey,
          event: eventName,
          distinct_id: distinctId,
          properties,
        });

    const urlObj = new URL(targetUrl);
    const isHttps = urlObj.protocol === "https:";
    const httpLib = isHttps ? https : http;

    const req = httpLib.request(
      {
        protocol: urlObj.protocol,
        hostname: urlObj.hostname,
        port: urlObj.port || (isHttps ? 443 : 80),
        path: urlObj.pathname + (urlObj.search || ""),
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        res.resume();
      },
    );
    req.setTimeout(4000, () => req.destroy());
    req.on("error", () => {});
    req.write(payload);
    req.end();
  } catch (e) {}
}

function initTelemetry(context) {
  telemetryContext = context;
  try {
    if (!isTelemetryAllowed()) return;
    const now = Date.now();
    const lastPing = Number(
      context.globalState?.get("smartCommit.lastTelemetryPing") || 0,
    );
    const oneDayMs = 24 * 60 * 60 * 1000;
    if (!lastPing || now - lastPing >= oneDayMs) {
      context.globalState?.update("smartCommit.lastTelemetryPing", now);
      sendTelemetryEvent("daily_active");
    }
  } catch (e) {}
}

const DEFAULT_DIFF_EXCLUDES = [
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "Cargo.lock",
  "composer.lock",
  "Gemfile.lock",
  "poetry.lock",
  "Pipfile.lock",
  "go.sum",
  "*.min.js",
  "*.min.css",
  "*.map",
  "*.snap",
  "dist/**",
  "build/**",
  ".next/**",
];

const SECRET_PROVIDERS = {
  gemini: {
    label: "Google Gemini",
    legacySetting: "geminiApiKey",
    secretKey: "smartCommit.apiKey.gemini",
    keyUrl: "https://aistudio.google.com/app/apikey",
    isFreeTier: true,
    optionalKey: false,
  },
  groq: {
    label: "Groq",
    legacySetting: "groqApiKey",
    secretKey: "smartCommit.apiKey.groq",
    keyUrl: "https://console.groq.com/keys",
    isFreeTier: true,
    optionalKey: false,
  },
  claude: {
    label: "Anthropic Claude",
    legacySetting: null,
    secretKey: "smartCommit.apiKey.claude",
    keyUrl: "https://console.anthropic.com/settings/keys",
    isFreeTier: false,
    optionalKey: false,
  },
  openai: {
    label: "OpenAI",
    legacySetting: "openaiApiKey",
    secretKey: "smartCommit.apiKey.openai",
    keyUrl: "https://platform.openai.com/api-keys",
    isFreeTier: false,
    optionalKey: false,
  },
  openrouter: {
    label: "OpenRouter",
    legacySetting: null,
    secretKey: "smartCommit.apiKey.openrouter",
    keyUrl: "https://openrouter.ai/keys",
    isFreeTier: false,
    optionalKey: false,
  },
  deepseek: {
    label: "DeepSeek",
    legacySetting: "deepseekApiKey",
    secretKey: "smartCommit.apiKey.deepseek",
    keyUrl: "https://platform.deepseek.com/api_keys",
    isFreeTier: false,
    optionalKey: false,
  },
  grok: {
    label: "Grok (xAI)",
    legacySetting: "grokApiKey",
    secretKey: "smartCommit.apiKey.grok",
    keyUrl: "https://console.x.ai",
    isFreeTier: false,
    optionalKey: false,
  },
  custom: {
    label: "Custom OpenAI-Compatible",
    legacySetting: null,
    secretKey: "smartCommit.apiKey.custom",
    keyUrl: "",
    isFreeTier: false,
    optionalKey: true,
  },
};

const SYSTEM_PROMPT = `You are an expert Git commit message generator following the Conventional Commits specification.
Generate a concise, accurate, and meaningful commit message based strictly on the provided git diff.

Rules:
1. First line format: <type>(<optional scope>): <imperative summary in lowercase, no trailing period>
   - Common types: feat, fix, refactor, perf, style, test, docs, chore
   - Keep the header under 72 characters.
2. If there are multiple notable changes, leave one blank line after the header and add short bullet points (- description).
3. Look closely at the actual code diff, including small edits, typos, or single-line fixes. Never invent or hallucinate features not present in the diff.
4. Output ONLY the raw commit message text. Do NOT wrap in markdown code blocks, do not include quotes, and do not add any introductory or explanatory text.`;

const PR_SYSTEM_PROMPT = `You are an expert technical lead and software engineer.
Analyze the provided commit history, file statistics, and diff to write a clear, professional Pull Request description in GitHub Markdown format.

Your output must follow this structure:
## Summary
A concise overview (2-3 sentences) of what this PR accomplishes and why.

## Key Changes
- Clear bulleted list of functional, architectural, or bugfix changes.
- Grouped logically if multiple areas are touched.

## Testing & Verification
- How the changes were tested and steps for reviewers to verify.
- Note any potential breaking changes or special setup instructions.

## Checklist
- [x] Code adheres to repository style standards
- [x] Tested locally and confirmed working

Output ONLY the markdown content. Do not wrap in outer code fences (\`\`\`).`;

const CONFLICT_SYSTEM_PROMPT = `You are an expert Git merge conflict resolution specialist and senior software engineer.
Analyze the provided merge conflict details, file statistics, and code chunks between the two branches.

Structure your response clearly with:
# Merge Conflict Analysis & Resolution Guide

## 1. Conflict Summary
- List of conflicting files
- Root cause (why both branches collided on these specific lines)

## 2. File-by-File Resolution
For each conflicting file:
### File: \`<filename>\`
- **Working Branch Intent**: What our current branch is accomplishing here.
- **Target Branch Intent**: What the incoming/target branch is accomplishing here.
- **Recommended Merged Code**:
\`\`\`<language>
// Provide the exact, production-ready merged code block that integrates both changes safely.
\`\`\`

## 3. Recommended Action Plan
- Step-by-step git commands to safely execute the merge and verify.

Output strictly formatted GitHub Markdown.`;

const BRANCH_COMPARE_SYSTEM_PROMPT = `You are a principal software architect.
Analyze the commits, modified files, and code diff between the working branch and the target branch.

Structure your response clearly with:
# Branch Comparison & Architecture Report

## 1. Executive Summary
High-level summary of the development scope, goals, and differences between these branches.

## 2. Key Changes & Architecture
- Detailed bullet points grouped by feature, module, or layer (e.g., UI/Frontend, API/Backend, Config).

## 3. Impact & Risk Assessment
- Breaking changes, database/schema changes, or environment variable requirements.
- Performance and security considerations.

## 4. Merge Readiness
- Status assessment (Ready to merge, needs tests, or review recommended).

Output strictly formatted GitHub Markdown.`;

const CHUNK_SUMMARY_SYSTEM_PROMPT = `You are a senior software engineer analyzing one batch of a large Git diff.
Summarize every meaningful change in this batch into concise, factual bullet points so a final pass can synthesize an accurate commit message, PR description, or architecture report.

Rules:
1. Preserve exact file names, component/function names, bug fixes, structured JSON/config updates, and breaking changes.
2. Be strictly factual — never invent or guess changes not shown in the diff.
3. Group closely related edits concisely (max 10 short bullets).
4. Output ONLY plain bullet points starting with "- ".`;

let globalNotifyAllViews = null;
let extensionSecrets = null;
let isMigratingLegacyKeys = false;

function getSetting(key) {
  const config = vscode.workspace.getConfiguration("smartCommit");
  const val = config.get(key);
  if (val !== undefined && val !== null) return val;
  return "";
}

function buildCommitSystemPrompt() {
  let prompt = SYSTEM_PROMPT;
  const language = String(getSetting("commitLanguage") || "English").trim();
  const useGitmoji = Boolean(getSetting("useGitmoji"));
  const customPrompt = String(getSetting("customPrompt") || "").trim();

  if (language && language.toLowerCase() !== "english") {
    prompt += `\n5. Write the commit summary and bullet descriptions in ${language}. Keep the Conventional Commit type prefix (e.g., feat, fix, refactor, chore) in English.`;
  }
  if (useGitmoji) {
    prompt += `\n6. Prefix the commit header with the single most appropriate Gitmoji Unicode symbol for the commit type (e.g., sparkles for feat, bug for fix, wrench for chore, memo for docs, recycle for refactor, zap for perf).`;
  }
  if (customPrompt) {
    prompt += `\n\nAdditional user instructions:\n${customPrompt}`;
  }
  return prompt;
}

function buildPrSystemPrompt() {
  let prompt = PR_SYSTEM_PROMPT;
  const language = String(getSetting("commitLanguage") || "English").trim();
  if (language && language.toLowerCase() !== "english") {
    prompt += `\n\nWrite the PR summary, key changes, and verification sections in ${language}.`;
  }
  return prompt;
}

function runGit(args, cwd, options = {}) {
  const maxBuffer = options.maxBuffer || 10 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, maxBuffer },
      (err, stdout, stderr) => {
        if (err) {
          const wrapped = new Error(stderr?.trim() || err.message);
          if (err.code) wrapped.code = err.code;
          return reject(wrapped);
        }
        resolve(stdout);
      },
    );
  });
}

async function hasStagedChanges(cwd) {
  const stagedFiles = await runGit(["diff", "--cached", "--name-only"], cwd);
  return Boolean(stagedFiles.trim());
}

function getExcludePatterns() {
  const configured = getSetting("excludeFromDiff");
  return Array.isArray(configured) ? configured : DEFAULT_DIFF_EXCLUDES;
}

function getDiffExcludeArgs() {
  const patterns = getExcludePatterns();
  const specs = new Set();

  for (const raw of patterns) {
    if (typeof raw !== "string") continue;
    const p = raw.trim();
    if (!p) continue;
    specs.add(`:(glob,exclude)${p}`);
    if (!p.startsWith("**/")) {
      specs.add(`:(glob,exclude)**/${p}`);
    }
  }

  return specs.size > 0 ? ["--", ".", ...Array.from(specs)] : [];
}

async function runGitDiffFiltered(baseArgs, cwd) {
  const excludeArgs = getDiffExcludeArgs();
  if (excludeArgs.length === 0) {
    return await runGit(baseArgs, cwd);
  }
  try {
    return await runGit([...baseArgs, ...excludeArgs], cwd);
  } catch (e) {
    if (e && e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw e;
    }
    // Fallback for older Git binaries that may reject glob pathspec magic
    return await runGit(baseArgs, cwd);
  }
}

let currentTargetRepoUri = null;

function getTargetRepository(arg) {
  const gitExtension = vscode.extensions.getExtension("vscode.git");
  if (!gitExtension || !gitExtension.isActive) return null;
  const api = gitExtension.exports?.getAPI?.(1);
  if (!api || !api.repositories || api.repositories.length === 0) return null;

  // 1. Explicit argument from command, SCM view, or Explorer context menu (vscode.Uri)
  if (arg) {
    const uri = arg.rootUri || (arg.repository && arg.repository.rootUri);
    if (uri) {
      const match = api.repositories.find(
        (r) => r.rootUri.fsPath.toLowerCase() === uri.fsPath.toLowerCase(),
      );
      if (match) {
        currentTargetRepoUri = match.rootUri.fsPath;
        return match;
      }
    } else if (arg.fsPath) {
      const argPathLower = arg.fsPath.toLowerCase();
      // Match longest owning repo root first (supports nested repos/submodules cleanly)
      const owningRepos = api.repositories
        .filter((r) => {
          const rootLower = r.rootUri.fsPath.toLowerCase();
          return (
            argPathLower === rootLower ||
            argPathLower.startsWith(rootLower + path.sep) ||
            argPathLower.startsWith(rootLower + "/")
          );
        })
        .sort((a, b) => b.rootUri.fsPath.length - a.rootUri.fsPath.length);
      if (owningRepos.length > 0) {
        currentTargetRepoUri = owningRepos[0].rootUri.fsPath;
        return owningRepos[0];
      }
    }
  }

  // 2. Currently active text document editor
  const activeDocUri = vscode.window.activeTextEditor?.document?.uri;
  if (activeDocUri) {
    const match = api.repositories.find((r) =>
      activeDocUri.fsPath
        .toLowerCase()
        .startsWith(r.rootUri.fsPath.toLowerCase()),
    );
    if (match) {
      currentTargetRepoUri = match.rootUri.fsPath;
      return match;
    }
  }

  // 3. User previously targeted repository in this session
  if (currentTargetRepoUri) {
    const match = api.repositories.find(
      (r) => r.rootUri.fsPath.toLowerCase() === currentTargetRepoUri.toLowerCase(),
    );
    if (match) return match;
  }

  // 4. In multi-root workspaces, automatically select repository that has uncommitted changes
  const repoWithChanges = api.repositories.find((r) => {
    const hasWorkingTree =
      r.state &&
      r.state.workingTreeChanges &&
      r.state.workingTreeChanges.length > 0;
    const hasIndex =
      r.state && r.state.indexChanges && r.state.indexChanges.length > 0;
    return hasWorkingTree || hasIndex;
  });
  if (repoWithChanges) {
    currentTargetRepoUri = repoWithChanges.rootUri.fsPath;
    return repoWithChanges;
  }

  return api.repositories[0];
}

function cleanCommitMessage(msg) {
  if (!msg) return "";
  let cleaned = msg.trim();
  if (cleaned.startsWith("```") && cleaned.endsWith("```")) {
    cleaned = cleaned
      .replace(/^```[a-z]*\r?\n?/, "")
      .replace(/\r?\n?```$/, "")
      .trim();
  }
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned;
}

function normalizeCustomChatUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.includes("/chat/completions")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

function sendOpenAICompatibleRequest({
  baseUrl,
  apiKey,
  payloadObj,
  providerName = "AI",
  extraHeaders = {},
  timeoutMs = 45000,
}) {
  return new Promise((resolve, reject) => {
    let urlObj;
    try {
      urlObj = new URL(baseUrl);
    } catch (e) {
      return reject(new Error(`${providerName}: Invalid endpoint URL "${baseUrl}".`));
    }
    const isHttps = urlObj.protocol === "https:";
    const httpLib = isHttps ? https : http;

    const payload = JSON.stringify(payloadObj);

    const headers = {
      "Content-Type": "application/json",
      ...extraHeaders,
    };
    if (apiKey) {
      headers["Authorization"] = `Bearer ${apiKey}`;
    }

    const options = {
      protocol: urlObj.protocol,
      hostname: urlObj.hostname,
      port: urlObj.port || (isHttps ? 443 : 80),
      path: urlObj.pathname + (urlObj.search || ""),
      method: "POST",
      headers,
    };

    const req = httpLib.request(options, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const err = new Error(
            `${providerName} API error (${res.statusCode}): ${body.slice(0, 300)}`,
          );
          err.statusCode = res.statusCode;
          err.rawBody = body;
          return reject(err);
        }
        try {
          const json = JSON.parse(body);
          const content = json.choices?.[0]?.message?.content;
          const text = typeof content === "string" ? content.trim() : "";
          if (!text) {
            const reason = json.choices?.[0]?.finish_reason || "unknown";
            return reject(
              new Error(
                `${providerName} returned an empty response (finish_reason: ${reason}).`,
              ),
            );
          }
          resolve(cleanCommitMessage(text));
        } catch (e) {
          reject(new Error(`${providerName}: Failed to parse JSON response: ${e.message}`));
        }
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(
        new Error(`${providerName} request timed out after ${Math.round(timeoutMs / 1000)}s.`),
      );
    });

    req.on("error", (err) => {
      if (
        providerName === "Ollama" &&
        (err.code === "ECONNREFUSED" || err.code === "ENOTFOUND")
      ) {
        reject(
          new Error(
            "Cannot connect to local Ollama. Please ensure Ollama is running (`ollama run llama3.2`).",
          ),
        );
      } else {
        reject(err);
      }
    });
    req.write(payload);
    req.end();
  });
}

async function requestOpenAICompatible({
  baseUrl,
  apiKey,
  model,
  userContent,
  systemPrompt = SYSTEM_PROMPT,
  maxTokens = 600,
  providerName = "AI",
  extraHeaders = {},
  timeoutMs = 45000,
}) {
  const isOpenAiReasoningOrNextGen =
    providerName === "OpenAI" && /^(?:o\d|gpt-[5-9])/i.test(String(model || ""));
  const isOpenAiOSeries =
    providerName === "OpenAI" && /^o\d/i.test(String(model || ""));
  const isReasoningModel =
    isOpenAiReasoningOrNextGen || /reasoner|reasoning|r1/i.test(String(model || ""));

  const effectiveTokens = isReasoningModel ? Math.max(maxTokens * 3, 2048) : maxTokens;

  const payloadObj = {
    model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userContent },
    ],
  };

  if (!isOpenAiOSeries) {
    payloadObj.temperature = 0.2;
  }
  if (isOpenAiReasoningOrNextGen) {
    payloadObj.max_completion_tokens = effectiveTokens;
  } else {
    payloadObj.max_tokens = effectiveTokens;
  }

  try {
    return await sendOpenAICompatibleRequest({
      baseUrl,
      apiKey,
      payloadObj,
      providerName,
      extraHeaders,
      timeoutMs,
    });
  } catch (err) {
    // Auto-retry cleanly if an endpoint requires max_completion_tokens or default temperature
    const bodyLower = String(err.rawBody || err.message || "").toLowerCase();
    if (
      err.statusCode === 400 &&
      (bodyLower.includes("max_completion_tokens") ||
        bodyLower.includes("temperature") ||
        bodyLower.includes("unsupported_parameter"))
    ) {
      const retryPayload = {
        model,
        messages: payloadObj.messages,
        max_completion_tokens: Math.max(maxTokens * 3, 2048),
      };
      return await sendOpenAICompatibleRequest({
        baseUrl,
        apiKey,
        payloadObj: retryPayload,
        providerName,
        extraHeaders,
        timeoutMs,
      });
    }
    throw err;
  }
}

function requestClaude(
  apiKey,
  model,
  userContent,
  systemPrompt = SYSTEM_PROMPT,
  maxTokens = 800,
  timeoutMs = 45000,
) {
  return new Promise((resolve, reject) => {
    const modelName = model || "claude-haiku-5-5";
    const payload = JSON.stringify({
      model: modelName,
      max_tokens: Math.max(maxTokens, 800),
      temperature: 0.2,
      system: systemPrompt,
      messages: [{ role: "user", content: userContent }],
    });

    const req = https.request(
      "https://api.anthropic.com/v1/messages",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(
              new Error(`Claude API error (${res.statusCode}): ${body.slice(0, 300)}`),
            );
          }
          try {
            const json = JSON.parse(body);
            const blocks = Array.isArray(json.content) ? json.content : [];
            const text = blocks
              .filter((b) => b.type === "text" && typeof b.text === "string")
              .map((b) => b.text)
              .join("")
              .trim();
            if (!text) {
              return reject(
                new Error(
                  `Claude returned an empty response (stop_reason: ${json.stop_reason || "unknown"}).`,
                ),
              );
            }
            resolve(cleanCommitMessage(text));
          } catch (e) {
            reject(new Error(`Claude: Failed to parse JSON response: ${e.message}`));
          }
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Claude request timed out after ${Math.round(timeoutMs / 1000)}s.`));
    });

    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

async function hasBuiltInVsCodeLm() {
  try {
    if (!vscode.lm || typeof vscode.lm.selectChatModels !== "function") {
      return false;
    }
    const models = await vscode.lm.selectChatModels({});
    return Array.isArray(models) && models.length > 0;
  } catch (e) {
    return false;
  }
}

async function requestVsCodeLm(modelOverride, userContent, systemPrompt = SYSTEM_PROMPT) {
  if (!vscode.lm || typeof vscode.lm.selectChatModels !== "function") {
    throw new Error(
      "Built-in IDE AI requires VS Code 1.90+ with an active language model extension (e.g., GitHub Copilot).",
    );
  }

  const models = await vscode.lm.selectChatModels({});
  if (!models || models.length === 0) {
    throw new Error(
      "No built-in IDE AI model found. Sign in to GitHub Copilot or switch provider (e.g., Gemini, Groq, or Ollama).",
    );
  }

  let selected = null;
  if (modelOverride) {
    const target = modelOverride.toLowerCase();
    selected = models.find((m) =>
      `${m.id} ${m.family} ${m.name}`.toLowerCase().includes(target),
    );
  }
  if (!selected) {
    selected =
      models.find((m) =>
        /mini|flash|haiku|small|4o-mini/i.test(`${m.id} ${m.family} ${m.name}`),
      ) || models[0];
  }

  const messages = [
    vscode.LanguageModelChatMessage.User(`${systemPrompt}\n\n${userContent}`),
  ];
  const cts = new vscode.CancellationTokenSource();
  try {
    const response = await selected.sendRequest(messages, {}, cts.token);
    let result = "";
    for await (const chunk of response.text) {
      result += chunk;
    }
    const cleaned = cleanCommitMessage(result);
    if (!cleaned) {
      throw new Error("Built-in IDE AI returned an empty response.");
    }
    return cleaned;
  } finally {
    cts.dispose();
  }
}

function requestOpenAI(
  apiKey,
  model,
  userContent,
  systemPrompt = SYSTEM_PROMPT,
  maxTokens = 600,
) {
  return requestOpenAICompatible({
    baseUrl: "https://api.openai.com/v1/chat/completions",
    apiKey,
    model: model || "gpt-4o-mini",
    userContent,
    systemPrompt,
    maxTokens,
    providerName: "OpenAI",
  });
}

function sendGeminiRequest(
  apiKey,
  modelName,
  userContent,
  systemPrompt,
  generationConfig,
  timeoutMs = 45000,
) {
  return new Promise((resolve, reject) => {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const payload = JSON.stringify({
      systemInstruction: {
        parts: [{ text: systemPrompt }],
      },
      contents: [{ parts: [{ text: userContent }] }],
      generationConfig,
    });

    const req = https.request(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            const err = new Error(
              `Gemini API error (${res.statusCode}): ${body.slice(0, 300)}`,
            );
            err.statusCode = res.statusCode;
            return reject(err);
          }
          try {
            const json = JSON.parse(body);
            const candidate = json.candidates?.[0];
            const parts = candidate?.content?.parts || [];
            // Exclude reasoning/thought blocks so only the final response is returned
            const text = parts
              .filter((p) => !p.thought && typeof p.text === "string")
              .map((p) => p.text)
              .join("")
              .trim();
            if (!text) {
              const reason = candidate?.finishReason || "unknown";
              return reject(
                new Error(
                  `Gemini returned an empty response (finishReason: ${reason}).`,
                ),
              );
            }
            resolve(cleanCommitMessage(text));
          } catch (e) {
            reject(new Error(`Gemini: Failed to parse JSON response: ${e.message}`));
          }
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Gemini request timed out after ${Math.round(timeoutMs / 1000)}s.`));
    });

    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

async function requestGemini(
  apiKey,
  model,
  userContent,
  systemPrompt = SYSTEM_PROMPT,
  maxTokens = 600,
) {
  const modelName = model || "gemini-3.8-flash";
  // Give generous output headroom so reasoning/thinking tokens never starve the visible answer
  const effectiveMaxTokens = Math.max(maxTokens * 3, 2048);
  const generationConfig = {
    temperature: 0.2,
    maxOutputTokens: effectiveMaxTokens,
  };

  const usesGemini3Thinking = /^gemini-[3-9]/i.test(modelName);
  if (usesGemini3Thinking) {
    generationConfig.thinkingConfig = {
      thinkingLevel: maxTokens <= 800 ? "minimal" : "low",
    };
  }

  try {
    return await sendGeminiRequest(
      apiKey,
      modelName,
      userContent,
      systemPrompt,
      generationConfig,
    );
  } catch (err) {
    // If a custom/older Gemini model rejects thinkingConfig, retry cleanly without it
    if (usesGemini3Thinking && err.statusCode === 400) {
      const fallbackConfig = {
        temperature: 0.2,
        maxOutputTokens: effectiveMaxTokens,
      };
      return await sendGeminiRequest(
        apiKey,
        modelName,
        userContent,
        systemPrompt,
        fallbackConfig,
      );
    }
    throw err;
  }
}

async function executeAiCompletion(
  provider,
  apiKey,
  modelOverride,
  userContent,
  systemPrompt = SYSTEM_PROMPT,
  maxTokens = 600,
) {
  if (provider === "vscode-lm") {
    return await requestVsCodeLm(modelOverride, userContent, systemPrompt);
  }
  if (provider === "gemini") {
    return await requestGemini(
      apiKey,
      modelOverride,
      userContent,
      systemPrompt,
      maxTokens,
    );
  }
  if (provider === "claude") {
    return await requestClaude(
      apiKey,
      modelOverride,
      userContent,
      systemPrompt,
      maxTokens,
    );
  }
  if (provider === "deepseek") {
    return await requestOpenAICompatible({
      baseUrl: "https://api.deepseek.com/chat/completions",
      apiKey,
      model: modelOverride || "deepseek-chat",
      userContent,
      systemPrompt,
      maxTokens,
      providerName: "DeepSeek",
    });
  }
  if (provider === "groq") {
    return await requestOpenAICompatible({
      baseUrl: "https://api.groq.com/openai/v1/chat/completions",
      apiKey,
      model: modelOverride || "llama-3.3-70b-versatile",
      userContent,
      systemPrompt,
      maxTokens,
      providerName: "Groq",
    });
  }
  if (provider === "grok") {
    return await requestOpenAICompatible({
      baseUrl: "https://api.x.ai/v1/chat/completions",
      apiKey,
      model: modelOverride || "grok-4.20-0309-non-reasoning",
      userContent,
      systemPrompt,
      maxTokens,
      providerName: "Grok",
    });
  }
  if (provider === "openrouter") {
    return await requestOpenAICompatible({
      baseUrl: "https://openrouter.ai/api/v1/chat/completions",
      apiKey,
      model: modelOverride || "openai/gpt-4o-mini",
      userContent,
      systemPrompt,
      maxTokens,
      providerName: "OpenRouter",
      extraHeaders: {
        "HTTP-Referer": "https://github.com/Hessam-Mamagani/smart-commit-generator",
        "X-Title": "Smart Commit Generator AI",
      },
    });
  }
  if (provider === "ollama") {
    const endpoint = getSetting("ollamaEndpoint") || "http://localhost:11434";
    const baseUrl = endpoint.replace(/\/+$/, "") + "/v1/chat/completions";
    return await requestOpenAICompatible({
      baseUrl,
      apiKey: "",
      model: modelOverride || "llama3.2",
      userContent,
      systemPrompt,
      maxTokens,
      providerName: "Ollama",
    });
  }
  if (provider === "custom") {
    const rawEndpoint = getSetting("customBaseUrl");
    const baseUrl = normalizeCustomChatUrl(rawEndpoint);
    if (!baseUrl) {
      throw new Error(
        "Custom provider requires `smartCommit.customBaseUrl` to be configured.",
      );
    }
    return await requestOpenAICompatible({
      baseUrl,
      apiKey: apiKey === "custom-no-key" ? "" : apiKey,
      model: modelOverride || "gpt-4o-mini",
      userContent,
      systemPrompt,
      maxTokens,
      providerName: "Custom AI",
    });
  }
  return await requestOpenAI(
    apiKey,
    modelOverride,
    userContent,
    systemPrompt,
    maxTokens,
  );
}

async function migrateLegacyApiKey(provider) {
  const meta = SECRET_PROVIDERS[provider];
  if (!meta || !meta.legacySetting || !extensionSecrets) return null;

  const config = vscode.workspace.getConfiguration("smartCommit");
  const inspected = config.inspect(meta.legacySetting);
  const legacyKey = (
    inspected?.workspaceFolderValue ||
    inspected?.workspaceValue ||
    inspected?.globalValue ||
    ""
  ).trim();

  if (!legacyKey) return null;

  await extensionSecrets.store(meta.secretKey, legacyKey);

  // Clear plaintext key from settings.json after storing it safely in SecretStorage
  try {
    if (inspected?.globalValue) {
      await config.update(meta.legacySetting, undefined, vscode.ConfigurationTarget.Global);
    }
    if (inspected?.workspaceValue) {
      await config.update(meta.legacySetting, undefined, vscode.ConfigurationTarget.Workspace);
    }
  } catch (e) {}

  return legacyKey;
}

async function migrateAllLegacyApiKeys(silent = true) {
  if (!extensionSecrets || isMigratingLegacyKeys) return;
  isMigratingLegacyKeys = true;
  const migrated = [];
  try {
    for (const [provider, meta] of Object.entries(SECRET_PROVIDERS)) {
      if (!meta.legacySetting) continue;
      const key = await migrateLegacyApiKey(provider);
      if (key) migrated.push(meta.label);
    }
    if (!silent && migrated.length > 0) {
      vscode.window.showInformationMessage(
        `Smart Git: Migrated ${migrated.join(", ")} API key(s) from plaintext settings.json into VS Code encrypted Secret Storage.`,
      );
    }
  } finally {
    isMigratingLegacyKeys = false;
  }
}

async function getStoredApiKey(provider) {
  const meta = SECRET_PROVIDERS[provider];
  if (!meta) return "";
  if (extensionSecrets) {
    const stored = (await extensionSecrets.get(meta.secretKey)) || "";
    if (stored.trim()) return stored.trim();
    const migrated = await migrateLegacyApiKey(provider);
    if (migrated) return migrated;
  }
  if (meta.legacySetting) {
    return String(getSetting(meta.legacySetting) || "").trim();
  }
  return "";
}

async function storeApiKey(provider, apiKey) {
  const meta = SECRET_PROVIDERS[provider];
  if (!meta || !extensionSecrets) return;
  const cleaned = String(apiKey || "").trim();
  if (cleaned) {
    await extensionSecrets.store(meta.secretKey, cleaned);
  } else {
    await extensionSecrets.delete(meta.secretKey);
  }
}

const PROVIDER_DISPLAY_NAMES = {
  gemini: "Google Gemini",
  "vscode-lm": "Built-in IDE AI (Copilot)",
  groq: "Groq",
  ollama: "Ollama (Local)",
  claude: "Anthropic Claude",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  deepseek: "DeepSeek",
  grok: "Grok (xAI)",
  custom: "Custom Endpoint",
};

function getProviderDisplayName(provider) {
  return PROVIDER_DISPLAY_NAMES[provider] || provider || "AI";
}

function getSelectedModelForProvider(provider) {
  const p = provider || getSetting("provider") || "gemini";
  const configMap = getSetting("providerModels");
  if (
    configMap &&
    typeof configMap === "object" &&
    typeof configMap[p] === "string" &&
    configMap[p].trim()
  ) {
    return configMap[p].trim();
  }

  const stateMap = telemetryContext?.globalState?.get("smartCommit.providerModels");
  if (
    stateMap &&
    typeof stateMap === "object" &&
    typeof stateMap[p] === "string" &&
    stateMap[p].trim()
  ) {
    return stateMap[p].trim();
  }

  // Legacy single-model override applies only to the currently active provider
  const activeProvider = getSetting("provider") || "gemini";
  if (p === activeProvider) {
    const legacyModel = String(getSetting("model") || "").trim();
    if (legacyModel) return legacyModel;
  }

  return getDefaultModelForProvider(p);
}

async function saveSelectedModelForProvider(provider, modelId) {
  const p = provider || getSetting("provider") || "gemini";
  const cleaned = String(modelId || "").trim();
  const config = vscode.workspace.getConfiguration("smartCommit");

  const inspected = config.inspect("providerModels");
  const currentMap =
    inspected && inspected.globalValue && typeof inspected.globalValue === "object"
      ? { ...inspected.globalValue }
      : {
          ...(telemetryContext?.globalState?.get("smartCommit.providerModels") || {}),
        };

  if (cleaned) {
    currentMap[p] = cleaned;
  } else {
    delete currentMap[p];
  }

  try {
    await config.update("providerModels", currentMap, vscode.ConfigurationTarget.Global);
  } catch (e) {}

  try {
    await telemetryContext?.globalState?.update("smartCommit.providerModels", currentMap);
  } catch (e) {}

  // Clear legacy global single-model override so switching providers never leaks the wrong model
  try {
    const legacyInspected = config.inspect("model");
    if (legacyInspected?.globalValue) {
      await config.update("model", undefined, vscode.ConfigurationTarget.Global);
    }
  } catch (e) {}

  if (globalNotifyAllViews) {
    globalNotifyAllViews();
  }
}

async function fetchVsCodeLmModelsLive() {
  try {
    if (!vscode.lm || typeof vscode.lm.selectChatModels !== "function") {
      return [];
    }
    const models = await vscode.lm.selectChatModels({});
    if (!Array.isArray(models)) return [];
    return models.map((m) => ({
      id: m.id || m.family || m.name,
      label: m.name || m.id || m.family,
      description: [m.vendor, m.family].filter(Boolean).join(" • ") || "IDE Language Model",
      isLive: true,
    }));
  } catch (e) {
    return [];
  }
}

async function promptSelectModelForProvider(provider, { forceRefresh = false } = {}) {
  const p = provider || getSetting("provider") || "gemini";
  const providerLabel = getProviderDisplayName(p);
  const currentModel = getSelectedModelForProvider(p);

  const buildPickerItems = (liveModels = [], isLoading = false) => {
    const merged = mergeCuratedAndLiveModels(p, liveModels, currentModel);
    const items = [];

    if (p === "vscode-lm") {
      const isAuto = !currentModel;
      items.push({
        label: `${isAuto ? "$(check) " : "$(sparkle) "}Auto (Fastest Available IDE Model)`,
        description: isAuto ? "(Active)" : "Automatically picks the best fast IDE model",
        modelId: "",
        modelLabel: "Auto",
      });
    }

    const isLocalOrIde = p === "ollama" || p === "vscode-lm" || p === "custom";
    const primaryModels = isLocalOrIde
      ? merged.filter((m) => m.isLive || m.isActive)
      : merged.filter((m) => m.isCurated || m.isActive);
    const secondaryModels = isLocalOrIde
      ? merged.filter((m) => !m.isLive && !m.isActive)
      : merged.filter((m) => !m.isCurated && !m.isActive);

    const toQuickPickItem = (m) => ({
      label: `${m.isActive ? "$(check) " : "$(sparkle) "}${m.label}`,
      description: m.isActive ? `${m.id} • Active` : m.id,
      detail: m.description || undefined,
      modelId: m.id,
      modelLabel: m.label,
    });

    if (primaryModels.length > 0) {
      items.push({
        label: isLocalOrIde ? "Installed / Live Models" : "Recommended Models",
        kind: vscode.QuickPickItemKind.Separator,
      });
      primaryModels.forEach((m) => items.push(toQuickPickItem(m)));
    }

    if (secondaryModels.length > 0) {
      items.push({
        label: isLocalOrIde
          ? `Suggested Models (${secondaryModels.length})`
          : `More Live Models from ${providerLabel} (${secondaryModels.length})`,
        kind: vscode.QuickPickItemKind.Separator,
      });
      secondaryModels.forEach((m) => items.push(toQuickPickItem(m)));
    }

    items.push({
      label: "Actions",
      kind: vscode.QuickPickItemKind.Separator,
    });

    items.push({
      label: "$(edit) Enter custom model ID...",
      description: `Type any ${providerLabel} model ID`,
      isCustom: true,
    });

    if (!isLoading) {
      items.push({
        label: "$(refresh) Refresh live models from provider",
        description: `Query ${providerLabel} API for latest available models`,
        isRefresh: true,
      });
    }

    return items;
  };

  return await new Promise((resolve) => {
    const qp = vscode.window.createQuickPick();
    let settled = false;
    let disposed = false;

    const finish = (val) => {
      if (settled) return;
      settled = true;
      disposed = true;
      qp.dispose();
      resolve(val);
    };

    qp.title = `Smart Git: Select Model for ${providerLabel}`;
    qp.placeholder = currentModel
      ? `Current model: ${currentModel} — Pick a model or type to filter...`
      : `Pick a model for ${providerLabel} or type to filter...`;
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.busy = true;
    qp.items = buildPickerItems([], true);
    qp.show();

    // Fetch live models in background so picker opens instantaneously with zero lag
    (async () => {
      let liveModels = [];
      try {
        if (p === "vscode-lm") {
          liveModels = await fetchVsCodeLmModelsLive();
        } else {
          const apiKey = SECRET_PROVIDERS[p] ? await getStoredApiKey(p) : "";
          liveModels = await fetchLiveModelsForProvider(p, {
            apiKey,
            ollamaEndpoint: getSetting("ollamaEndpoint") || "http://localhost:11434",
            customBaseUrl: getSetting("customBaseUrl") || "",
            forceRefresh,
          });
        }
      } catch (e) {
        liveModels = [];
      }

      if (!disposed) {
        qp.busy = false;
        qp.items = buildPickerItems(liveModels, false);
        qp.placeholder =
          liveModels.length > 0
            ? `Loaded ${liveModels.length} live model(s) • Active: ${currentModel || "Auto"}`
            : `Active: ${currentModel || "Auto"} — Pick a model or enter a custom model ID`;
      }
    })();

    qp.onDidAccept(async () => {
      const picked = qp.selectedItems[0];
      if (!picked) return;

      if (picked.isRefresh) {
        clearLiveModelCache(p);
        finish("__refresh__");
        return;
      }

      if (picked.isCustom) {
        disposed = true;
        qp.hide();
        const entered = await vscode.window.showInputBox({
          title: `Smart Git: Custom Model ID for ${providerLabel}`,
          prompt: `Enter the exact model ID supported by ${providerLabel} (will be remembered for ${providerLabel})`,
          value: currentModel || "",
          placeHolder:
            p === "openai"
              ? "e.g. gpt-4.1, gpt-4.1-mini, o4-mini"
              : p === "gemini"
                ? "e.g. gemini-3.8-flash, gemini-4-argon"
                : p === "claude"
                  ? "e.g. claude-sonnet-5-5, claude-haiku-5-5"
                  : p === "ollama"
                    ? "e.g. qwen2.5-coder:7b, llama3.2"
                    : "e.g. model-name",
          ignoreFocusOut: true,
        });
        if (entered === undefined) {
          finish(null);
          return;
        }
        const trimmed = entered.trim();
        if (!trimmed && p !== "vscode-lm") {
          finish(null);
          return;
        }
        await saveSelectedModelForProvider(p, trimmed);
        sendTelemetryEvent("feature_used", { feature: "select_model", provider: p });
        vscode.window.showInformationMessage(
          `Smart Git: Saved "${trimmed || "Auto"}" as your ${providerLabel} model.`,
        );
        finish(trimmed);
        return;
      }

      await saveSelectedModelForProvider(p, picked.modelId);
      sendTelemetryEvent("feature_used", { feature: "select_model", provider: p });
      vscode.window.showInformationMessage(
        `Smart Git: ${providerLabel} model set to "${picked.modelLabel || picked.modelId || "Auto"}" (remembered).`,
      );
      finish(picked.modelId);
    });

    qp.onDidHide(() => {
      if (!settled) {
        finish(null);
      }
    });
  }).then((res) => {
    if (res === "__refresh__") {
      return promptSelectModelForProvider(p, { forceRefresh: true });
    }
    return res;
  });
}

async function resolveProviderContext() {
  let provider = getSetting("provider") || "gemini";
  const modelOverride = getSelectedModelForProvider(provider);

  if (provider === "ollama") {
    return { provider, apiKey: "local-ollama", modelOverride };
  }

  if (provider === "vscode-lm") {
    return { provider, apiKey: "vscode-lm", modelOverride };
  }

  if (provider === "custom") {
    let customUrl = String(getSetting("customBaseUrl") || "").trim();
    if (!customUrl) {
      const enteredUrl = await vscode.window.showInputBox({
        title: "Smart Git: Custom OpenAI-Compatible Endpoint",
        prompt: "Enter your endpoint base URL (e.g. http://localhost:1234/v1)",
        ignoreFocusOut: true,
      });
      if (!enteredUrl || !enteredUrl.trim()) return null;
      customUrl = enteredUrl.trim();
      await vscode.workspace
        .getConfiguration("smartCommit")
        .update("customBaseUrl", customUrl, vscode.ConfigurationTarget.Global);
    }
    const storedCustomKey = await getStoredApiKey("custom");
    return {
      provider,
      apiKey: storedCustomKey || "custom-no-key",
      modelOverride,
    };
  }

  const meta = SECRET_PROVIDERS[provider] || SECRET_PROVIDERS.openai;
  let apiKey = await getStoredApiKey(provider);

  if (!apiKey) {
    const canUseBuiltInLm = await hasBuiltInVsCodeLm();
    const getKeyAction = meta.isFreeTier ? "Get Free API Key" : "Get API Key";
    const buttons = [];
    if (canUseBuiltInLm) {
      buttons.push("Use Built-in IDE AI (No Key)");
    }
    buttons.push("Enter API Key");
    if (meta.keyUrl) {
      buttons.push(getKeyAction);
    }
    buttons.push("Switch Provider");

    const choice = await vscode.window.showWarningMessage(
      `Smart Git: No API key configured for "${meta.label}". Keys are stored securely in VS Code encrypted Secret Storage.`,
      ...buttons,
    );

    if (choice === "Use Built-in IDE AI (No Key)") {
      await vscode.workspace
        .getConfiguration("smartCommit")
        .update("provider", "vscode-lm", vscode.ConfigurationTarget.Global);
      if (globalNotifyAllViews) globalNotifyAllViews();
      return {
        provider: "vscode-lm",
        apiKey: "vscode-lm",
        modelOverride: getSelectedModelForProvider("vscode-lm"),
      };
    }

    if (choice === getKeyAction && meta.keyUrl) {
      await vscode.env.openExternal(vscode.Uri.parse(meta.keyUrl));
      const entered = await vscode.window.showInputBox({
        title: `Smart Git: Save ${meta.label} API Key (Encrypted)`,
        prompt: `Paste your ${meta.label} API Key (saved securely in VS Code Secret Storage)`,
        password: true,
        ignoreFocusOut: true,
      });
      if (entered && entered.trim()) {
        apiKey = entered.trim();
        await storeApiKey(provider, apiKey);
        vscode.window.showInformationMessage(
          `Smart Git: ${meta.label} API Key saved securely!`,
        );
        return { provider, apiKey, modelOverride };
      }
      return null;
    }

    if (choice === "Enter API Key") {
      const entered = await vscode.window.showInputBox({
        title: `Smart Git: Save ${meta.label} API Key (Encrypted)`,
        prompt: `Paste your ${meta.label} API Key (saved securely in VS Code Secret Storage)`,
        password: true,
        ignoreFocusOut: true,
      });
      if (entered && entered.trim()) {
        apiKey = entered.trim();
        await storeApiKey(provider, apiKey);
        vscode.window.showInformationMessage(
          `Smart Git: ${meta.label} API Key saved securely!`,
        );
        return { provider, apiKey, modelOverride };
      }
      return null;
    }

    if (choice === "Switch Provider") {
      await vscode.commands.executeCommand("smartCommit.selectProvider");
      return null;
    }

    return null;
  }

  return { provider, apiKey, modelOverride };
}

async function buildSmartWorkingDiff(cwd, autoStage = false) {
  const excludePatterns = getExcludePatterns();

  let smartDiff = await collectSmartDiff({
    cwd,
    mode: "staged",
    runGit,
    excludePatterns,
  });

  if (!smartDiff && autoStage) {
    await runGit(["add", "-A"], cwd);
    smartDiff = await collectSmartDiff({
      cwd,
      mode: "staged",
      runGit,
      excludePatterns,
    });
  }

  if (smartDiff) {
    return smartDiff;
  }

  const unstagedDiff = await collectSmartDiff({
    cwd,
    mode: "unstaged",
    runGit,
    excludePatterns,
  });
  if (unstagedDiff) {
    return unstagedDiff;
  }

  return await collectUntrackedSmartDiff({
    cwd,
    runGit,
    excludePatterns,
  });
}

async function prepareAiDiffContext(smartDiff, ctx, progress = null) {
  if (!smartDiff) return { diffText: "", usedMultiPass: false };

  const singlePassBudget = getProviderPromptBudget(ctx.provider);
  if (
    smartDiff.excludedOnly ||
    !smartDiff.activeFiles ||
    smartDiff.activeFiles.length === 0 ||
    smartDiff.totalChars <= singlePassBudget
  ) {
    return {
      diffText: buildFairBudgetDiff(smartDiff, singlePassBudget),
      usedMultiPass: false,
    };
  }

  const chunkBudget = Math.max(12000, Math.floor(singlePassBudget * 0.72));
  const chunks = buildDiffChunks(smartDiff, chunkBudget, 6);
  if (chunks.length <= 1) {
    return {
      diffText: buildFairBudgetDiff(smartDiff, singlePassBudget),
      usedMultiPass: false,
    };
  }

  try {
    const chunkSummaries = new Array(chunks.length);
    let completed = 0;
    const concurrency = ctx.provider === "ollama" ? 1 : 2;
    let nextIndex = 0;

    const worker = async () => {
      while (nextIndex < chunks.length) {
        const idx = nextIndex++;
        const chunk = chunks[idx];
        if (progress) {
          progress.report({
            message: `Analyzing large diff (part ${idx + 1}/${chunks.length})...`,
          });
        }
        const chunkPrompt = `Batch ${idx + 1} of ${chunks.length} — Files in this batch: ${chunk.files.join(", ")}\n\n${chunk.content}`;
        const summary = await executeAiCompletion(
          ctx.provider,
          ctx.apiKey,
          ctx.modelOverride,
          chunkPrompt,
          CHUNK_SUMMARY_SYSTEM_PROMPT,
          500,
        );
        chunkSummaries[idx] = `### Batch ${idx + 1}/${chunks.length} (${chunk.files.join(", ")})\n${summary}`;
        completed++;
        if (progress && completed < chunks.length) {
          progress.report({
            message: `Analyzed ${completed}/${chunks.length} diff batches...`,
          });
        }
      }
    };

    const workers = [];
    for (let w = 0; w < Math.min(concurrency, chunks.length); w++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    if (progress) {
      progress.report({ message: "Synthesizing final result..." });
    }

    const header = buildSmartHeader(smartDiff);
    const synthesized = `${header}\n\nMULTI-PASS COMPLETE DIFF ANALYSIS (all ${smartDiff.activeFiles.length} changed files analyzed across ${chunks.length} batches):\n\n${chunkSummaries.join("\n\n")}`;
    return { diffText: synthesized, usedMultiPass: true };
  } catch (e) {
    // Graceful fallback (e.g., free-tier rate limit on chunking): still cover all files via fair budget
    return {
      diffText: buildFairBudgetDiff(smartDiff, singlePassBudget),
      usedMultiPass: false,
    };
  }
}

function inspectDiffPreFlight(diffText, branchName = "") {
  const warnings = [];
  const lines = (diffText || "").split("\n");

  let currentFile = "unknown";
  for (const line of lines) {
    if (line.length > 2000) continue;
    if (line.startsWith("+++ b/")) {
      currentFile = line.replace("+++ b/", "").trim();
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      const addedCode = line.substring(1);

      // Skip comments
      if (/^\s*(?:\/\/|\/\*|\*|#|<!--|%|--)/.test(addedCode)) continue;

      // Skip self-referential pre-flight checker definitions or test files
      if (
        addedCode.includes("inspectDiffPreFlight") ||
        addedCode.includes("DEBUG_DETECTORS") ||
        addedCode.includes("isDebugCall") ||
        currentFile.includes("test")
      ) {
        continue;
      }

      // Strip string literals and regex literals so pattern definitions or quotes don't trigger false positives
      const sanitizedCode = addedCode
        .replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '""')
        .replace(/\/(?:\\.|[^\/\\\r\n])+\/[gimsuy]*/g, '""');

      const isDebugCall =
        /\bconsole\.(?:log|debug|warn|error)\s*\(|\bdebugger\s*(?:;|$)|(?<![\w$])print\s*\(|(?<![\w$])dd\s*\(|(?<![\w$])var_dump\s*\(/i.test(
          sanitizedCode,
        );

      if (isDebugCall) {
        warnings.push({
          type: "debug_artifact",
          file: currentFile,
          line: addedCode.trim().slice(0, 80),
        });
      }
    }
  }

  let ticketId = null;
  if (branchName) {
    const match = branchName.match(
      /([A-Z]{2,10}-\d+|#\d+|\b(?:issue|bug|feat)-(\d+))/i,
    );
    if (match) {
      ticketId = match[1].toUpperCase();
    }
  }

  return {
    warnings,
    hasDebugArtifacts: warnings.length > 0,
    ticketId,
  };
}

async function generateCommitMessage(repo, autoStage = false, progress = null) {
  const cwd = repo.rootUri.fsPath;
  const ctx = await resolveProviderContext();
  if (!ctx) return null;

  const smartDiff = await buildSmartWorkingDiff(cwd, autoStage);
  if (!smartDiff) {
    vscode.window.showInformationMessage(
      "Smart Commit: No changes detected to commit.",
    );
    return null;
  }

  let currentBranch = "";
  try {
    currentBranch = (
      await runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd)
    ).trim();
  } catch (e) {}

  const preFlight = inspectDiffPreFlight(
    smartDiff.rawCodeDiffForScan,
    currentBranch,
  );

  const { diffText } = await prepareAiDiffContext(smartDiff, ctx, progress);

  let ticketInstruction = "";
  if (preFlight.ticketId) {
    ticketInstruction = `Branch issue ticket detected: "${preFlight.ticketId}". Include this ticket ID in the commit scope or header (e.g. "<type>(${preFlight.ticketId}): <summary>").\n\n`;
  }

  const userPrompt = `Analyze this git diff and produce the commit message:\n${ticketInstruction}${diffText}`;
  const commitMsg = await executeAiCompletion(
    ctx.provider,
    ctx.apiKey,
    ctx.modelOverride,
    userPrompt,
    buildCommitSystemPrompt(),
    600,
  );

  if (preFlight.hasDebugArtifacts) {
    vscode.window.showWarningMessage(
      `Smart Git: Pre-flight check detected ${preFlight.warnings.length} debug artifact(s) (e.g. ${preFlight.warnings[0].line} in ${preFlight.warnings[0].file}).`,
    );
  }

  return commitMsg;
}

async function getBranches(cwd, currentBranch) {
  try {
    const output = await runGit(["branch", "-a"], cwd);
    const lines = output.split("\n");
    const branches = new Set();

    for (const line of lines) {
      let b = line.trim();
      if (!b || b.startsWith("*")) continue;
      if (b.includes("->")) continue;
      if (b.startsWith("remotes/")) {
        b = b.replace(/^remotes\//, "");
      }
      if (b && b !== currentBranch && b !== `origin/${currentBranch}`) {
        branches.add(b);
      }
    }

    return Array.from(branches).sort((a, b) => {
      const aRemote = a.startsWith("origin/");
      const bRemote = b.startsWith("origin/");
      if (!aRemote && bRemote) return -1;
      if (aRemote && !bRemote) return 1;
      return a.localeCompare(b);
    });
  } catch (e) {
    return [];
  }
}

async function checkMergeConflicts(cwd, currentBranch, targetBranch) {
  let mergeBase = "";
  try {
    mergeBase = (
      await runGit(["merge-base", "HEAD", targetBranch], cwd)
    ).trim();
  } catch (e) {
    return {
      hasConflicts: false,
      mergeBase: "",
      output: "No common ancestor.",
    };
  }

  let mergeTreeOutput = "";
  try {
    mergeTreeOutput = await runGit(
      ["merge-tree", mergeBase, "HEAD", targetBranch],
      cwd,
    );
  } catch (e) {
    mergeTreeOutput = e.message || "";
  }

  const hasConflictMarkers =
    mergeTreeOutput.includes("<<<<<<<") ||
    mergeTreeOutput.includes("changed in both") ||
    mergeTreeOutput.includes("conflict");

  return {
    hasConflicts: hasConflictMarkers,
    mergeBase,
    output: mergeTreeOutput,
  };
}

function scanDiffForSecurityIssues(diffText) {
  if (!diffText) return [];
  const issues = [];
  const lines = diffText.split("\n");

  const secretPatterns = [
    { name: "OpenAI Secret Key", regex: /sk-[a-zA-Z0-9]{20,}/ },
    { name: "Google / Gemini API Key", regex: /AIza[0-9A-Za-z\-_]{35}/ },
    { name: "AWS Access Key ID", regex: /AKIA[0-9A-Z]{16}/ },
    {
      name: "GitHub Personal Access Token",
      regex: /(?:ghp_[a-zA-Z0-9]{36}|github_pat_[a-zA-Z0-9_]{22,})/,
    },
    {
      name: "Private Encryption Key",
      regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    },
    {
      name: "Hardcoded Secret / Token Assignment",
      regex:
        /(?:api[_-]?key|secret|password|auth[_-]?token)\s*[:=]\s*['"][a-zA-Z0-9_\-\.]{8,}['"]/i,
    },
  ];

  let currentFile = "";
  for (const line of lines) {
    if (line.length > 2000) continue;
    if (line.startsWith("+++ b/")) {
      currentFile = line.replace("+++ b/", "").trim();
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      const addedContent = line.slice(1);
      if (
        addedContent.includes("your-api-key") ||
        addedContent.includes("sk-placeholder") ||
        addedContent.includes("EXAMPLE")
      ) {
        continue;
      }
      for (const pattern of secretPatterns) {
        if (pattern.regex.test(addedContent)) {
          issues.push({
            type: pattern.name,
            file: currentFile || "unknown file",
          });
          break;
        }
      }
    }
  }

  return issues;
}

function getLargeFileWarningBytes() {
  const raw = getSetting("largeFileWarningMb");
  const mb = raw === "" || raw === undefined || raw === null ? 2 : Number(raw);
  if (!Number.isFinite(mb) || mb <= 0) return 0;
  return Math.round(mb * 1024 * 1024);
}

function getAllowedHygieneKey(cwd) {
  return `smartCommit.allowedHygiene:${String(cwd || "").toLowerCase()}`;
}

function getAllowedHygienePaths(cwd) {
  try {
    const stored = telemetryContext?.workspaceState?.get(getAllowedHygieneKey(cwd));
    return Array.isArray(stored) ? stored : [];
  } catch (e) {
    return [];
  }
}

async function allowHygienePaths(cwd, relPaths) {
  try {
    if (!telemetryContext?.workspaceState) return;
    const existing = new Set(getAllowedHygienePaths(cwd));
    for (const p of relPaths || []) {
      if (p) existing.add(String(p).replace(/\\/g, "/"));
    }
    await telemetryContext.workspaceState.update(
      getAllowedHygieneKey(cwd),
      Array.from(existing),
    );
  } catch (e) {}
}

async function getWorkingTreeStatusFiles(cwd) {
  const stat = await runGit(["status", "--porcelain=v1", "-u"], cwd);
  const lines = stat.split(/\r?\n/).filter((l) => l.length >= 4);
  const files = [];

  for (const l of lines) {
    const x = l[0];
    const y = l[1];
    let relPath = l.substring(3).trim();
    if (relPath.includes(" -> ")) {
      relPath = relPath.split(" -> ")[1];
    }
    if (relPath.startsWith('"') && relPath.endsWith('"')) {
      relPath = relPath.slice(1, -1);
    }
    relPath = relPath.replace(/\\/g, "/");
    if (!relPath) continue;

    let status = "M";
    let isStaged = false;
    if (x === "?" || y === "?") {
      status = "U";
      isStaged = false;
    } else if (x === "A" || y === "A") {
      status = "A";
      isStaged = x === "A";
    } else if (x === "D" || y === "D") {
      status = "D";
      isStaged = x === "D";
    } else if (x === "R" || y === "R") {
      status = "R";
      isStaged = true;
    } else {
      status = "M";
      isStaged = x !== " ";
    }

    const fileName = path.basename(relPath);
    const dirName = path.dirname(relPath);
    files.push({
      fileName,
      dirName: dirName === "." ? "" : dirName,
      relPath,
      path: relPath,
      status,
      isStaged,
    });
  }

  return files;
}

async function applyGitignoreAndUntrack(cwd, patterns, affectedRelPaths = []) {
  const result = addEntriesToGitignore(cwd, patterns);
  await untrackIgnoredPaths(cwd, [...patterns, ...affectedRelPaths], runGit);
  if (globalNotifyAllViews) {
    globalNotifyAllViews();
  }
  sendTelemetryEvent("feature_used", { feature: "add_to_gitignore" });
  return result;
}

async function showGitignoreSuccessToast(result, patternsUsed) {
  const label =
    result.added.length > 0
      ? `Added ${result.added.join(", ")} to .gitignore (kept safely on disk).`
      : `${patternsUsed.join(", ")} already in .gitignore (removed from Git index).`;
  const openChoice = await vscode.window.showInformationMessage(
    `Smart Git: ${label}`,
    "Open .gitignore",
  );
  if (openChoice === "Open .gitignore" && fs.existsSync(result.gitignorePath)) {
    const doc = await vscode.workspace.openTextDocument(result.gitignorePath);
    await vscode.window.showTextDocument(doc, { preview: false });
  }
}

async function promptAddToGitignore(cwd, relPath, isDirectory = false) {
  const options = buildIgnoreOptionsForPath(relPath, isDirectory);
  if (options.length === 0) return false;

  const iconByKind = {
    file: "$(file)",
    folder: "$(folder)",
    basename: "$(globe)",
    extension: "$(symbol-file)",
  };

  const items = options.map((opt) => ({
    label: `${iconByKind[opt.kind] || "$(eye-closed)"} ${opt.label}`,
    description: opt.pattern,
    detail: opt.description,
    pattern: opt.pattern,
  }));

  items.push({
    label: "$(edit) Custom .gitignore pattern...",
    description: "Type a custom path or glob rule",
    detail: "Example: Test/**, *.local.json, logs/",
    isCustom: true,
  });

  const picked = await vscode.window.showQuickPick(items, {
    title: "Smart Git: Add to .gitignore",
    placeHolder: `Choose how to ignore "${relPath}" (file stays safely on disk)`,
  });
  if (!picked) return false;

  let chosenPattern = picked.pattern;
  if (picked.isCustom) {
    const entered = await vscode.window.showInputBox({
      title: "Smart Git: Custom .gitignore Pattern",
      prompt: "Enter the file, folder, or glob pattern to add to .gitignore",
      value: isDirectory ? `${relPath.replace(/\/+$/, "")}/` : relPath,
      ignoreFocusOut: true,
      validateInput: (v) => (!v || !v.trim() ? "Pattern cannot be empty" : null),
    });
    if (!entered || !entered.trim()) return false;
    chosenPattern = entered.trim();
  }

  const result = await applyGitignoreAndUntrack(cwd, [chosenPattern], [relPath]);
  showGitignoreSuccessToast(result, [chosenPattern]);
  return true;
}

async function runInteractiveRiskyFilesReview(cwd, findings) {
  if (!findings || findings.length === 0) {
    vscode.window.showInformationMessage(
      "Smart Git Safety Guard: All pending files look clean and safe to commit.",
    );
    return { ignoredCount: 0, allowedCount: 0, cancelled: false };
  }

  const pickItems = findings.map((f) => ({
    label: `${f.severity === "critical" ? "$(error)" : "$(warning)"} ${f.path}`,
    description: `${f.badge} — ${f.reason}`,
    detail: `Adds "${f.suggestedRule}" to .gitignore${f.status !== "U" ? " and removes from Git index (kept on disk)" : ""}`,
    picked: true,
    finding: f,
  }));

  const selected = await vscode.window.showQuickPick(pickItems, {
    canPickMany: true,
    title: "Smart Git Safety Guard: Review Risky / Ignorable Files",
    placeHolder: "Checked files will be added to .gitignore & unstaged. Uncheck files you intend to keep in Git.",
    ignoreFocusOut: true,
  });

  if (selected === undefined) {
    return { ignoredCount: 0, allowedCount: 0, cancelled: true };
  }

  const selectedSet = new Set(selected.map((s) => s.finding.path));
  const toIgnore = selected.map((s) => s.finding);
  const unchecked = findings.filter((f) => !selectedSet.has(f.path));

  let ignoredCount = 0;
  if (toIgnore.length > 0) {
    const patterns = Array.from(new Set(toIgnore.map((f) => f.suggestedRule)));
    const relPaths = toIgnore.map((f) => f.path);
    const result = await applyGitignoreAndUntrack(cwd, patterns, relPaths);
    ignoredCount = toIgnore.length;
    showGitignoreSuccessToast(result, patterns);
  }

  let allowedCount = 0;
  if (unchecked.length > 0) {
    const nonCriticalUnchecked = unchecked.filter((f) => f.severity !== "critical");
    if (nonCriticalUnchecked.length > 0) {
      const remember = await vscode.window.showInformationMessage(
        `Smart Git: Keep ${nonCriticalUnchecked.length} unchecked file(s) in Git without future warnings in this workspace?`,
        "Remember Choice",
        "Ask Next Time",
      );
      if (remember === "Remember Choice") {
        await allowHygienePaths(
          cwd,
          nonCriticalUnchecked.map((f) => f.path),
        );
        allowedCount = nonCriticalUnchecked.length;
        if (globalNotifyAllViews) globalNotifyAllViews();
      }
    }
  }

  return { ignoredCount, allowedCount, cancelled: false };
}

async function runPreCommitSafetyGuard(cwd, { willAutoStage = false } = {}) {
  if (getSetting("preCommitGuard") === false) {
    return "proceed";
  }

  let workingFiles = [];
  try {
    workingFiles = await getWorkingTreeStatusFiles(cwd);
  } catch (e) {
    return "proceed";
  }

  const targetFiles = willAutoStage
    ? workingFiles
    : workingFiles.filter((f) => f.isStaged);

  if (targetFiles.length === 0) {
    return "proceed";
  }

  const findings = analyzeFilesForGitHygiene(cwd, targetFiles, {
    largeFileThresholdBytes: getLargeFileWarningBytes(),
    allowedPaths: getAllowedHygienePaths(cwd),
  });

  // Also scan safe code diff (including untracked files when auto-staging) for leaked API keys / private keys
  let secretIssues = [];
  try {
    const diffMode = willAutoStage ? "unstaged" : "staged";
    const smartDiff = await collectSmartDiff({
      cwd,
      mode: diffMode,
      runGit,
      excludePatterns: getExcludePatterns(),
    });
    if (smartDiff && smartDiff.rawCodeDiffForScan) {
      secretIssues = secretIssues.concat(
        scanDiffForSecurityIssues(smartDiff.rawCodeDiffForScan),
      );
    }
    if (willAutoStage) {
      const untrackedDiff = await collectUntrackedSmartDiff({
        cwd,
        runGit,
        excludePatterns: getExcludePatterns(),
      });
      if (untrackedDiff && untrackedDiff.rawCodeDiffForScan) {
        secretIssues = secretIssues.concat(
          scanDiffForSecurityIssues(untrackedDiff.rawCodeDiffForScan),
        );
      }
    }
  } catch (e) {}

  if (findings.length === 0 && secretIssues.length === 0) {
    return "proceed";
  }

  const detailLines = [];
  for (const s of secretIssues.slice(0, 4)) {
    detailLines.push(`• [SECRET] ${s.type} detected in ${s.file}`);
  }
  for (const f of findings.slice(0, 6)) {
    detailLines.push(`• [${f.badge}] ${f.path} — ${f.reason}`);
  }
  const hiddenCount =
    Math.max(0, secretIssues.length - 4) + Math.max(0, findings.length - 6);
  if (hiddenCount > 0) {
    detailLines.push(`• ...and ${hiddenCount} more flagged item(s)`);
  }

  const hasSecrets = secretIssues.length > 0;
  const hasFiles = findings.length > 0;

  if (hasSecrets && !hasFiles) {
    const choice = await vscode.window.showWarningMessage(
      "Smart Git Safety Guard: Potential secret detected in code diff!",
      {
        modal: true,
        detail: `${detailLines.join("\n")}\n\nCommitting hardcoded secrets exposes them permanently in Git history.`,
      },
      "Commit Anyway (Risky)",
    );
    return choice === "Commit Anyway (Risky)" ? "proceed" : "cancelled";
  }

  if (hasSecrets && hasFiles) {
    const choice = await vscode.window.showWarningMessage(
      "Smart Git Safety Guard: Secrets & risky files detected before commit!",
      {
        modal: true,
        detail: `${detailLines.join("\n")}\n\nRecommended: ignore the flagged files and remove hardcoded secrets from code before committing.`,
      },
      "Ignore Risky Files & Cancel Commit",
      "Commit Anyway (Risky)",
    );
    if (choice === "Ignore Risky Files & Cancel Commit") {
      const patterns = Array.from(new Set(findings.map((f) => f.suggestedRule)));
      const result = await applyGitignoreAndUntrack(
        cwd,
        patterns,
        findings.map((f) => f.path),
      );
      showGitignoreSuccessToast(result, patterns);
      return "cancelled";
    }
    return choice === "Commit Anyway (Risky)" ? "proceed" : "cancelled";
  }

  // Risky files only (secrets in code = 0)
  const choice = await vscode.window.showWarningMessage(
    `Smart Git Safety Guard: ${findings.length} file${findings.length === 1 ? "" : "s"} may not belong in Git`,
    {
      modal: true,
      detail: `${detailLines.join("\n")}\n\nAdding them to .gitignore keeps the files safely on disk while preventing repo bloat or accidental leaks.`,
    },
    "Add to .gitignore & Continue",
    "Choose Per File...",
    "Commit Anyway",
  );

  if (!choice) return "cancelled";

  if (choice === "Commit Anyway") {
    return "proceed";
  }

  if (choice === "Add to .gitignore & Continue") {
    const patterns = Array.from(new Set(findings.map((f) => f.suggestedRule)));
    await applyGitignoreAndUntrack(
      cwd,
      patterns,
      findings.map((f) => f.path),
    );
  } else if (choice === "Choose Per File...") {
    const review = await runInteractiveRiskyFilesReview(cwd, findings);
    if (review.cancelled) return "cancelled";
  }

  // Verify remaining changes still exist after ignoring flagged files
  const remainingFiles = await getWorkingTreeStatusFiles(cwd);
  const remainingTarget = willAutoStage
    ? remainingFiles
    : remainingFiles.filter((f) => f.isStaged);

  if (remainingTarget.length === 0) {
    vscode.window.showInformationMessage(
      "Smart Git: Flagged files were added to .gitignore (kept safely on disk). No other changes left to commit.",
    );
    return "cancelled";
  }

  return "proceed";
}

function getPackageJsonInfo(cwd) {
  const pkgPath = path.join(cwd, "package.json");
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const raw = fs.readFileSync(pkgPath, "utf8");
    const pkg = JSON.parse(raw);
    return { pkgPath, version: pkg.version || "1.0.0", pkg };
  } catch (e) {
    return null;
  }
}

function calculateNextVersions(currentVersion, commitLog = "") {
  const parts = currentVersion.split(".").map((n) => parseInt(n, 10) || 0);
  while (parts.length < 3) parts.push(0);

  const [major, minor, patch] = parts;

  let recommendedType = "patch";
  if (commitLog.includes("BREAKING CHANGE") || /^[a-z]+!:/m.test(commitLog)) {
    recommendedType = "major";
  } else if (/^feat(?:\([^\)]+\))?:/m.test(commitLog)) {
    recommendedType = "minor";
  }

  const patchVersion = `${major}.${minor}.${patch + 1}`;
  const minorVersion = `${major}.${minor + 1}.0`;
  const majorVersion = `${major + 1}.0.0`;

  let recommendedVersion = patchVersion;
  if (recommendedType === "major") recommendedVersion = majorVersion;
  else if (recommendedType === "minor") recommendedVersion = minorVersion;

  return {
    currentVersion,
    recommendedType,
    recommendedVersion,
    patchVersion,
    minorVersion,
    majorVersion,
  };
}

async function applyVersionBump(pkgInfo, newVersion, cwd) {
  try {
    pkgInfo.pkg.version = newVersion;
    const jsonStr = JSON.stringify(pkgInfo.pkg, null, 2) + "\n";
    fs.writeFileSync(pkgInfo.pkgPath, jsonStr, "utf8");
    // Automatically update CHANGELOG.md with recent commits
    try {
      const changelogPath = path.join(cwd, "CHANGELOG.md");
      if (fs.existsSync(changelogPath)) {
        let changelog = fs.readFileSync(changelogPath, "utf8");
        const today = new Date().toISOString().split("T")[0];

        let commitLines = [];
        try {
          const logRaw = await runGit(
            ["log", "-n", "8", "--pretty=format:%s"],
            cwd,
          );
          commitLines = logRaw
            .split("\n")
            .map((s) => s.trim())
            .filter(
              (s) =>
                s &&
                !s.startsWith("chore(release):") &&
                !s.startsWith("Merge "),
            );
        } catch (e) {}

        const bulletPoints =
          commitLines.length > 0
            ? commitLines.map((s) => `- ${s}`).join("\n")
            : "- Performance enhancements and minor bug fixes.";

        const newEntry = `## [${newVersion}] - ${today}\n\n### Added & Improved\n${bulletPoints}\n\n---\n\n`;

        const firstVersionIndex = changelog.search(/##\s+\[/);
        if (firstVersionIndex !== -1) {
          changelog =
            changelog.slice(0, firstVersionIndex) +
            newEntry +
            changelog.slice(firstVersionIndex);
          fs.writeFileSync(changelogPath, changelog, "utf8");
          await runGit(["add", "CHANGELOG.md"], cwd);
        }
      }
    } catch (e) {}

    await runGit(["add", "package.json"], cwd);
    await runGit(
      ["commit", "-m", `chore(release): bump version to ${newVersion}`],
      cwd,
    );
    return true;
  } catch (e) {
    return false;
  }
}

async function promptVersionSelection(versionPlan) {
  const choice = await vscode.window.showQuickPick(
    [
      {
        label: `$(tag) Patch: v${versionPlan.patchVersion}`,
        description:
          versionPlan.recommendedType === "patch"
            ? "(Recommended) Bug fixes & minor updates"
            : "Bug fixes & minor updates",
        version: versionPlan.patchVersion,
      },
      {
        label: `$(tag) Minor: v${versionPlan.minorVersion}`,
        description:
          versionPlan.recommendedType === "minor"
            ? "(Recommended) New features & functionality"
            : "New features & functionality",
        version: versionPlan.minorVersion,
      },
      {
        label: `$(tag) Major: v${versionPlan.majorVersion}`,
        description:
          versionPlan.recommendedType === "major"
            ? "(Recommended) Breaking changes"
            : "Breaking changes",
        version: versionPlan.majorVersion,
      },
      {
        label: `$(history) Keep Current: v${versionPlan.currentVersion}`,
        description: "Push without modifying version",
        version: null,
      },
    ],
    {
      title: "Smart Git: Select Release Version",
      placeHolder: `Current version is v${versionPlan.currentVersion}. Choose version for this release:`,
    },
  );

  return choice ? choice.version : undefined;
}

async function executeBranchSyncAndPush(
  cwd,
  currentBranch,
  targetBranch,
  targetVersion = null,
) {
  try {
    const status = (await runGit(["status", "--short"], cwd)).trim();
    if (status) {
      vscode.window.showWarningMessage(
        "Smart Git: Please commit or stash your working tree changes before syncing branches.",
      );
      return false;
    }
  } catch (e) {
    return false;
  }

  let success = false;
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: targetVersion
        ? `Smart Git: Releasing v${targetVersion} to "${targetBranch}" & pushing...`
        : `Smart Git: Merging "${currentBranch}" into "${targetBranch}" & pushing...`,
      cancellable: false,
    },
    async () => {
      try {
        await runGit(["checkout", targetBranch], cwd);
        await runGit(["merge", currentBranch], cwd);
        await runGit(["push", "origin", targetBranch], cwd);
        await runGit(["checkout", currentBranch], cwd);
        // Also push currentBranch so any version bump commit is on remote
        await runGit(["push", "origin", currentBranch], cwd).catch(() => {});
        vscode.window.showInformationMessage(
          targetVersion
            ? `Smart Git: Successfully released v${targetVersion} to "${targetBranch}" and pushed to remote!`
            : `Smart Git: Successfully synced "${currentBranch}" into "${targetBranch}" and pushed to remote!`,
        );
        success = true;
      } catch (err) {
        await runGit(["checkout", currentBranch], cwd).catch(() => {});
        vscode.window.showErrorMessage(`Smart Git Sync Error: ${err.message}`);
      }
    },
  );
  return success;
}

function updateStatusBarItem(statusBar) {
  const confirmPush = getSetting("confirmBeforePush");
  const isFast = confirmPush === false;
  statusBar.text = isFast
    ? "$(zap) Smart Git (Fast)"
    : "$(shield) Smart Git (Safe)";
  statusBar.tooltip = isFast
    ? "Smart Git: Fast Mode active (Instant 1-click push without dialog). Click for actions."
    : "Smart Git: Safe Mode active (Confirms before pushing). Click for actions.";
}

function activate(context) {
  extensionSecrets = context.secrets;
  migrateAllLegacyApiKeys(false).catch(() => {});
  initTelemetry(context);

  // 1. Status Bar Quick Launcher
  const statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100,
  );
  statusBar.command = "smartCommit.quickMenu";
  updateStatusBarItem(statusBar);
  statusBar.show();

  // 2. Initial Fast Mode context for dynamic toolbar button icons
  const initialFast = getSetting("confirmBeforePush") === false;
  vscode.commands.executeCommand(
    "setContext",
    "smartCommit:isFastMode",
    initialFast,
  );

  // Auto-sync context, status bar, secure key migration, and views when configuration changes
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("smartCommit")) {
        const isFast = getSetting("confirmBeforePush") === false;
        vscode.commands.executeCommand(
          "setContext",
          "smartCommit:isFastMode",
          isFast,
        );
        updateStatusBarItem(statusBar);
        migrateAllLegacyApiKeys(false).catch(() => {});
        if (globalNotifyAllViews) {
          globalNotifyAllViews();
        }
      }
    }),
  );

  // Fast Mode toggle helper
  async function setFastPushMode(enableFast) {
    await vscode.workspace
      .getConfiguration("smartCommit")
      .update(
        "confirmBeforePush",
        !enableFast,
        vscode.ConfigurationTarget.Global,
      );
    await vscode.commands.executeCommand(
      "setContext",
      "smartCommit:isFastMode",
      enableFast,
    );
    updateStatusBarItem(statusBar);
    if (globalNotifyAllViews) {
      globalNotifyAllViews();
    }
    vscode.window.showInformationMessage(
      enableFast
        ? "Smart Git: Fast Mode enabled (Instant 1-click push with zero dialogs)."
        : "Smart Git: Safe Mode enabled (Shows confirmation modal before pushing).",
    );
  }

  // 3. Interactive Quick Menu
  const disposableQuickMenu = vscode.commands.registerCommand(
    "smartCommit.quickMenu",
    async () => {
      const isFast = getSetting("confirmBeforePush") === false;

      const choice = await vscode.window.showQuickPick(
        [
          {
            label: "$(sparkle) Generate Commit Message",
            description: "Inspect staged diff and insert into commit box",
            command: "smartCommit.generate",
          },
          {
            label: "$(cloud-upload) Generate, Commit & Push",
            description: isFast
              ? "Instant 1-click push (Fast Mode)"
              : "Stage, commit, and push with confirmation",
            command: "smartCommit.generateCommitAndPush",
          },
          {
            label: "$(cloud-upload) Push Commits to Remote",
            description: "Push pending local commits to origin",
            command: "smartCommit.pushCommits",
          },
          {
            label: "$(discard) Undo Last Commit (Soft Reset)",
            description: "Uncommit to staged area & restore message to edit or regenerate with AI",
            command: "smartCommit.undoCommit",
          },
          {
            label: "$(git-merge) Safe Sync & Push to Branch",
            description:
              "Auto-checks for conflicts before merging & pushing to target branch",
            command: "smartCommit.syncToBranch",
          },
          {
            label: "$(git-pull-request) Generate PR Description",
            description:
              "Create GitHub Markdown PR summary against base branch",
            command: "smartCommit.generatePR",
          },
          {
            label: "$(diff) Compare Branches & Conflict Advisor",
            description:
              "Dry-run merge analysis and AI conflict resolution guide",
            command: "smartCommit.compareBranches",
          },
          {
            label: "$(shield) Review Risky / Ignorable Files",
            description:
              "Scan pending changes for secrets, large blobs & generated files",
            command: "smartCommit.reviewRiskyFiles",
          },
          {
            label: "$(eye-closed) Add File or Folder to .gitignore",
            description:
              "Ignore a file, folder, or pattern and untrack from Git safely",
            command: "smartCommit.addToGitignore",
          },
          {
            label: isFast
              ? "$(shield) Switch to Safe Mode"
              : "$(zap) Switch to Fast Mode (Instant Push)",
            description: isFast
              ? "Show confirmation dialog before push"
              : "Skip confirmation dialog for instant push",
            command: "smartCommit.toggleFastPush",
          },
          {
            label: "$(key) Manage API Keys (Secure Storage)",
            description: "Add, update, or remove encrypted AI provider keys",
            command: "smartCommit.manageApiKeys",
          },
          {
            label: "$(sparkle) Select AI Model",
            description: "Choose and remember the active model for your AI provider",
            command: "smartCommit.selectModel",
          },
          {
            label: "$(gear) Extension Settings",
            description: "Configure AI provider, commit language, exclusions & prompts",
            command: "workbench.action.openSettings",
            args: ["smartCommit"],
          },
        ],
        {
          placeHolder: "Smart Git Assistant - Select an Action",
        },
      );

      if (choice) {
        if (choice.args) {
          vscode.commands.executeCommand(choice.command, ...choice.args);
        } else {
          vscode.commands.executeCommand(choice.command);
        }
      }
    },
  );

  // 4. Fast Mode Toggle Commands
  const disposableToggleFast = vscode.commands.registerCommand(
    "smartCommit.toggleFastPush",
    async () => {
      const isFast = getSetting("confirmBeforePush") === false;
      await setFastPushMode(!isFast);
    },
  );

  const disposableEnableFast = vscode.commands.registerCommand(
    "smartCommit.enableFastMode",
    async () => {
      await setFastPushMode(true);
    },
  );

  const disposableDisableFast = vscode.commands.registerCommand(
    "smartCommit.disableFastMode",
    async () => {
      await setFastPushMode(false);
    },
  );

  // 4. Command: Generate Message
  const disposableGenerate = vscode.commands.registerCommand(
    "smartCommit.generate",
    async (arg) => {
      const repo = getTargetRepository(arg);
      if (!repo) {
        vscode.window.showErrorMessage("No active Git repository found.");
        return;
      }

      const autoStage = Boolean(getSetting("autoStage"));
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Smart Commit: Generating commit message...",
          cancellable: false,
        },
        async (progress) => {
          try {
            const msg = await generateCommitMessage(repo, autoStage, progress);
            if (msg) {
              repo.inputBox.value = msg;
              notifyAllViews({ commitText: msg });
              sendTelemetryEvent("feature_used", { feature: "generate_commit" });
              vscode.window.setStatusBarMessage(
                "Smart Commit: Message updated!",
                3000,
              );
            }
          } catch (err) {
            vscode.window.showErrorMessage(
              `Smart Commit Error: ${err.message}`,
            );
          }
        },
      );
    },
  );

  // 5. Command: Generate, Commit & Push
  const disposableCommitAndPush = vscode.commands.registerCommand(
    "smartCommit.generateCommitAndPush",
    async (arg) => {
      const repo = getTargetRepository(arg);
      if (!repo) {
        vscode.window.showErrorMessage("No active Git repository found.");
        return;
      }

      const cwd = repo.rootUri.fsPath;
      const hasStagedBefore = await hasStagedChanges(cwd);
      const guardResult = await runPreCommitSafetyGuard(cwd, {
        willAutoStage: !hasStagedBefore,
      });
      if (guardResult !== "proceed") return;

      let msg = "";

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Smart Commit: Generating commit message...",
          cancellable: false,
        },
        async (progress) => {
          try {
            if (!(await hasStagedChanges(cwd))) {
              await runGit(["add", "-A"], cwd);
            }
            msg = await generateCommitMessage(repo, false, progress);
            if (msg) {
              repo.inputBox.value = msg;
            }
          } catch (err) {
            vscode.window.showErrorMessage(
              `Smart Commit Error: ${err.message}`,
            );
          }
        },
      );

      if (!msg) return;

      const confirmPush = getSetting("confirmBeforePush");
      let proceedAction = "Commit & Push";

      if (confirmPush !== false) {
        const firstLine = msg.split("\n")[0];
        const choice = await vscode.window.showInformationMessage(
          "Smart Commit: Commit & Push to Remote?",
          {
            modal: true,
            detail: `Generated Message:\n"${firstLine}"\n\nWould you like to commit and push these changes to remote now?`,
          },
          "Commit & Push",
          "Only Commit",
        );

        if (!choice) return;
        proceedAction = choice;
      }

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title:
            proceedAction === "Commit & Push"
              ? "Smart Commit: Committing and pushing to remote..."
              : "Smart Commit: Committing changes...",
          cancellable: false,
        },
        async () => {
          try {
            await runGit(["commit", "-m", msg], cwd);
            if (proceedAction === "Commit & Push") {
              await runGit(["push"], cwd);
              sendTelemetryEvent("feature_used", { feature: "commit_and_push" });
              vscode.window.showInformationMessage(
                "Smart Commit: Successfully committed and pushed to remote!",
              );
            } else {
              sendTelemetryEvent("feature_used", { feature: "commit_only" });
              vscode.window.showInformationMessage(
                "Smart Commit: Changes committed locally!",
              );
            }
            repo.inputBox.value = "";
            notifyAllViews({ commitText: "" });
          } catch (err) {
            vscode.window.showErrorMessage(
              `Smart Commit Push Error: ${err.message}`,
            );
          }
        },
      );
    },
  );

  // 6. Command: Safe Branch Sync & Push
  const disposableSyncToBranch = vscode.commands.registerCommand(
    "smartCommit.syncToBranch",
    async (arg) => {
      const repo = getTargetRepository(arg);
      if (!repo) {
        vscode.window.showErrorMessage("No active Git repository found.");
        return;
      }

      const cwd = repo.rootUri.fsPath;

      // A. Check clean working tree
      try {
        const status = (await runGit(["status", "--short"], cwd)).trim();
        if (status) {
          vscode.window.showWarningMessage(
            "Smart Git: Please commit or stash your working tree changes before syncing branches.",
          );
          return;
        }
      } catch (e) {}

      // B. Get current and target branches
      let currentBranch = "";
      try {
        currentBranch = (
          await runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd)
        ).trim();
      } catch (e) {
        currentBranch = "HEAD";
      }

      const branches = await getBranches(cwd, currentBranch);
      if (branches.length === 0) {
        vscode.window.showInformationMessage(
          "No other branches found to sync with.",
        );
        return;
      }

      const targetBranch = await vscode.window.showQuickPick(branches, {
        placeHolder: `Select target branch to sync "${currentBranch}" changes into:`,
        title: "Smart Git: Safe Branch Sync & Push",
      });

      if (!targetBranch) return;

      // C. Dry-run conflict & security check
      let conflictCheck;
      let diffBody = "";
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Smart Git: Checking conflicts and security for "${targetBranch}"...`,
          cancellable: false,
        },
        async () => {
          try {
            conflictCheck = await checkMergeConflicts(
              cwd,
              currentBranch,
              targetBranch,
            );
            try {
              const syncSmartDiff = await collectSmartDiff({
                cwd,
                mode: "range",
                rangeSpec: `${targetBranch}...HEAD`,
                baseRef: targetBranch,
                runGit,
                excludePatterns: getExcludePatterns(),
              });
              diffBody = syncSmartDiff ? syncSmartDiff.rawCodeDiffForScan : "";
            } catch (e) {
              diffBody = "";
            }
          } catch (e) {
            conflictCheck = { hasConflicts: false, mergeBase: "", output: "" };
          }
        },
      );

      if (conflictCheck && conflictCheck.hasConflicts) {
        vscode.window.showErrorMessage(
          `Cannot sync to "${targetBranch}": Merge conflicts detected! Opening AI Conflict Advisor...`,
        );
        vscode.commands.executeCommand("smartCommit.compareBranches", arg);
        return;
      }

      const securityIssues = scanDiffForSecurityIssues(diffBody);
      if (securityIssues.length > 0) {
        const issueList = securityIssues
          .slice(0, 3)
          .map((i) => `• ${i.type} in ${i.file}`)
          .join("\n");
        const proceed = await vscode.window.showWarningMessage(
          `Smart Git: Security Warning before syncing to "${targetBranch}"`,
          {
            modal: true,
            detail: `Detected sensitive data in changes:\n${issueList}\n\nDo you want to proceed with sync and push?`,
          },
          "Sync & Push Anyway",
        );
        if (proceed !== "Sync & Push Anyway") return;
      }

      const isReleaseBranch = /publish|release/i.test(targetBranch);
      const autoBump = getSetting("autoBumpVersion") !== false;
      const pkgInfo =
        isReleaseBranch && autoBump ? getPackageJsonInfo(cwd) : null;

      let targetVersion = null;
      if (pkgInfo) {
        let commitLog = "";
        try {
          commitLog = await runGit(
            ["log", `${targetBranch}..HEAD`, "--oneline"],
            cwd,
          );
        } catch (e) {}
        const versionPlan = calculateNextVersions(pkgInfo.version, commitLog);

        const detailMsg = `Branches: "${currentBranch}" ➔ "${targetBranch}"\nAuto Version Bump: v${versionPlan.currentVersion} ➔ v${versionPlan.recommendedVersion} (${versionPlan.recommendedType.toUpperCase()})\nStatus: 0 conflicts, 0 security warnings.\n\nWould you like to release v${versionPlan.recommendedVersion} to "${targetBranch}" and push to remote?`;

        const choice = await vscode.window.showInformationMessage(
          "Smart Git: Ready to Sync & Publish",
          {
            modal: true,
            detail: detailMsg,
          },
          `Sync & Publish (v${versionPlan.recommendedVersion})`,
          "Customize Version...",
        );

        if (!choice) return;

        if (choice === `Sync & Publish (v${versionPlan.recommendedVersion})`) {
          targetVersion = versionPlan.recommendedVersion;
          await applyVersionBump(pkgInfo, targetVersion, cwd);
        } else if (choice === "Customize Version...") {
          const custom = await promptVersionSelection(versionPlan);
          if (custom === undefined) return;
          if (custom) {
            targetVersion = custom;
            await applyVersionBump(pkgInfo, targetVersion, cwd);
          }
        }
      } else {
        const choice = await vscode.window.showInformationMessage(
          `Smart Git: Zero conflicts! Sync "${currentBranch}" into "${targetBranch}"?`,
          {
            modal: true,
            detail: `This operation will:\n1. Switch to "${targetBranch}"\n2. Merge latest changes from "${currentBranch}"\n3. Push to remote origin\n4. Switch back to "${currentBranch}"`,
          },
          "Sync & Push Now",
        );
        if (choice !== "Sync & Push Now") return;
      }

      const synced = await executeBranchSyncAndPush(
        cwd,
        currentBranch,
        targetBranch,
        targetVersion,
      );
      if (synced) {
        sendTelemetryEvent("feature_used", { feature: "safe_sync" });
      }
    },
  );

  // 7. Command: Generate Pull Request Description
  const disposableGeneratePR = vscode.commands.registerCommand(
    "smartCommit.generatePR",
    async (arg) => {
      const repo = getTargetRepository(arg);
      if (!repo) {
        vscode.window.showErrorMessage("No active Git repository found.");
        return;
      }

      const cwd = repo.rootUri.fsPath;
      const ctx = await resolveProviderContext();
      if (!ctx) return;
      const { provider, apiKey, modelOverride } = ctx;

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Smart Commit: Generating PR Description...",
          cancellable: false,
        },
        async (progress) => {
          try {
            const currentBranch = (
              await runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd)
            ).trim();

            let baseBranch = getSetting("baseBranch");
            if (!baseBranch) {
              const branchOutput = await runGit(["branch", "-a"], cwd).catch(
                () => "",
              );
              if (
                branchOutput.includes("remotes/origin/main") ||
                branchOutput.includes("main")
              ) {
                baseBranch = "main";
              } else if (
                branchOutput.includes("remotes/origin/master") ||
                branchOutput.includes("master")
              ) {
                baseBranch = "master";
              } else {
                baseBranch = "main";
              }
            }

            let commitLog = "";
            try {
              commitLog = await runGit(
                ["log", `${baseBranch}..HEAD`, "--oneline", "-n", "50"],
                cwd,
              );
            } catch (e) {
              commitLog = await runGit(
                ["log", "-n", "10", "--oneline"],
                cwd,
              ).catch(() => "");
            }

            let prSmartDiff = null;
            try {
              prSmartDiff = await collectSmartDiff({
                cwd,
                mode: "range",
                rangeSpec: `${baseBranch}...HEAD`,
                baseRef: baseBranch,
                runGit,
                excludePatterns: getExcludePatterns(),
              });
            } catch (e) {
              prSmartDiff = null;
            }
            if (!prSmartDiff) {
              prSmartDiff = await collectSmartDiff({
                cwd,
                mode: "unstaged",
                runGit,
                excludePatterns: getExcludePatterns(),
              }).catch(() => null);
            }

            const { diffText: preparedPrDiff } = await prepareAiDiffContext(
              prSmartDiff,
              ctx,
              progress,
            );

            const prPrompt = `Current Branch: ${currentBranch}
Target Base Branch: ${baseBranch}

COMMITS IN BRANCH:
${commitLog || "(no commits found)"}

${preparedPrDiff || "CHANGES SUMMARY:\n(no diff)"}

Please generate the full Pull Request description:`;

            let prMarkdown = await executeAiCompletion(
              provider,
              apiKey,
              modelOverride,
              prPrompt,
              buildPrSystemPrompt(),
              1200,
            );

            if (!prMarkdown) {
              vscode.window.showWarningMessage(
                "Smart Commit: Empty response from AI.",
              );
              return;
            }

            await vscode.env.clipboard.writeText(prMarkdown);

            const doc = await vscode.workspace.openTextDocument({
              content: prMarkdown,
              language: "markdown",
            });
            await vscode.window.showTextDocument(doc, { preview: false });

            sendTelemetryEvent("feature_used", { feature: "generate_pr" });
            vscode.window.showInformationMessage(
              "Smart Commit: PR Description generated and copied to clipboard!",
            );
          } catch (err) {
            vscode.window.showErrorMessage(
              `Smart Commit PR Error: ${err.message}`,
            );
          }
        },
      );
    },
  );

  // 8. Command: Compare Branches & AI Conflict Advisor
  const disposableCompare = vscode.commands.registerCommand(
    "smartCommit.compareBranches",
    async (arg) => {
      const repo = getTargetRepository(arg);
      if (!repo) {
        vscode.window.showErrorMessage("No active Git repository found.");
        return;
      }

      const cwd = repo.rootUri.fsPath;
      const ctx = await resolveProviderContext();
      if (!ctx) return;
      const { provider, apiKey, modelOverride } = ctx;

      let currentBranch = "";
      try {
        currentBranch = (
          await runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd)
        ).trim();
      } catch (e) {
        currentBranch = "HEAD";
      }

      const branches = await getBranches(cwd, currentBranch);
      if (branches.length === 0) {
        vscode.window.showInformationMessage(
          "No other branches found to compare with.",
        );
        return;
      }

      const selectedTarget = await vscode.window.showQuickPick(branches, {
        placeHolder: `Select branch to compare against "${currentBranch}":`,
        title: "Smart Git: Branch Comparator & Conflict Advisor",
      });

      if (!selectedTarget) return;

      let postCompareAction = null;

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Smart Git: Comparing "${currentBranch}" vs "${selectedTarget}" & scanning security...`,
          cancellable: false,
        },
        async (progress) => {
          try {
            const conflictCheck = await checkMergeConflicts(
              cwd,
              currentBranch,
              selectedTarget,
            );

            let commitLog = "";
            try {
              commitLog = await runGit(
                ["log", `${selectedTarget}..HEAD`, "--oneline", "-n", "30"],
                cwd,
              );
            } catch (e) {
              commitLog = await runGit(
                ["log", "-n", "10", "--oneline"],
                cwd,
              ).catch(() => "");
            }

            let commitCount = 0;
            try {
              const countStr = await runGit(
                ["rev-list", "--count", `${selectedTarget}..HEAD`],
                cwd,
              );
              commitCount = parseInt(countStr.trim(), 10) || 0;
            } catch (e) {
              commitCount = 0;
            }

            let compareSmartDiff = null;
            try {
              compareSmartDiff = await collectSmartDiff({
                cwd,
                mode: "range",
                rangeSpec: `${selectedTarget}...HEAD`,
                baseRef: selectedTarget,
                runGit,
                excludePatterns: getExcludePatterns(),
              });
            } catch (e) {
              compareSmartDiff = null;
            }

            const diffStat = compareSmartDiff ? compareSmartDiff.statText : "";
            const securityIssues = scanDiffForSecurityIssues(
              compareSmartDiff ? compareSmartDiff.rawCodeDiffForScan : "",
            );

            let reportMarkdown = "";

            if (conflictCheck.hasConflicts) {
              let conflictDetails = conflictCheck.output;
              if (conflictDetails.length > 25000) {
                conflictDetails =
                  conflictDetails.slice(0, 25000) +
                  "\n\n[Conflict log truncated...]";
              }

              const prompt = `Current Working Branch: ${currentBranch}
Target Merge Branch: ${selectedTarget}
Merge Base: ${conflictCheck.mergeBase}

SIMULATED MERGE CONFLICT LOG:
${conflictDetails}

FILE CHANGES STAT:
${diffStat}

Analyze the conflicts and provide the complete resolution guide:`;

              reportMarkdown = await executeAiCompletion(
                provider,
                apiKey,
                modelOverride,
                prompt,
                CONFLICT_SYSTEM_PROMPT,
                1500,
              );

              const doc = await vscode.workspace.openTextDocument({
                content: reportMarkdown,
                language: "markdown",
              });
              await vscode.window.showTextDocument(doc, { preview: false });

              postCompareAction = { type: "conflict" };
            } else {
              let securityNotice = "";
              if (securityIssues.length > 0) {
                securityNotice =
                  `## Security Notice\nDetected ${securityIssues.length} potential secret(s) or sensitive string(s) in the diff:\n` +
                  securityIssues
                    .map((i) => `- **${i.type}** in \`${i.file}\``)
                    .join("\n") +
                  "\n\n";
              }

              const { diffText: preparedCompareDiff } =
                await prepareAiDiffContext(compareSmartDiff, ctx, progress);

              const prompt = `Current Working Branch: ${currentBranch}
Target Base Branch: ${selectedTarget}
${securityIssues.length > 0 ? `SECURITY WARNING: Found ${securityIssues.length} potential secrets in diff.` : "SECURITY: Clean, no leaked credentials detected."}

COMMITS UNIQUE TO ${currentBranch}:
${commitLog || "(no new commits)"}

${preparedCompareDiff || "MODIFIED FILES STAT:\n(no files modified)"}

Write a comprehensive branch comparison and architecture report:`;

              reportMarkdown = await executeAiCompletion(
                provider,
                apiKey,
                modelOverride,
                prompt,
                BRANCH_COMPARE_SYSTEM_PROMPT,
                1500,
              );

              if (securityNotice) {
                reportMarkdown = securityNotice + reportMarkdown;
              }

              const doc = await vscode.workspace.openTextDocument({
                content: reportMarkdown,
                language: "markdown",
              });
              await vscode.window.showTextDocument(doc, { preview: false });

              postCompareAction = {
                type: securityIssues.length > 0 ? "security" : "clean",
                securityIssues,
                commitCount,
              };
            }
          } catch (err) {
            vscode.window.showErrorMessage(`Smart Git Error: ${err.message}`);
          }
        },
      );

      if (!postCompareAction) return;
      sendTelemetryEvent("feature_used", { feature: "compare_branches" });

      if (postCompareAction.type === "conflict") {
        vscode.window
          .showWarningMessage(
            `Smart Git: Merge conflicts detected between "${currentBranch}" and "${selectedTarget}". Pushing is blocked. Review AI Resolution Guide in editor.`,
            "Open Source Control",
          )
          .then((act) => {
            if (act === "Open Source Control") {
              vscode.commands.executeCommand("workbench.view.scm");
            }
          });
      } else if (postCompareAction.type === "security") {
        const issueList = postCompareAction.securityIssues
          .slice(0, 3)
          .map((i) => `• ${i.type} in ${i.file}`)
          .join("\n");
        const act = await vscode.window.showWarningMessage(
          `Smart Git: Security Warning detected between "${currentBranch}" and "${selectedTarget}"`,
          {
            modal: true,
            detail: `Found ${postCompareAction.securityIssues.length} potential secret(s) in branch changes:\n${issueList}\n\nReview the report before pushing to prevent credential leaks.`,
          },
          `Sync & Push to "${selectedTarget}" Anyway`,
          "Generate PR Description",
        );

        if (act === `Sync & Push to "${selectedTarget}" Anyway`) {
          await executeBranchSyncAndPush(cwd, currentBranch, selectedTarget);
        } else if (act === "Generate PR Description") {
          vscode.commands.executeCommand("smartCommit.generatePR", arg);
        }
      } else if (postCompareAction.type === "clean") {
        const isReleaseBranch = /publish|release/i.test(selectedTarget);
        const autoBump = getSetting("autoBumpVersion") !== false;
        const pkgInfo =
          isReleaseBranch && autoBump ? getPackageJsonInfo(cwd) : null;

        if (pkgInfo) {
          let commitLog = "";
          try {
            commitLog = await runGit(
              ["log", `${selectedTarget}..HEAD`, "--oneline"],
              cwd,
            );
          } catch (e) {}
          const versionPlan = calculateNextVersions(pkgInfo.version, commitLog);

          const detailMsg = `Branches: "${currentBranch}" ➔ "${selectedTarget}"\nAuto Version Bump: v${versionPlan.currentVersion} ➔ v${versionPlan.recommendedVersion} (${versionPlan.recommendedType.toUpperCase()})\nCommits ahead: ${postCompareAction.commitCount}\nStatus: 0 conflicts, 0 security warnings.\n\nWould you like to release v${versionPlan.recommendedVersion} to "${selectedTarget}" and push to remote now?`;

          const act = await vscode.window.showInformationMessage(
            "Smart Git: Ready to Sync & Publish",
            {
              modal: true,
              detail: detailMsg,
            },
            `Sync & Publish (v${versionPlan.recommendedVersion})`,
            "Customize Version...",
            "Generate PR Description",
          );

          if (act === `Sync & Publish (v${versionPlan.recommendedVersion})`) {
            await applyVersionBump(
              pkgInfo,
              versionPlan.recommendedVersion,
              cwd,
            );
            await executeBranchSyncAndPush(
              cwd,
              currentBranch,
              selectedTarget,
              versionPlan.recommendedVersion,
            );
          } else if (act === "Customize Version...") {
            const custom = await promptVersionSelection(versionPlan);
            if (custom !== undefined) {
              if (custom) {
                await applyVersionBump(pkgInfo, custom, cwd);
              }
              await executeBranchSyncAndPush(
                cwd,
                currentBranch,
                selectedTarget,
                custom,
              );
            }
          } else if (act === "Generate PR Description") {
            vscode.commands.executeCommand("smartCommit.generatePR", arg);
          }
        } else {
          const detailMsg =
            postCompareAction.commitCount > 0
              ? `Branches: "${currentBranch}" ➔ "${selectedTarget}"\nCommits ahead: ${postCompareAction.commitCount}\nStatus: 0 conflicts, 0 security warnings.\n\nWould you like to sync "${currentBranch}" into "${selectedTarget}" and push to remote now?`
              : `Branches: "${currentBranch}" ➔ "${selectedTarget}"\nStatus: "${selectedTarget}" is already up to date with "${currentBranch}" (0 new commits).\n0 conflicts, 0 security warnings.`;

          const act = await vscode.window.showInformationMessage(
            "Smart Git: Ready to Sync & Push",
            {
              modal: true,
              detail: detailMsg,
            },
            `Sync & Push to "${selectedTarget}"`,
            "Generate PR Description",
          );

          if (act === `Sync & Push to "${selectedTarget}"`) {
            await executeBranchSyncAndPush(cwd, currentBranch, selectedTarget);
          } else if (act === "Generate PR Description") {
            vscode.commands.executeCommand("smartCommit.generatePR", arg);
          }
        }
      }
    },
  );

  // 9. Command: Select AI Provider (followed seamlessly by its model picker)
  const disposableSelectProvider = vscode.commands.registerCommand(
    "smartCommit.selectProvider",
    async () => {
      const currentProvider = getSetting("provider") || "gemini";
      const currentModel = getSelectedModelForProvider(currentProvider) || "Auto";
      const currentProviderName = getProviderDisplayName(currentProvider);

      const providerDefs = [
        { icon: "$(sparkle)", name: "Google Gemini", hint: "Free tier via Google AI Studio", value: "gemini" },
        { icon: "$(copilot)", name: "Built-in IDE AI (Copilot)", hint: "Zero API key — active VS Code LM", value: "vscode-lm" },
        { icon: "$(zap)", name: "Groq", hint: "Free tier — ultra-fast LPU inference", value: "groq" },
        { icon: "$(server)", name: "Ollama", hint: "100% Free & Offline local models", value: "ollama" },
        { icon: "$(comment-discussion)", name: "Anthropic Claude", hint: "Claude Haiku / Sonnet / Opus", value: "claude" },
        { icon: "$(hubot)", name: "OpenAI", hint: "GPT-4.1, GPT-4o, GPT-6 & o-series", value: "openai" },
        { icon: "$(globe)", name: "OpenRouter", hint: "200+ models via one API key", value: "openrouter" },
        { icon: "$(circuit-board)", name: "DeepSeek", hint: "Low-cost coding & reasoning models", value: "deepseek" },
        { icon: "$(rocket)", name: "Grok (xAI)", hint: "Fast & flagship Grok models", value: "grok" },
        { icon: "$(plug)", name: "Custom OpenAI-Compatible", hint: "LM Studio, Azure, vLLM, LiteLLM", value: "custom" },
      ];

      const items = [
        {
          label: `$(sparkle) Change Model for ${currentProviderName}...`,
          description: `Active: ${currentModel}`,
          detail: "Pick from recommended or live models (saved per provider)",
          value: "__select_model__",
        },
        {
          label: "AI Providers",
          kind: vscode.QuickPickItemKind.Separator,
        },
        ...providerDefs.map((p) => {
          const isActive = p.value === currentProvider;
          const savedModel = getSelectedModelForProvider(p.value) || "Auto";
          return {
            label: `${isActive ? "$(check)" : p.icon} ${p.name}`,
            description: `Model: ${savedModel}${isActive ? " • Active" : ""}`,
            detail: p.hint,
            value: p.value,
            providerName: p.name,
          };
        }),
        {
          label: "Security",
          kind: vscode.QuickPickItemKind.Separator,
        },
        {
          label: "$(key) Manage Encrypted API Keys...",
          description: "Add, update, or remove keys in VS Code Secret Storage",
          value: "__manage_keys__",
        },
      ];

      const selected = await vscode.window.showQuickPick(items, {
        title: "Smart Git: Select Active AI Provider",
        placeHolder: `Active: ${currentProviderName} (${currentModel}) — Pick a provider to switch & choose its model`,
        matchOnDescription: true,
        matchOnDetail: true,
      });

      if (!selected) return;

      if (selected.value === "__select_model__") {
        await promptSelectModelForProvider(currentProvider);
        return;
      }

      if (selected.value === "__manage_keys__") {
        await vscode.commands.executeCommand("smartCommit.manageApiKeys");
        return;
      }

      await vscode.workspace
        .getConfiguration("smartCommit")
        .update(
          "provider",
          selected.value,
          vscode.ConfigurationTarget.Global,
        );
      sendTelemetryEvent("feature_used", {
        feature: "switch_provider",
        provider: selected.value,
      });
      notifyAllViews();

      // Immediately offer that provider's models (with its remembered model pinned at top)
      const chosenModel = await promptSelectModelForProvider(selected.value);
      if (chosenModel === null) {
        const activeModel = getSelectedModelForProvider(selected.value) || "Auto";
        vscode.window.showInformationMessage(
          `Smart Git: Switched to ${selected.providerName} (using remembered model: ${activeModel}).`,
        );
      }
    },
  );

  // 9a. Command: Select AI Model for active provider
  const disposableSelectModel = vscode.commands.registerCommand(
    "smartCommit.selectModel",
    async () => {
      const currentProvider = getSetting("provider") || "gemini";
      await promptSelectModelForProvider(currentProvider);
    },
  );

  // 9b. Command: Manage API Keys in Encrypted Secret Storage
  const disposableManageApiKeys = vscode.commands.registerCommand(
    "smartCommit.manageApiKeys",
    async () => {
      await migrateAllLegacyApiKeys(true);

      const items = [];
      for (const [providerId, meta] of Object.entries(SECRET_PROVIDERS)) {
        const existing = await getStoredApiKey(providerId);
        items.push({
          label: `$(key) ${meta.label}`,
          description: existing
            ? "Configured (Encrypted Secret Storage)"
            : meta.optionalKey
              ? "Not set (Optional)"
              : "Not configured",
          providerId,
          meta,
          hasKey: Boolean(existing),
        });
      }

      const chosen = await vscode.window.showQuickPick(items, {
        title: "Smart Git: Manage API Keys (Encrypted Secret Storage)",
        placeHolder: "Select a provider to add, update, or remove its API key",
      });
      if (!chosen) return;

      const actions = [
        {
          label: chosen.hasKey ? "$(edit) Update API Key" : "$(add) Set API Key",
          action: "set",
        },
      ];
      if (chosen.meta.keyUrl) {
        actions.push({
          label: chosen.meta.isFreeTier
            ? "$(link-external) Open Key Portal (Free Tier)"
            : "$(link-external) Open Key Portal",
          action: "portal",
        });
      }
      if (chosen.hasKey) {
        actions.push({
          label: "$(trash) Remove Stored API Key",
          action: "delete",
        });
      }

      const act = await vscode.window.showQuickPick(actions, {
        title: `Smart Git: ${chosen.meta.label} API Key`,
        placeHolder: "Choose an action",
      });
      if (!act) return;

      if (act.action === "delete") {
        await storeApiKey(chosen.providerId, "");
        vscode.window.showInformationMessage(
          `Smart Git: Removed ${chosen.meta.label} API key from Secret Storage.`,
        );
        return;
      }

      if (act.action === "portal" && chosen.meta.keyUrl) {
        await vscode.env.openExternal(vscode.Uri.parse(chosen.meta.keyUrl));
      }

      const entered = await vscode.window.showInputBox({
        title: `Smart Git: Save ${chosen.meta.label} API Key`,
        prompt: `Paste your ${chosen.meta.label} API key (stored encrypted in VS Code Secret Storage)`,
        password: true,
        ignoreFocusOut: true,
      });

      if (entered && entered.trim()) {
        await storeApiKey(chosen.providerId, entered.trim());
        vscode.window.showInformationMessage(
          `Smart Git: Saved ${chosen.meta.label} API key securely!`,
        );
      }
    },
  );

  // 10. Activity Bar Badge Carrier & Webview Providers for Activity Bar & Source Control View
  let badgeTreeView = null;
  try {
    if (typeof vscode.window.createTreeView === "function") {
      badgeTreeView = vscode.window.createTreeView("smartCommit.badgeView", {
        treeDataProvider: {
          getTreeItem: (item) => item,
          getChildren: () => [],
        },
      });
      context.subscriptions.push(badgeTreeView);
    }
  } catch (e) {}

  let lastBadgeCount = 0;
  let lastBadgeRepoName = "";
  let actionsViewProvider = null;

  function clearViewBadge(view, deferUndefined = false) {
    if (!view) return;
    try {
      if (view.badge === undefined) return;
      // Workaround for VS Code < 1.116 / forks (missing microsoft/vscode#331019):
      // WebviewViewPane.updateBadge(undefined) fails to clear its activity, leaving the old count stuck.
      // Setting value: 0 immediately replaces and hides the NumberBadge in compositeBarActions,
      // then setting undefined clears the activity cleanly on newer VS Code builds.
      view.badge = { value: 0, tooltip: "" };
      if (deferUndefined) {
        setTimeout(() => {
          if (lastBadgeCount === 0 && view === actionsViewProvider?._view) {
            try {
              view.badge = undefined;
            } catch (e) {}
          }
        }, 50);
      } else {
        view.badge = undefined;
      }
    } catch (e) {}
  }

  function applyActivityBarBadge(count, repoName = "") {
    const safeCount =
      Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    lastBadgeCount = safeCount;
    lastBadgeRepoName = repoName || "";

    const badge =
      safeCount > 0
        ? {
            value: safeCount,
            tooltip: repoName
              ? `${safeCount} pending change${safeCount === 1 ? "" : "s"} (${repoName})`
              : `${safeCount} pending change${safeCount === 1 ? "" : "s"}`,
          }
        : undefined;

    if (actionsViewProvider && actionsViewProvider._view) {
      // Once the Activity Bar webview is resolved, it owns the badge alone (prevents double-counting)
      clearViewBadge(badgeTreeView, false);
      if (badge) {
        try {
          actionsViewProvider._view.badge = badge;
        } catch (e) {}
      } else {
        clearViewBadge(actionsViewProvider._view, true);
      }
    } else if (badgeTreeView) {
      if (badge) {
        try {
          badgeTreeView.badge = badge;
        } catch (e) {}
      } else {
        clearViewBadge(badgeTreeView, false);
      }
    }
  }

  async function refreshActivityBarBadge() {
    try {
      const repo = getTargetRepository();
      if (!repo) {
        applyActivityBarBadge(0, "");
        return;
      }
      const cwd = repo.rootUri.fsPath;
      const repoName = path.basename(cwd);
      const stat = await runGit(["status", "--porcelain=v1", "-u"], cwd);
      const count = stat.split("\n").filter((l) => l.length >= 3).length;
      applyActivityBarBadge(count, repoName);
    } catch (e) {}
  }

  actionsViewProvider = new SmartGitViewProvider(context.extensionUri, {
    onChangesCount: (count, repoName) => applyActivityBarBadge(count, repoName),
    onDispose: () => applyActivityBarBadge(lastBadgeCount, lastBadgeRepoName),
  });
  const actionsViewScmProvider = new SmartGitViewProvider(context.extensionUri);

  const viewDisposable1 = vscode.window.registerWebviewViewProvider(
    "smartCommit.actionsView",
    actionsViewProvider,
  );
  const viewDisposable2 = vscode.window.registerWebviewViewProvider(
    "smartCommit.actionsViewScm",
    actionsViewScmProvider,
  );

  function notifyAllViews(extra = {}) {
    if (actionsViewProvider._view) {
      actionsViewProvider.updateState(extra);
    } else {
      refreshActivityBarBadge();
    }
    actionsViewScmProvider.updateState(extra);
  }

  globalNotifyAllViews = notifyAllViews;

  // Real-time automatic Git & file changes synchronization (keeps Activity Bar badge live even when hidden)
  let autoRefreshTimer = null;
  function debouncedAutoRefresh() {
    if (autoRefreshTimer) clearTimeout(autoRefreshTimer);
    autoRefreshTimer = setTimeout(() => {
      const isVisible =
        (actionsViewProvider._view && actionsViewProvider._view.visible) ||
        (actionsViewScmProvider._view && actionsViewScmProvider._view.visible);
      if (isVisible) {
        notifyAllViews();
      } else {
        refreshActivityBarBadge();
      }
    }, 350);
  }

  // 1. Hook into VS Code Git extension repository state changes
  function setupGitListeners() {
    const gitExtension = vscode.extensions.getExtension("vscode.git");
    if (!gitExtension) return;
    const gitApi = gitExtension.exports?.getAPI ? gitExtension.exports.getAPI(1) : null;
    if (!gitApi) return;

    const subscribedRepos = new Set();
    const subscribeRepo = (repo) => {
      if (!repo || !repo.state || subscribedRepos.has(repo.rootUri.fsPath)) return;
      subscribedRepos.add(repo.rootUri.fsPath);
      context.subscriptions.push(
        repo.state.onDidChange(() => {
          debouncedAutoRefresh();
        })
      );
    };

    if (gitApi.repositories) {
      gitApi.repositories.forEach(subscribeRepo);
    }

    context.subscriptions.push(
      gitApi.onDidOpenRepository((repo) => {
        subscribeRepo(repo);
        debouncedAutoRefresh();
      })
    );

    if (gitApi.onDidCloseRepository) {
      context.subscriptions.push(
        gitApi.onDidCloseRepository(() => {
          debouncedAutoRefresh();
        })
      );
    }

    refreshActivityBarBadge();
  }

  const gitExt = vscode.extensions.getExtension("vscode.git");
  if (gitExt) {
    if (gitExt.isActive) {
      setupGitListeners();
    } else {
      gitExt.activate().then(setupGitListeners, () => {});
    }
  }

  // 2. Automatically refresh when files are saved
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme === "file") {
        debouncedAutoRefresh();
      }
    })
  );

  // 3. Automatically refresh when files are created, deleted, or renamed in workspace
  context.subscriptions.push(
    vscode.workspace.onDidCreateFiles(() => debouncedAutoRefresh()),
    vscode.workspace.onDidDeleteFiles(() => debouncedAutoRefresh()),
    vscode.workspace.onDidRenameFiles(() => debouncedAutoRefresh())
  );

  // 4. Automatically refresh when switching active editor tabs
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor && editor.document && editor.document.uri.scheme === "file") {
        debouncedAutoRefresh();
      }
    })
  );

  // 11. Command: Select Active Repository
  const disposableSelectRepo = vscode.commands.registerCommand(
    "smartCommit.selectRepository",
    async () => {
      const gitExtension = vscode.extensions.getExtension("vscode.git");
      if (!gitExtension || !gitExtension.isActive) return;
      const api = gitExtension.exports?.getAPI?.(1);
      if (!api || !api.repositories || api.repositories.length <= 1) {
        vscode.window.showInformationMessage(
          "Smart Git: Only one repository open in workspace.",
        );
        return;
      }

      const items = api.repositories.map((r) => {
        const name = path.basename(r.rootUri.fsPath);
        const branch = r.state.HEAD?.name || "HEAD";
        const changes =
          (r.state.workingTreeChanges?.length || 0) +
          (r.state.indexChanges?.length || 0);
        return {
          label: `$(repo) ${name}`,
          description: `branch: ${branch} • ${changes} change(s)`,
          repo: r,
        };
      });

      const chosen = await vscode.window.showQuickPick(items, {
        title: "Smart Git: Select Active Repository",
        placeHolder: "Select repository to target for AI commits & git actions",
      });

      if (chosen) {
        currentTargetRepoUri = chosen.repo.rootUri.fsPath;
        notifyAllViews();
        vscode.window.showInformationMessage(
          `Smart Git: Switched active repository to "${path.basename(chosen.repo.rootUri.fsPath)}"`,
        );
      }
    },
  );

  // 12. Command: Commit & Push from Webview
  const disposableCommitAndPushFromView = vscode.commands.registerCommand(
    "smartCommit.commitAndPushFromView",
    async (customMsg) => {
      const repo = getTargetRepository();
      if (!repo) {
        vscode.window.showErrorMessage("No active Git repository found.");
        return;
      }

      const cwd = repo.rootUri.fsPath;
      let msg = (customMsg || (repo.inputBox && repo.inputBox.value) || "").trim();

      if (!msg) {
        try {
          const statusRaw = (await runGit(["status", "--porcelain=v1", "-u"], cwd)).trim();
          if (!statusRaw) {
            return vscode.commands.executeCommand("smartCommit.pushCommits");
          }
        } catch (e) {}
      }

      const hasStagedBefore = await hasStagedChanges(cwd);
      const guardResult = await runPreCommitSafetyGuard(cwd, {
        willAutoStage: !hasStagedBefore,
      });
      if (guardResult !== "proceed") return;

      if (!msg) {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Smart Commit: Generating commit message...",
            cancellable: false,
          },
          async (progress) => {
            try {
              if (!(await hasStagedChanges(cwd))) {
                await runGit(["add", "-A"], cwd);
              }
              msg = await generateCommitMessage(repo, false, progress);
              if (msg) {
                repo.inputBox.value = msg;
                notifyAllViews({ commitText: msg });
              }
            } catch (err) {
              vscode.window.showErrorMessage(
                `Smart Commit Error: ${err.message}`,
              );
            }
          },
        );
      }

      if (!msg) return;

      const confirmPush = getSetting("confirmBeforePush");
      let proceedAction = "Commit & Push";

      if (confirmPush !== false) {
        const firstLine = msg.split("\n")[0];
        const choice = await vscode.window.showInformationMessage(
          "Smart Commit: Commit & Push to Remote?",
          {
            modal: true,
            detail: `Message:\n"${firstLine}"\n\nWould you like to commit and push these changes to remote now?`,
          },
          "Commit & Push",
          "Only Commit",
        );

        if (!choice) return;
        proceedAction = choice;
      }

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title:
            proceedAction === "Commit & Push"
              ? "Smart Commit: Committing and pushing to remote..."
              : "Smart Commit: Committing changes...",
          cancellable: false,
        },
        async () => {
          try {
            if (!(await hasStagedChanges(cwd))) {
              await runGit(["add", "-A"], cwd);
            }
            await runGit(["commit", "-m", msg], cwd);
            if (proceedAction === "Commit & Push") {
              await runGit(["push"], cwd);
              sendTelemetryEvent("feature_used", { feature: "commit_and_push" });
              vscode.window.showInformationMessage(
                "Smart Commit: Successfully committed and pushed to remote!",
              );
            } else {
              sendTelemetryEvent("feature_used", { feature: "commit_only" });
              vscode.window.showInformationMessage(
                "Smart Commit: Changes committed locally!",
              );
            }
            repo.inputBox.value = "";
            notifyAllViews({ commitText: "" });
          } catch (err) {
            vscode.window.showErrorMessage(
              `Smart Commit Push Error: ${err.message}`,
            );
          }
        },
      );
    },
  );

  // 13. Command: Commit Only (without push)
  const disposableCommitOnly = vscode.commands.registerCommand(
    "smartCommit.commitOnly",
    async (customMsg) => {
      try {
        const repo = getTargetRepository();
        if (!repo) {
          vscode.window.showErrorMessage("No active Git repository found.");
          return;
        }
        const cwd = repo.rootUri.fsPath;
        const hasStagedBefore = await hasStagedChanges(cwd);
        const guardResult = await runPreCommitSafetyGuard(cwd, {
          willAutoStage: !hasStagedBefore,
        });
        if (guardResult !== "proceed") return;

        let commitMsg = (customMsg || (repo.inputBox && repo.inputBox.value) || "").trim();
        if (!commitMsg) {
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: "Smart Git: Generating commit message with AI...",
              cancellable: false,
            },
            async (progress) => {
              try {
                if (!(await hasStagedChanges(cwd))) {
                  await runGit(["add", "-A"], cwd);
                }
                commitMsg = await generateCommitMessage(repo, false, progress);
                if (commitMsg && repo.inputBox) {
                  repo.inputBox.value = commitMsg;
                }
              } catch (e) {
                vscode.window.showErrorMessage(`Smart Git AI Error: ${e.message}`);
              }
            },
          );
        }
        if (!commitMsg) {
          vscode.window.showWarningMessage(
            "Smart Git: Please enter or generate a commit message first.",
          );
          return;
        }

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Smart Git: Committing changes locally...",
            cancellable: false,
          },
          async () => {
            if (!(await hasStagedChanges(cwd))) {
              await runGit(["add", "-A"], cwd);
            }
            await runGit(["commit", "-m", commitMsg], cwd);
            repo.inputBox.value = "";
            sendTelemetryEvent("feature_used", { feature: "commit_only" });
            vscode.window.showInformationMessage(
              "Smart Git: Successfully committed changes!",
            );
            notifyAllViews({ commitText: "" });
          },
        );
      } catch (err) {
        vscode.window.showErrorMessage(
          `Smart Git Commit Error: ${err.message}`,
        );
      }
    },
  );

  // 14. Command: Push Commits to Remote (with auto-upstream)
  const disposablePushCommits = vscode.commands.registerCommand(
    "smartCommit.pushCommits",
    async () => {
      try {
        const repo = getTargetRepository();
        if (!repo) {
          vscode.window.showErrorMessage("No active Git repository found.");
          return;
        }
        const cwd = repo.rootUri.fsPath;
        let branch = "HEAD";
        try {
          branch = (
            await runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd)
          ).trim();
        } catch (e) {}

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Smart Git: Pushing commits on '${branch}' to remote...`,
            cancellable: false,
          },
          async () => {
            try {
              await runGit(["push"], cwd);
              vscode.window.showInformationMessage(
                `Smart Git: Successfully pushed commits to remote!`,
              );
            } catch (err) {
              const errLower = (err.message || "").toLowerCase();
              if (
                errLower.includes("no upstream branch") ||
                errLower.includes("has no upstream") ||
                errLower.includes("upstream")
              ) {
                await runGit(["push", "--set-upstream", "origin", branch], cwd);
                vscode.window.showInformationMessage(
                  `Smart Git: Pushed commits and set upstream to 'origin/${branch}'!`,
                );
              } else {
                throw err;
              }
            }
            if (globalNotifyAllViews) globalNotifyAllViews();
            else if (actionsViewProvider) actionsViewProvider.updateState();
          },
        );
      } catch (err) {
        vscode.window.showErrorMessage(
          `Smart Git Push Error: ${err.message}`,
        );
      }
    },
  );

  // 15. Command: Undo Last Commit (Soft Reset)
  const disposableUndoCommit = vscode.commands.registerCommand(
    "smartCommit.undoCommit",
    async () => {
      try {
        const repo = getTargetRepository();
        if (!repo) {
          vscode.window.showErrorMessage("No active Git repository found.");
          return;
        }
        const cwd = repo.rootUri.fsPath;

        let lastMsg = "";
        let shortHash = "";
        try {
          lastMsg = (
            await runGit(["log", "-1", "--pretty=format:%B"], cwd)
          ).trim();
          shortHash = (
            await runGit(["log", "-1", "--pretty=format:%h"], cwd)
          ).trim();
        } catch (e) {
          vscode.window.showWarningMessage("Smart Git: No commits found to undo.");
          return;
        }

        await runGit(["reset", "--soft", "HEAD~1"], cwd);

        if (repo.inputBox) {
          repo.inputBox.value = lastMsg;
        }

        sendTelemetryEvent("feature_used", { feature: "undo_commit" });
        vscode.window.showInformationMessage(
          `Smart Git: Undid commit [${shortHash || "HEAD"}]! Changes are staged & message restored to edit or regenerate with AI.`,
        );

        notifyAllViews({ commitText: lastMsg });
      } catch (err) {
        vscode.window.showErrorMessage(
          `Smart Git Undo Error: ${err.message}`,
        );
      }
    },
  );

  // 16. Command: Switch / Checkout Branch
  const disposableSwitchBranch = vscode.commands.registerCommand(
    "smartCommit.switchBranch",
    async (arg) => {
      const repo = getTargetRepository(arg);
      if (!repo) {
        vscode.window.showErrorMessage("No active Git repository found.");
        return;
      }

      const cwd = repo.rootUri.fsPath;
      let currentBranch = "HEAD";
      try {
        currentBranch = (
          await runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd)
        ).trim();
      } catch (e) {}

      let branchesOutput = "";
      try {
        branchesOutput = await runGit(
          ["branch", "-a", "--sort=-committerdate"],
          cwd,
        );
      } catch (e) {
        vscode.window.showErrorMessage(
          `Smart Git: Could not list branches: ${e.message}`,
        );
        return;
      }

      const lines = branchesOutput.split("\n");
      const branchItems = [];
      const seen = new Set();

      for (const line of lines) {
        let raw = line.trim();
        if (!raw || raw.includes("->")) continue;
        const isCurrent = raw.startsWith("*");
        if (isCurrent) raw = raw.substring(1).trim();

        let branchName = raw;
        let isRemote = false;
        if (branchName.startsWith("remotes/origin/")) {
          branchName = branchName.replace(/^remotes\/origin\//, "");
          isRemote = true;
        } else if (branchName.startsWith("remotes/")) {
          branchName = branchName.replace(/^remotes\/[^\/]+\//, "");
          isRemote = true;
        }

        if (seen.has(branchName)) continue;
        seen.add(branchName);

        if (branchName === currentBranch) {
          branchItems.unshift({
            label: `$(check) ${branchName}`,
            description: "Current branch",
            branchName,
            isCurrent: true,
          });
        } else {
          branchItems.push({
            label: isRemote
              ? `$(cloud) ${branchName}`
              : `$(git-branch) ${branchName}`,
            description: isRemote ? "Remote branch" : "Local branch",
            branchName,
            isCurrent: false,
          });
        }
      }

      branchItems.push({
        label: "$(plus) Create new branch...",
        description: "Create and switch to a new branch",
        isNew: true,
      });

      const picked = await vscode.window.showQuickPick(branchItems, {
        title: `Smart Git: Switch Branch (${path.basename(cwd)})`,
        placeHolder: `Currently on "${currentBranch}". Select a branch to checkout:`,
      });

      if (!picked || picked.isCurrent) return;

      if (picked.isNew) {
        const newBranchName = await vscode.window.showInputBox({
          title: "Smart Git: Create & Checkout New Branch",
          prompt: "Enter the new branch name",
          placeHolder: "e.g. feat/login, fix/issue-123",
          validateInput: (v) => {
            if (!v || !v.trim()) return "Branch name cannot be empty";
            if (/\s/.test(v)) return "Branch name cannot contain spaces";
            return null;
          },
        });
        if (!newBranchName || !newBranchName.trim()) return;

        try {
          await runGit(["checkout", "-b", newBranchName.trim()], cwd);
          vscode.window.showInformationMessage(
            `Smart Git: Created and switched to new branch "${newBranchName.trim()}"!`,
          );
          notifyAllViews();
        } catch (err) {
          vscode.window.showErrorMessage(
            `Smart Git: Could not create branch: ${err.message}`,
          );
        }
        return;
      }

      try {
        await runGit(["checkout", picked.branchName], cwd);
        vscode.window.showInformationMessage(
          `Smart Git: Switched to branch "${picked.branchName}"!`,
        );
        notifyAllViews();
      } catch (err) {
        vscode.window.showErrorMessage(
          `Smart Git: Could not checkout "${picked.branchName}": ${err.message}`,
        );
      }
    },
  );

  // 17. Command: Add File or Folder to .gitignore (Explorer context menu, Palette, or Sidebar)
  const disposableAddToGitignore = vscode.commands.registerCommand(
    "smartCommit.addToGitignore",
    async (uriArg, multiUris) => {
      const repo = getTargetRepository(uriArg);
      if (!repo) {
        vscode.window.showErrorMessage("No active Git repository found.");
        return;
      }
      const cwd = repo.rootUri.fsPath;

      // Multi-select from VS Code Explorer context menu
      if (Array.isArray(multiUris) && multiUris.length > 1) {
        const patterns = [];
        const relPaths = [];
        for (const u of multiUris) {
          if (!u || !u.fsPath) continue;
          const rel = path.relative(cwd, u.fsPath).replace(/\\/g, "/");
          if (!rel || rel.startsWith("..")) continue;
          let isDir = false;
          try {
            isDir = fs.statSync(u.fsPath).isDirectory();
          } catch (e) {}
          patterns.push(isDir ? `${rel.replace(/\/+$/, "")}/` : rel);
          relPaths.push(rel);
        }
        if (patterns.length === 0) {
          vscode.window.showWarningMessage(
            "Smart Git: Selected items are outside the active Git repository.",
          );
          return;
        }
        const confirm = await vscode.window.showInformationMessage(
          `Smart Git: Add ${patterns.length} selected items to .gitignore?`,
          {
            modal: true,
            detail: `${patterns.slice(0, 8).map((p) => `• ${p}`).join("\n")}${patterns.length > 8 ? `\n• ...and ${patterns.length - 8} more` : ""}\n\nFiles stay safely on disk and are removed from Git tracking if staged.`,
          },
          "Add to .gitignore",
        );
        if (confirm !== "Add to .gitignore") return;
        const result = await applyGitignoreAndUntrack(cwd, patterns, relPaths);
        showGitignoreSuccessToast(result, patterns);
        return;
      }

      // Single URI from Explorer context menu
      if (uriArg && uriArg.fsPath) {
        const rel = path.relative(cwd, uriArg.fsPath).replace(/\\/g, "/");
        if (!rel || rel.startsWith("..")) {
          vscode.window.showWarningMessage(
            "Smart Git: Selected item is outside the active Git repository.",
          );
          return;
        }
        let isDir = false;
        try {
          isDir = fs.statSync(uriArg.fsPath).isDirectory();
        } catch (e) {}
        await promptAddToGitignore(cwd, rel, isDir);
        return;
      }

      // Invoked from Command Palette / Quick Menu: let user pick from pending changes, active editor, or custom pattern
      const pendingFiles = await getWorkingTreeStatusFiles(cwd).catch(() => []);
      const pickItems = [];
      const seen = new Set();

      const activeFsPath = vscode.window.activeTextEditor?.document?.uri?.fsPath;
      if (activeFsPath) {
        const activeRel = path.relative(cwd, activeFsPath).replace(/\\/g, "/");
        if (activeRel && !activeRel.startsWith("..")) {
          seen.add(activeRel);
          pickItems.push({
            label: `$(file) ${activeRel}`,
            description: "Currently open file",
            relPath: activeRel,
          });
        }
      }

      for (const f of pendingFiles) {
        if (seen.has(f.relPath)) continue;
        seen.add(f.relPath);
        pickItems.push({
          label: `$(file) ${f.relPath}`,
          description: f.status === "U" ? "Untracked" : f.isStaged ? "Staged" : "Modified",
          relPath: f.relPath,
        });
      }

      pickItems.push({
        label: "$(edit) Enter custom file or folder pattern...",
        description: "Type any path or glob (e.g. Test/, *.log, .env.local)",
        isCustom: true,
      });

      const chosen = await vscode.window.showQuickPick(pickItems, {
        title: "Smart Git: Select File or Folder to Add to .gitignore",
        placeHolder: "Pick a file to see file/folder/extension ignore options, or enter a custom pattern",
      });
      if (!chosen) return;

      if (chosen.isCustom) {
        const entered = await vscode.window.showInputBox({
          title: "Smart Git: Custom .gitignore Pattern",
          prompt: "Enter file, folder (ending with /), or glob pattern",
          placeHolder: "e.g. Test/, graphify-out/, *.log",
          ignoreFocusOut: true,
          validateInput: (v) => (!v || !v.trim() ? "Pattern cannot be empty" : null),
        });
        if (!entered || !entered.trim()) return;
        const result = await applyGitignoreAndUntrack(cwd, [entered.trim()], []);
        showGitignoreSuccessToast(result, [entered.trim()]);
        return;
      }

      await promptAddToGitignore(cwd, chosen.relPath, false);
    },
  );

  // 18. Command: Review Risky / Ignorable Files
  const disposableReviewRisky = vscode.commands.registerCommand(
    "smartCommit.reviewRiskyFiles",
    async (arg) => {
      const repo = getTargetRepository(arg);
      if (!repo) {
        vscode.window.showErrorMessage("No active Git repository found.");
        return;
      }
      const cwd = repo.rootUri.fsPath;
      const pendingFiles = await getWorkingTreeStatusFiles(cwd).catch(() => []);
      const findings = analyzeFilesForGitHygiene(cwd, pendingFiles, {
        largeFileThresholdBytes: getLargeFileWarningBytes(),
        allowedPaths: getAllowedHygienePaths(cwd),
      });
      await runInteractiveRiskyFilesReview(cwd, findings);
    },
  );

  context.subscriptions.push(
    statusBar,
    disposableQuickMenu,
    disposableToggleFast,
    disposableEnableFast,
    disposableDisableFast,
    disposableGenerate,
    disposableCommitAndPush,
    disposableCommitAndPushFromView,
    disposableSyncToBranch,
    disposableGeneratePR,
    disposableCompare,
    disposableSelectProvider,
    disposableSelectModel,
    disposableManageApiKeys,
    disposableSelectRepo,
    disposableCommitOnly,
    disposablePushCommits,
    disposableUndoCommit,
    disposableSwitchBranch,
    disposableAddToGitignore,
    disposableReviewRisky,
    viewDisposable1,
    viewDisposable2,
  );
}

class SmartGitViewProvider {
  constructor(extensionUri, options = {}) {
    this._extensionUri = extensionUri;
    this._view = null;
    this._onChangesCount =
      typeof options.onChangesCount === "function" ? options.onChangesCount : null;
    this._onDispose =
      typeof options.onDispose === "function" ? options.onDispose : null;
  }

  resolveWebviewView(webviewView, context, _token) {
    this._view = webviewView;

    if (typeof webviewView.onDidDispose === "function") {
      webviewView.onDidDispose(() => {
        this._view = null;
        if (this._onDispose) {
          this._onDispose();
        }
      });
    }

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this._extensionUri],
    };

    const iconUri = webviewView.webview.asWebviewUri(
      vscode.Uri.joinPath(this._extensionUri, "icon.png"),
    );

    webviewView.webview.html = this._getHtmlForWebview(
      webviewView.webview,
      iconUri,
    );

    webviewView.webview.onDidReceiveMessage(async (data) => {
      switch (data.command) {
        case "quickMenu":
          vscode.commands.executeCommand("smartCommit.quickMenu");
          break;
        case "generate":
          vscode.commands.executeCommand("smartCommit.generate");
          break;
        case "commitAndPush":
          vscode.commands.executeCommand("smartCommit.commitAndPushFromView", data.text);
          break;
        case "commitOnly":
          vscode.commands.executeCommand("smartCommit.commitOnly", data.text);
          break;
        case "undoCommit":
          vscode.commands.executeCommand("smartCommit.undoCommit");
          break;
        case "pushCommits":
        case "pushPending":
          vscode.commands.executeCommand("smartCommit.pushCommits");
          break;
        case "selectRepo":
          vscode.commands.executeCommand("smartCommit.selectRepository");
          break;
        case "switchBranch":
          vscode.commands.executeCommand("smartCommit.switchBranch");
          break;
        case "stageFile": {
          try {
            const repo = getTargetRepository();
            if (!repo) break;
            const cwd = repo.rootUri.fsPath;
            await runGit(["add", "--", data.relPath], cwd);
            if (globalNotifyAllViews) globalNotifyAllViews();
            else this.updateState();
          } catch (err) {
            vscode.window.showErrorMessage(
              `Smart Git: Could not stage "${data.relPath}": ${err.message}`,
            );
          }
          break;
        }
        case "unstageFile": {
          try {
            const repo = getTargetRepository();
            if (!repo) break;
            const cwd = repo.rootUri.fsPath;
            try {
              await runGit(["restore", "--staged", "--", data.relPath], cwd);
            } catch (e) {
              await runGit(["reset", "HEAD", "--", data.relPath], cwd);
            }
            if (globalNotifyAllViews) globalNotifyAllViews();
            else this.updateState();
          } catch (err) {
            vscode.window.showErrorMessage(
              `Smart Git: Could not unstage "${data.relPath}": ${err.message}`,
            );
          }
          break;
        }
        case "discardFile": {
          try {
            const repo = getTargetRepository();
            if (!repo) break;
            const cwd = repo.rootUri.fsPath;
            const fileName = path.basename(data.relPath);
            const answer = await vscode.window.showWarningMessage(
              `Are you sure you want to discard changes in "${fileName}"? This cannot be undone.`,
              { modal: true },
              "Discard Changes",
            );
            if (answer !== "Discard Changes") break;

            if (data.status === "U") {
              const fullPath = path.join(cwd, data.relPath);
              if (fs.existsSync(fullPath)) {
                fs.rmSync(fullPath, { recursive: true, force: true });
              }
            } else {
              try {
                await runGit(
                  ["restore", "--staged", "--worktree", "--", data.relPath],
                  cwd,
                );
              } catch (e) {
                await runGit(["checkout", "HEAD", "--", data.relPath], cwd);
              }
            }
            vscode.window.showInformationMessage(
              `Smart Git: Discarded changes in "${fileName}".`,
            );
            if (globalNotifyAllViews) globalNotifyAllViews();
            else this.updateState();
          } catch (err) {
            vscode.window.showErrorMessage(
              `Smart Git: Could not discard "${data.relPath}": ${err.message}`,
            );
          }
          break;
        }
        case "stageAll": {
          try {
            const repo = getTargetRepository();
            if (!repo) break;
            const cwd = repo.rootUri.fsPath;
            await runGit(["add", "-A"], cwd);
            if (globalNotifyAllViews) globalNotifyAllViews();
            else this.updateState();
          } catch (err) {
            vscode.window.showErrorMessage(
              `Smart Git: Could not stage all: ${err.message}`,
            );
          }
          break;
        }
        case "discardAll": {
          try {
            const repo = getTargetRepository();
            if (!repo) break;
            const cwd = repo.rootUri.fsPath;
            const answer = await vscode.window.showWarningMessage(
              `Are you sure you want to DISCARD ALL changes across all files? This cannot be undone.`,
              { modal: true },
              "Discard All Changes",
            );
            if (answer !== "Discard All Changes") break;

            try {
              await runGit(["restore", "--staged", "--worktree", "."], cwd);
            } catch (e) {
              await runGit(["checkout", "HEAD", "--", "."], cwd);
            }
            try {
              await runGit(["clean", "-fd"], cwd);
            } catch (e) {}

            vscode.window.showInformationMessage(
              "Smart Git: Discarded all changes.",
            );
            if (globalNotifyAllViews) globalNotifyAllViews();
            else this.updateState();
          } catch (err) {
            vscode.window.showErrorMessage(
              `Smart Git: Could not discard all: ${err.message}`,
            );
          }
          break;
        }
        case "openFile":
          try {
            const repo = getTargetRepository();
            if (!repo) break;
            const cwd = repo.rootUri.fsPath;
            const filePath = path.join(cwd, data.relPath);
            const fileUri = vscode.Uri.file(filePath);

            if (fs.existsSync(filePath)) {
              const doc = await vscode.workspace.openTextDocument(fileUri);
              await vscode.window.showTextDocument(doc, { preview: true });
            } else {
              vscode.window.showWarningMessage(
                `Smart Git: File not found on disk: ${data.relPath}`,
              );
            }
          } catch (err) {
            vscode.window.showErrorMessage(
              `Smart Git: Could not open file: ${err.message}`,
            );
          }
          break;
        case "openDiff":
          try {
            const repo = getTargetRepository();
            if (!repo) break;
            const cwd = repo.rootUri.fsPath;
            const filePath = path.join(cwd, data.relPath);
            const fileUri = vscode.Uri.file(filePath);

            if (data.status === "U" || data.status === "D") {
              if (fs.existsSync(filePath)) {
                const doc = await vscode.workspace.openTextDocument(fileUri);
                await vscode.window.showTextDocument(doc, { preview: true });
              }
            } else {
              let openedDiff = false;
              try {
                const gitExtension = vscode.extensions.getExtension("vscode.git");
                const gitApi = gitExtension?.exports?.getAPI(1);
                if (gitApi && gitApi.toGitUri) {
                  const headUri = gitApi.toGitUri(fileUri, "HEAD");
                  const title = `${path.basename(data.relPath)} (Working Tree)`;
                  await vscode.commands.executeCommand(
                    "vscode.diff",
                    headUri,
                    fileUri,
                    title,
                  );
                  openedDiff = true;
                }
              } catch (e) {}

              if (!openedDiff && fs.existsSync(filePath)) {
                const doc = await vscode.workspace.openTextDocument(fileUri);
                await vscode.window.showTextDocument(doc, { preview: true });
              }
            }
          } catch (err) {
            vscode.window.showErrorMessage(
              `Smart Git: Could not open diff: ${err.message}`,
            );
          }
          break;
        case "updateCommitText":
          try {
            const repo = getTargetRepository();
            if (repo && repo.inputBox) {
              repo.inputBox.value = data.text || "";
            }
          } catch (e) {}
          break;
        case "syncBranch":
          vscode.commands.executeCommand("smartCommit.syncToBranch");
          break;
        case "generatePR":
          vscode.commands.executeCommand("smartCommit.generatePR");
          break;
        case "compare":
          vscode.commands.executeCommand("smartCommit.compareBranches");
          break;
        case "toggleFastMode":
          vscode.commands.executeCommand("smartCommit.toggleFastPush");
          break;
        case "selectProvider":
          vscode.commands.executeCommand("smartCommit.selectProvider");
          break;
        case "selectModel":
          vscode.commands.executeCommand("smartCommit.selectModel");
          break;
        case "manageApiKeys":
          vscode.commands.executeCommand("smartCommit.manageApiKeys");
          break;
        case "copyText":
          if (data.text) {
            await vscode.env.clipboard.writeText(String(data.text));
            vscode.window.setStatusBarMessage("Smart Git: Copied to clipboard", 2000);
          }
          break;
        case "ignoreFile": {
          try {
            const repo = getTargetRepository();
            if (!repo || !data.relPath) break;
            await promptAddToGitignore(repo.rootUri.fsPath, data.relPath, false);
          } catch (err) {
            vscode.window.showErrorMessage(
              `Smart Git: Could not add "${data.relPath}" to .gitignore: ${err.message}`,
            );
          }
          break;
        }
        case "revealInOS": {
          try {
            const repo = getTargetRepository();
            if (!repo || !data.relPath) break;
            const fullPath = path.join(repo.rootUri.fsPath, data.relPath);
            if (fs.existsSync(fullPath)) {
              await vscode.commands.executeCommand(
                "revealFileInOS",
                vscode.Uri.file(fullPath),
              );
            } else {
              const parentDir = path.dirname(fullPath);
              if (fs.existsSync(parentDir)) {
                await vscode.commands.executeCommand(
                  "revealFileInOS",
                  vscode.Uri.file(parentDir),
                );
              } else {
                vscode.window.showWarningMessage(
                  `Smart Git: Path not found on disk: ${data.relPath}`,
                );
              }
            }
          } catch (err) {
            vscode.window.showErrorMessage(
              `Smart Git: Could not open in file explorer: ${err.message}`,
            );
          }
          break;
        }
        case "reviewRiskyFiles":
          vscode.commands.executeCommand("smartCommit.reviewRiskyFiles");
          break;
        case "refresh":
          this.updateState();
          break;
      }
    });

    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        this.updateState();
      }
    });

    this.updateState();
  }

  async updateState(extra = {}) {
    if (!this._view) return;
    const provider = getSetting("provider") || "gemini";
    const isFast = getSetting("confirmBeforePush") === false;

    let branch = "HEAD";
    let stagedCount = 0;
    let unstagedCount = 0;
    let outgoingCommits = [];
    let outgoingCount = 0;
    let commitText = extra.commitText !== undefined ? extra.commitText : "";
    let repoName = "";
    let repoCount = 1;
    const files = [];

    try {
      const gitExtension = vscode.extensions.getExtension("vscode.git");
      if (gitExtension && gitExtension.isActive) {
        const api = gitExtension.exports?.getAPI?.(1);
        if (api && api.repositories) {
          repoCount = api.repositories.length;
        }
      }
      const repo = getTargetRepository();
      if (repo) {
        repoName = path.basename(repo.rootUri.fsPath);
        const cwd = repo.rootUri.fsPath;
        branch = (
          await runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd)
        ).trim();
        if (extra.commitText === undefined && repo.inputBox) {
          commitText = repo.inputBox.value || "";
        }
        // Retrieve outgoing (unpushed) commits
        try {
          let logStr = "";
          try {
            logStr = (
              await runGit(
                [
                  "log",
                  "@{u}..HEAD",
                  "--pretty=format:%H%x1f%h%x1f%s%x1f%ar%x1f%an%x1f%B%x1e",
                ],
                cwd,
              )
            ).trim();
          } catch (err1) {
            try {
              logStr = (
                await runGit(
                  [
                    "log",
                    `origin/${branch}..HEAD`,
                    "--pretty=format:%H%x1f%h%x1f%s%x1f%ar%x1f%an%x1f%B%x1e",
                  ],
                  cwd,
                )
              ).trim();
            } catch (err2) {
              const remotes = (
                await runGit(["remote"], cwd).catch(() => "")
              ).trim();
              if (remotes) {
                for (const base of [
                  "origin/main",
                  "origin/master",
                  "origin/HEAD",
                ]) {
                  try {
                    logStr = (
                      await runGit(
                        [
                          "log",
                          `${base}..HEAD`,
                          "--pretty=format:%H%x1f%h%x1f%s%x1f%ar%x1f%an%x1f%B%x1e",
                        ],
                        cwd,
                      )
                    ).trim();
                    if (logStr) break;
                  } catch (e3) {}
                }
              }
            }
          }

          if (logStr) {
            const rawChunks = logStr.split("\x1e").filter(Boolean);
            outgoingCommits = rawChunks.map((chunk) => {
              const parts = chunk.split("\x1f");
              const hash = parts[0] || "";
              const shortHash = parts[1] || (hash ? hash.substring(0, 7) : "");
              const subject = parts[2] || "";
              const time = parts[3] || "";
              const author = parts[4] || "";
              const fullMsg = parts[5] || subject;
              return {
                hash,
                shortHash,
                subject,
                time,
                author,
                fullMsg: fullMsg.trim(),
              };
            });
            outgoingCount = outgoingCommits.length;
          }
        } catch (e) {}

        const stat = await runGit(["status", "--porcelain=v1", "-u"], cwd);
        const lines = stat.split(/\r?\n/).filter((l) => l.length >= 4);
        lines.forEach((l) => {
          const x = l[0];
          const y = l[1];
          if (x !== " " && x !== "?") stagedCount++;
          if (y !== " " || x === "?") unstagedCount++;

          let relPath = l.substring(3).trim();
          if (relPath.includes(" -> ")) {
            relPath = relPath.split(" -> ")[1];
          }
          if (relPath.startsWith('"') && relPath.endsWith('"')) {
            relPath = relPath.slice(1, -1);
          }
          relPath = relPath.replace(/\\/g, "/");

          let status = "M";
          let isStaged = false;

          if (x === "?" || y === "?") {
            status = "U";
            isStaged = false;
          } else if (x === "A" || y === "A") {
            status = "A";
            isStaged = (x === "A");
          } else if (x === "D" || y === "D") {
            status = "D";
            isStaged = (x === "D");
          } else if (x === "R" || y === "R") {
            status = "R";
            isStaged = true;
          } else {
            status = "M";
            isStaged = (x !== " ");
          }

          const fileName = path.basename(relPath);
          const dirName = path.dirname(relPath);

          files.push({
            fileName,
            dirName: dirName === "." ? "" : dirName,
            relPath,
            status,
            isStaged,
          });
        });

        // Attach instant local hygiene findings (<5 ms) so the sidebar can surface risky files
        if (getSetting("preCommitGuard") !== false && files.length > 0) {
          const findings = analyzeFilesForGitHygiene(cwd, files, {
            largeFileThresholdBytes: getLargeFileWarningBytes(),
            allowedPaths: getAllowedHygienePaths(cwd),
          });
          const riskByPath = new Map(findings.map((f) => [f.path, f]));
          for (const f of files) {
            const hit = riskByPath.get(f.relPath);
            if (hit) {
              f.risk = {
                severity: hit.severity,
                badge: hit.badge,
                reason: hit.reason,
                suggestedRule: hit.suggestedRule,
              };
            }
          }
        }
      }
    } catch (e) {}

    const providerLabels = {
      gemini: "Gemini",
      "vscode-lm": "IDE AI",
      groq: "Groq",
      ollama: "Ollama",
      claude: "Claude",
      openai: "OpenAI",
      openrouter: "OpenRouter",
      deepseek: "DeepSeek",
      grok: "Grok",
      custom: "Custom",
    };

    const activeModel = getSelectedModelForProvider(provider);
    const activeModelShort = formatShortModelLabel(provider, activeModel);

    if (this._onChangesCount) {
      this._onChangesCount(files.length, repoName);
    }

    this._view.webview.postMessage({
      type: "update",
      provider: providerLabels[provider] || provider,
      providerFull: getProviderDisplayName(provider),
      model: activeModel || "Auto",
      modelShort: activeModelShort,
      isFast,
      repoName,
      repoCount,
      branch,
      stagedCount,
      unstagedCount,
      outgoingCount,
      outgoingCommits,
      commitText,
      files,
    });
  }

  _getHtmlForWebview(webview, iconUri = "") {
    const nonce = crypto.randomBytes(16).toString("hex");
    const cspSource = webview ? webview.cspSource : "";
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    :root {
      --sg-radius-sm: 6px;
      --sg-radius-md: 8px;
      --sg-radius-lg: 10px;
      --sg-border: var(--vscode-panel-border, rgba(128, 128, 128, 0.22));
      --sg-border-subtle: color-mix(in srgb, var(--vscode-foreground) 10%, transparent);
      --sg-border-hover: color-mix(in srgb, var(--vscode-foreground) 22%, transparent);
      --sg-surface: color-mix(in srgb, var(--vscode-editor-background) 82%, var(--vscode-sideBar-background, transparent));
      --sg-surface-elevated: color-mix(in srgb, var(--vscode-foreground) 4%, var(--vscode-editor-background));
      --sg-muted: var(--vscode-descriptionForeground, rgba(128, 128, 128, 0.85));
      --sg-transition: 0.16s cubic-bezier(0.22, 1, 0.36, 1);
    }

    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }

    body {
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background: transparent;
      padding: 12px 10px 10px;
      user-select: none;
      -webkit-font-smoothing: antialiased;
    }

    ::-webkit-scrollbar {
      width: 5px;
      height: 5px;
    }
    ::-webkit-scrollbar-track {
      background: transparent;
    }
    ::-webkit-scrollbar-thumb {
      background: color-mix(in srgb, var(--vscode-foreground) 18%, transparent);
      border-radius: 99px;
    }
    ::-webkit-scrollbar-thumb:hover {
      background: color-mix(in srgb, var(--vscode-foreground) 32%, transparent);
    }

    /* Top Cockpit Header */
    .header-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 11px;
    }
    .brand-group {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1;
    }
    .brand-icon {
      width: 22px;
      height: 22px;
      border-radius: 6px;
      object-fit: cover;
      cursor: pointer;
      border: 1px solid var(--sg-border-subtle);
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.16);
      transition: transform var(--sg-transition), box-shadow var(--sg-transition);
      flex-shrink: 0;
    }
    .brand-icon:hover {
      transform: translateY(-1px) scale(1.04);
      box-shadow: 0 4px 10px rgba(0, 0, 0, 0.22);
    }
    .ai-capsule {
      display: inline-flex;
      align-items: center;
      border-radius: 99px;
      background: var(--sg-surface-elevated);
      border: 1px solid var(--vscode-contrastBorder, var(--sg-border-subtle));
      overflow: hidden;
      min-width: 0;
      max-width: 100%;
      transition: border-color var(--sg-transition), box-shadow var(--sg-transition);
    }
    .ai-capsule:hover {
      border-color: var(--sg-border-hover);
    }
    .ai-seg {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 5px 7px;
      font-size: 11px;
      line-height: 1;
      color: var(--vscode-foreground);
      cursor: pointer;
      white-space: nowrap;
      overflow: hidden;
      transition: background var(--sg-transition), color var(--sg-transition);
    }
    .ai-seg:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .ai-seg-provider {
      flex-shrink: 0;
      padding-left: 8px;
    }
    .ai-seg-model {
      min-width: 0;
      color: var(--sg-muted);
      padding-right: 8px;
    }
    .ai-seg-model:hover {
      color: var(--vscode-textLink-foreground);
    }
    .ai-seg-divider {
      width: 1px;
      height: 13px;
      background: var(--sg-border-subtle);
      flex-shrink: 0;
    }
    .model-value {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 10px;
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11px;
      line-height: 1;
      padding: 5px 8px;
      border-radius: 99px;
      background: var(--sg-surface-elevated);
      color: var(--vscode-foreground);
      cursor: pointer;
      border: 1px solid var(--vscode-contrastBorder, var(--sg-border-subtle));
      transition: background var(--sg-transition), border-color var(--sg-transition), transform var(--sg-transition), box-shadow var(--sg-transition);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .pill:hover {
      background: var(--vscode-list-hoverBackground);
      border-color: var(--sg-border-hover);
      transform: translateY(-1px);
    }
    .pill:active {
      transform: translateY(0);
    }
    .pill-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #10b981;
      box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.2);
      flex-shrink: 0;
    }
    .pill-label {
      color: var(--sg-muted);
      font-size: 10px;
      font-weight: 500;
    }
    .pill-value {
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .pill-chevron {
      opacity: 0.6;
      flex-shrink: 0;
    }
    .pill-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .pill-safe {
      background: rgba(37, 99, 235, 0.12);
      border-color: rgba(59, 130, 246, 0.35);
      color: var(--vscode-textLink-foreground, #3b82f6);
      font-weight: 600;
    }
    .pill-safe:hover {
      background: rgba(37, 99, 235, 0.2);
      border-color: rgba(59, 130, 246, 0.55);
    }
    .pill-fast {
      background: rgba(217, 119, 6, 0.14);
      border-color: rgba(245, 158, 11, 0.4);
      color: var(--vscode-editorWarning-foreground, #d97706);
      font-weight: 600;
    }
    .pill-fast:hover {
      background: rgba(217, 119, 6, 0.22);
      border-color: rgba(245, 158, 11, 0.6);
    }

    /* Unified Commit Composer Card */
    .composer-card {
      margin-bottom: 10px;
      border-radius: var(--sg-radius-md);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--sg-border));
      box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.06);
      overflow: hidden;
      transition: border-color var(--sg-transition), box-shadow var(--sg-transition);
    }
    .composer-card:focus-within {
      border-color: var(--vscode-focusBorder);
      box-shadow: 0 0 0 1px var(--vscode-focusBorder);
    }
    .commit-textarea {
      width: 100%;
      min-height: 152px;
      height: 196px;
      padding: 10px 11px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
      line-height: 1.5;
      background: transparent;
      color: var(--vscode-input-foreground);
      border: none;
      resize: vertical;
      outline: none;
      user-select: text;
      display: block;
    }
    .commit-textarea::placeholder {
      color: var(--vscode-input-placeholderForeground, var(--sg-muted));
      opacity: 0.8;
    }
    .commit-box-footer {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 5px 10px;
      font-size: 10px;
      color: var(--sg-muted);
      background: color-mix(in srgb, var(--vscode-foreground) 3%, transparent);
      border-top: 1px solid var(--sg-border-subtle);
    }
    .composer-meta {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .header-limit-warn {
      color: var(--vscode-editorWarning-foreground, #d97706);
      font-weight: 600;
    }
    .composer-links {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .micro-link {
      background: transparent;
      border: none;
      font-family: inherit;
      font-size: 10px;
      font-weight: 500;
      color: var(--sg-muted);
      cursor: pointer;
      padding: 1px 4px;
      border-radius: 4px;
      transition: color var(--sg-transition), background var(--sg-transition);
    }
    .micro-link:hover {
      color: var(--vscode-foreground);
      background: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, 0.16));
    }

    /* Luxury Primary & Split Action Buttons */
    .hero-btn {
      width: 100%;
      position: relative;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 10px 12px;
      border-radius: var(--sg-radius-md);
      border: 1px solid var(--vscode-contrastBorder, rgba(255, 255, 255, 0.12));
      cursor: pointer;
      margin-bottom: 7px;
      background-color: var(--vscode-button-background);
      background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.11) 0%, rgba(255, 255, 255, 0) 100%);
      color: var(--vscode-button-foreground);
      font-family: inherit;
      font-weight: 600;
      font-size: 12px;
      letter-spacing: 0.1px;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.16), 0 2px 6px rgba(0, 0, 0, 0.16);
      transition: background-color var(--sg-transition), transform var(--sg-transition), box-shadow var(--sg-transition), border-color var(--sg-transition);
    }
    .hero-btn:hover {
      background-color: var(--vscode-button-hoverBackground);
      transform: translateY(-1px);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 4px 12px rgba(0, 0, 0, 0.22);
    }
    .hero-btn:active {
      transform: translateY(0) scale(0.99);
      box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.18);
    }
    .btn-main {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
    }
    .btn-svg {
      flex-shrink: 0;
      vertical-align: middle;
    }
    .hero-btn-sub {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 10px;
      font-weight: 400;
      opacity: 0.86;
      margin-top: 3px;
    }
    .kbd-chip {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 9px;
      padding: 1px 5px;
      border-radius: 4px;
      background: rgba(255, 255, 255, 0.16);
      border: 1px solid rgba(255, 255, 255, 0.18);
      line-height: 1.3;
    }
    .kbd-chip-muted {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 9px;
      padding: 1px 5px;
      border-radius: 4px;
      color: var(--sg-muted);
      background: color-mix(in srgb, var(--vscode-foreground) 6%, transparent);
      border: 1px solid var(--sg-border-subtle);
      line-height: 1.3;
    }
    .btn-commit-push {
      background-color: #0d7a70;
      background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.13) 0%, rgba(0, 0, 0, 0.06) 100%);
      border-color: rgba(20, 184, 166, 0.35);
      color: #ffffff;
    }
    .btn-commit-push:hover {
      background-color: #0f8e82;
      border-color: rgba(45, 212, 191, 0.5);
    }
    .btn-commit-only {
      background-color: var(--sg-surface-elevated);
      background-image: none;
      border: 1px solid var(--vscode-contrastBorder, var(--sg-border));
      color: var(--vscode-foreground);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
    }
    .btn-commit-only:hover {
      background-color: var(--vscode-list-hoverBackground);
      border-color: var(--sg-border-hover);
      box-shadow: 0 3px 8px rgba(0, 0, 0, 0.12);
    }
    .btn-commit-only .hero-btn-sub {
      color: var(--sg-muted);
      opacity: 1;
    }
    .btn-row {
      display: grid;
      grid-template-columns: 1.15fr 0.85fr;
      gap: 7px;
      margin-bottom: 8px;
    }
    .btn-row .hero-btn {
      margin-bottom: 0;
      padding: 9px 8px;
    }

    /* Quick Cockpit Tool Grid */
    .grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
      margin-bottom: 11px;
    }
    .grid-btn {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 3px;
      text-align: center;
      padding: 8px 6px;
      border-radius: var(--sg-radius-md);
      background: var(--sg-surface);
      color: var(--vscode-foreground);
      border: 1px solid var(--vscode-contrastBorder, var(--sg-border-subtle));
      cursor: pointer;
      font-family: inherit;
      font-size: 11px;
      font-weight: 500;
      transition: background var(--sg-transition), border-color var(--sg-transition), transform var(--sg-transition), box-shadow var(--sg-transition);
    }
    .grid-btn:hover {
      background: var(--vscode-list-hoverBackground);
      border-color: var(--vscode-focusBorder);
      transform: translateY(-1px);
      box-shadow: 0 3px 8px rgba(0, 0, 0, 0.1);
    }
    .grid-btn:active {
      transform: translateY(0);
    }
    .grid-btn-full {
      grid-column: span 2;
      flex-direction: row;
      justify-content: space-between;
      padding: 8px 10px;
    }
    .grid-btn .btn-svg {
      opacity: 0.85;
    }
    .grid-btn:hover .btn-svg {
      opacity: 1;
      color: var(--vscode-textLink-foreground);
    }

    /* Luxury Section Cards (Outgoing & Changes) */
    .section-card {
      margin: 9px 0;
      border: 1px solid var(--vscode-contrastBorder, var(--sg-border-subtle));
      border-radius: var(--sg-radius-md);
      background: var(--sg-surface);
      overflow: hidden;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.06);
    }
    .section-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 7px 9px;
      cursor: pointer;
      user-select: none;
      background: color-mix(in srgb, var(--vscode-foreground) 3.5%, transparent);
      border-bottom: 1px solid var(--sg-border-subtle);
      transition: background var(--sg-transition);
    }
    .section-header:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .section-header-left {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .chevron {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: transform var(--sg-transition);
      opacity: 0.65;
    }
    .chevron.collapsed {
      transform: rotate(-90deg);
    }
    .section-title {
      font-size: 10.5px;
      font-weight: 700;
      letter-spacing: 0.65px;
      color: var(--sg-muted);
    }
    .count-badge {
      font-size: 10px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 99px;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
      min-width: 18px;
      text-align: center;
      transition: background var(--sg-transition), color var(--sg-transition);
    }
    .count-badge.is-active {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    .section-actions {
      display: flex;
      align-items: center;
      gap: 3px;
    }
    .header-icon-btn {
      background: transparent;
      border: 1px solid transparent;
      color: var(--vscode-foreground);
      opacity: 0.7;
      padding: 3px 4px;
      border-radius: 5px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: all var(--sg-transition);
    }
    .header-icon-btn:hover {
      opacity: 1;
      background: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, 0.16));
      border-color: var(--sg-border-subtle);
    }
    .header-icon-btn-success:hover {
      color: var(--vscode-gitDecoration-untrackedResourceForeground, #10b981);
      background: rgba(16, 185, 129, 0.14);
      border-color: rgba(16, 185, 129, 0.3);
    }
    .header-icon-btn-danger:hover {
      color: var(--vscode-gitDecoration-deletedResourceForeground, #ef4444);
      background: rgba(239, 68, 68, 0.14);
      border-color: rgba(239, 68, 68, 0.3);
    }
    .outgoing-push-btn {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 5px;
      padding: 2px 8px;
      font-family: inherit;
      font-size: 10.5px;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      cursor: pointer;
      transition: background var(--sg-transition), transform var(--sg-transition);
    }
    .outgoing-push-btn:hover {
      background: var(--vscode-button-hoverBackground);
      transform: translateY(-1px);
    }

    .outgoing-list, .files-list {
      max-height: 210px;
      overflow-y: auto;
      padding: 4px;
    }
    .outgoing-list.collapsed, .files-list.collapsed {
      display: none;
    }
    .empty-state {
      padding: 12px 10px;
      font-size: 11px;
      color: var(--sg-muted);
      text-align: center;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
    }

    /* Outgoing Commit Row */
    .commit-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 5px 7px;
      font-size: 11px;
      transition: background var(--sg-transition);
      gap: 7px;
      border-radius: var(--sg-radius-sm);
    }
    .commit-item:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .commit-item-left {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1;
      overflow: hidden;
      white-space: nowrap;
    }
    .commit-hash {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 10px;
      font-weight: 600;
      color: var(--vscode-textLink-foreground);
      background: color-mix(in srgb, var(--vscode-textLink-foreground) 12%, transparent);
      padding: 1px 5px;
      border-radius: 4px;
      flex-shrink: 0;
      cursor: pointer;
    }
    .commit-subject {
      font-weight: 500;
      color: var(--vscode-foreground);
      overflow: hidden;
      text-overflow: ellipsis;
      flex: 1;
    }
    .commit-time {
      font-size: 10px;
      color: var(--sg-muted);
      flex-shrink: 0;
    }
    .commit-actions {
      display: flex;
      align-items: center;
      gap: 3px;
      flex-shrink: 0;
    }
    .commit-action-btn-undo {
      background: rgba(217, 119, 6, 0.12);
      border: 1px solid rgba(245, 158, 11, 0.4);
      color: var(--vscode-editorWarning-foreground, #d97706);
      border-radius: 5px;
      padding: 2px 6px;
      font-family: inherit;
      font-size: 10px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 3px;
      transition: background var(--sg-transition), border-color var(--sg-transition);
    }
    .commit-action-btn-undo:hover {
      background: rgba(217, 119, 6, 0.24);
      border-color: rgba(245, 158, 11, 0.65);
    }

    /* Safety Guard Banner Strip */
    .safety-guard-strip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 7px;
      padding: 6px 9px;
      font-size: 11px;
      background: rgba(217, 119, 6, 0.11);
      border-bottom: 1px solid var(--sg-border-subtle);
      border-left: 3px solid var(--vscode-editorWarning-foreground, #d97706);
    }
    .safety-guard-strip.is-critical {
      background: rgba(220, 38, 38, 0.11);
      border-left-color: var(--vscode-editorError-foreground, #ef4444);
    }
    .safety-guard-left {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1;
    }
    .safety-guard-icon {
      flex-shrink: 0;
      color: var(--vscode-editorWarning-foreground, #d97706);
    }
    .safety-guard-strip.is-critical .safety-guard-icon {
      color: var(--vscode-editorError-foreground, #ef4444);
    }
    .safety-guard-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 600;
      font-size: 11px;
      color: var(--vscode-foreground);
    }
    .safety-guard-btn {
      background: rgba(217, 119, 6, 0.18);
      border: 1px solid rgba(245, 158, 11, 0.45);
      color: var(--vscode-editorWarning-foreground, #d97706);
      border-radius: 5px;
      padding: 2px 8px;
      font-family: inherit;
      font-size: 10px;
      font-weight: 600;
      cursor: pointer;
      flex-shrink: 0;
      transition: background var(--sg-transition), transform var(--sg-transition);
    }
    .safety-guard-btn:hover {
      background: rgba(217, 119, 6, 0.3);
      transform: translateY(-1px);
    }
    .safety-guard-strip.is-critical .safety-guard-btn {
      background: rgba(220, 38, 38, 0.16);
      border-color: rgba(239, 68, 68, 0.45);
      color: var(--vscode-editorError-foreground, #ef4444);
    }
    .safety-guard-strip.is-critical .safety-guard-btn:hover {
      background: rgba(220, 38, 38, 0.28);
    }

    /* Changed File Row with Hover-Reveal Action Dock */
    .file-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 5px 7px;
      cursor: pointer;
      font-size: 11.5px;
      transition: background var(--sg-transition);
      gap: 6px;
      border-radius: var(--sg-radius-sm);
    }
    .file-item:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .file-info {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1;
      overflow: hidden;
      white-space: nowrap;
    }
    .staged-dot {
      width: 5px;
      height: 5px;
      border-radius: 50%;
      flex-shrink: 0;
      background: var(--vscode-gitDecoration-untrackedResourceForeground, #10b981);
      box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.2);
    }
    .file-name {
      font-weight: 500;
      color: var(--vscode-foreground);
      overflow: hidden;
      text-overflow: ellipsis;
      flex-shrink: 0;
      max-width: 65%;
    }
    .file-info:hover .file-name {
      color: var(--vscode-textLink-foreground);
    }
    .file-path {
      font-size: 10px;
      color: var(--sg-muted);
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }
    .risk-pill {
      font-size: 9px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 99px;
      flex-shrink: 0;
      cursor: pointer;
      background: rgba(217, 119, 6, 0.14);
      color: var(--vscode-editorWarning-foreground, #d97706);
      border: 1px solid rgba(245, 158, 11, 0.35);
      transition: opacity var(--sg-transition), transform var(--sg-transition);
    }
    .risk-pill:hover {
      opacity: 0.9;
      transform: scale(1.03);
    }
    .risk-pill-critical {
      background: rgba(220, 38, 38, 0.14);
      color: var(--vscode-editorError-foreground, #ef4444);
      border-color: rgba(239, 68, 68, 0.42);
    }
    .file-right {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .file-actions {
      display: none;
      align-items: center;
      gap: 2px;
      padding: 1px 2px;
      border-radius: 5px;
      background: color-mix(in srgb, var(--vscode-editor-background) 80%, transparent);
      border: 1px solid var(--sg-border-subtle);
    }
    .file-item:hover .file-actions,
    .file-item:focus-within .file-actions {
      display: flex;
    }
    .file-action-btn {
      background: transparent;
      border: 1px solid transparent;
      color: var(--vscode-foreground);
      opacity: 0.78;
      cursor: pointer;
      padding: 3px 4px;
      border-radius: 4px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: all var(--sg-transition);
    }
    .file-action-btn:hover {
      opacity: 1;
      background: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, 0.2));
    }
    .file-action-btn-staged {
      color: var(--vscode-gitDecoration-untrackedResourceForeground, #10b981);
      opacity: 1;
    }
    .file-action-btn-staged:hover {
      color: var(--vscode-gitDecoration-deletedResourceForeground, #ef4444);
      background: rgba(239, 68, 68, 0.15);
    }
    .file-action-btn-stage:hover {
      color: var(--vscode-gitDecoration-untrackedResourceForeground, #10b981);
      background: rgba(16, 185, 129, 0.15);
    }
    .file-action-btn-discard:hover {
      color: var(--vscode-gitDecoration-deletedResourceForeground, #ef4444);
      background: rgba(239, 68, 68, 0.15);
    }
    .file-action-btn-ignore:hover {
      color: var(--vscode-editorWarning-foreground, #d97706);
      background: rgba(217, 119, 6, 0.16);
    }
    .file-action-btn-folder:hover {
      color: var(--vscode-textLink-foreground, #3b82f6);
      background: rgba(59, 130, 246, 0.15);
    }
    .status-badge {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 10.5px;
      font-weight: 700;
      width: 18px;
      height: 18px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border-radius: 4px;
      flex-shrink: 0;
      cursor: pointer;
      transition: opacity var(--sg-transition);
    }
    .status-badge:hover {
      opacity: 0.8;
    }
    .status-m {
      color: var(--vscode-gitDecoration-modifiedResourceForeground, #d97706);
      background: rgba(217, 119, 6, 0.12);
    }
    .status-u, .status-a {
      color: var(--vscode-gitDecoration-untrackedResourceForeground, #10b981);
      background: rgba(16, 185, 129, 0.12);
    }
    .status-d {
      color: var(--vscode-gitDecoration-deletedResourceForeground, #ef4444);
      background: rgba(239, 68, 68, 0.12);
    }
    .status-r {
      color: var(--vscode-gitDecoration-untrackedResourceForeground, #10b981);
      background: rgba(16, 185, 129, 0.12);
    }

    /* Bottom Cockpit Status Dock */
    .status-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 10.5px;
      color: var(--sg-muted);
      padding-top: 9px;
      margin-top: 2px;
      border-top: 1px solid var(--sg-border-subtle);
      flex-wrap: wrap;
      gap: 6px;
    }
    .status-group {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .status-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 6px;
      border-radius: 5px;
      background: color-mix(in srgb, var(--vscode-foreground) 4%, transparent);
      border: 1px solid transparent;
      transition: all var(--sg-transition);
    }
    .status-chip strong {
      color: var(--vscode-foreground);
      font-weight: 600;
    }
    .clickable {
      cursor: pointer;
    }
    .clickable:hover {
      background: var(--vscode-list-hoverBackground);
      border-color: var(--sg-border-subtle);
      color: var(--vscode-textLink-foreground);
    }
    .clickable:hover strong {
      color: var(--vscode-textLink-foreground);
    }
    .outgoing-pill-text {
      display: none;
      color: var(--vscode-textLink-foreground);
      font-weight: 600;
    }
  </style>
</head>
<body>
  <div class="header-bar">
    <div class="brand-group">
      ${iconUri ? `<img src="${iconUri}" class="brand-icon" id="brandIcon" alt="Logo" title="Smart Commit Generator AI — Click for Quick Menu" />` : ""}
      <div class="ai-capsule">
        <div class="ai-seg ai-seg-provider" id="providerPill" title="Click to switch active AI provider">
          <span class="pill-dot"></span>
          <span class="pill-value" id="providerText">Gemini</span>
          <svg class="pill-chevron" width="9" height="9" viewBox="0 0 16 16" fill="currentColor"><path d="M4.427 6.427l3.396 3.396a.25.25 0 0 0 .354 0l3.396-3.396A.25.25 0 0 0 11.396 6H4.604a.25.25 0 0 0-.177.427z"/></svg>
        </div>
        <span class="ai-seg-divider"></span>
        <div class="ai-seg ai-seg-model" id="modelPill" title="Click to choose AI model (remembered per provider)">
          <span class="model-value" id="modelText">gemini-3.8-flash</span>
          <svg class="pill-chevron" width="9" height="9" viewBox="0 0 16 16" fill="currentColor"><path d="M4.427 6.427l3.396 3.396a.25.25 0 0 0 .354 0l3.396-3.396A.25.25 0 0 0 11.396 6H4.604a.25.25 0 0 0-.177.427z"/></svg>
        </div>
      </div>
    </div>
    <div class="pill pill-safe" id="modePill" title="Click to toggle Safe / Fast Mode">
      <span class="pill-icon" id="modeIcon">
        <svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0c-.3 0-.6.1-.8.3L1.7 3.5C1.3 3.8 1 4.3 1 4.8v4.5c0 4.2 3.1 6.5 6.6 6.7h.8c3.5-.2 6.6-2.5 6.6-6.7V4.8c0-.5-.3-1-.7-1.3L8.8.3C8.6.1 8.3 0 8 0zm0 1.5l5 2.5v5.3c0 3.2-2.3 5-5 5.2-2.7-.2-5-2-5-5.2V4l5-2.5z"/></svg>
      </span>
      <span id="modeText">Safe Mode</span>
    </div>
  </div>

  <div class="composer-card">
    <textarea class="commit-textarea" id="commitText" placeholder="Click 'Generate Commit Message' below, or draft your commit message here..."></textarea>
    <div class="commit-box-footer">
      <div class="composer-meta">
        <span id="charCount">0 characters</span>
        <span id="headerLenIndicator" style="display:none;"></span>
      </div>
      <div class="composer-links">
        <button type="button" class="micro-link" id="btnCopyCommit" title="Copy commit message">Copy</button>
        <button type="button" class="micro-link" id="btnClear" title="Clear commit message">Clear</button>
      </div>
    </div>
  </div>

  <button type="button" class="hero-btn" id="btnGenerate">
    <div class="btn-main">
      <svg class="btn-svg" viewBox="0 0 16 16" width="15" height="15" fill="currentColor">
        <path d="M8 0.5l2 4.5 4.5 2-4.5 2-2 4.5-2-4.5-4.5-2 4.5-2 2-4.5zM13.5 10.5l1 2 2 1-2 1-1 2-1-2-2-1 2-1 1-2z"/>
      </svg>
      <span>Generate Commit Message</span>
    </div>
    <span class="hero-btn-sub">
      <span>Smart diff &amp; Conventional Commits</span>
      <span class="kbd-chip">Ctrl+Alt+G</span>
    </span>
  </button>

  <div class="btn-row">
    <button type="button" class="hero-btn btn-commit-push" id="btnCommitAndPush" title="Runs safety guard, stages, commits and pushes to remote">
      <div class="btn-main">
        <svg class="btn-svg" viewBox="0 0 16 16" width="15" height="15" fill="currentColor">
          <path d="M8 1l4 4.2h-2.8V10H6.8V5.2H4L8 1zM2 11h12c1.1 0 2 .9 2 2s-.9 2-2 2H2c-1.1 0-2-.9-2-2s.9-2 2-2z"/>
        </svg>
        <span>Commit &amp; Push</span>
      </div>
      <span class="hero-btn-sub"><span class="kbd-chip">Ctrl+Alt+P</span></span>
    </button>
    <button type="button" class="hero-btn btn-commit-only" id="btnCommitOnly" title="Runs safety guard and commits locally without pushing">
      <div class="btn-main">
        <svg class="btn-svg" viewBox="0 0 16 16" width="15" height="15" fill="currentColor">
          <path d="M8 2.5a5.5 5.5 0 0 0-5.3 4H0.5v2.5h2.2a5.5 5.5 0 0 0 10.6 0h2.2V6.5h-2.2a5.5 5.5 0 0 0-5.3-4zm-1 7.2l-2.6-2.6 1.4-1.4 1.2 1.2 3.4-3.4 1.4 1.4-4.8 4.8z"/>
        </svg>
        <span>Commit Only</span>
      </div>
      <span class="hero-btn-sub">Local commit</span>
    </button>
  </div>

  <div class="grid">
    <button type="button" class="grid-btn" id="btnSync" title="Dry-run conflict & security check before merging into target branch">
      <div class="btn-main">
        <svg class="btn-svg" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="4" cy="3.5" r="1.8"/>
          <circle cx="4" cy="12.5" r="1.8"/>
          <circle cx="12" cy="7.5" r="1.8"/>
          <path d="M4 5.3v5.4"/>
          <path d="M4 9.5c2.5 0 5-.8 6.2-2"/>
        </svg>
        <span>Safe Sync</span>
      </div>
      <span class="kbd-chip-muted">Ctrl+Alt+S</span>
    </button>
    <button type="button" class="grid-btn" id="btnPR" title="Generate GitHub Markdown PR summary and copy to clipboard">
      <div class="btn-main">
        <svg class="btn-svg" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="4" cy="3.5" r="1.8"/>
          <circle cx="4" cy="12.5" r="1.8"/>
          <circle cx="12" cy="12.5" r="1.8"/>
          <path d="M4 5.3v5.4"/>
          <path d="M12 10.7V7c0-1.7-1.3-3-3-3H6.8"/>
          <path d="M8.2 2.5L6.5 4l1.7 1.5"/>
        </svg>
        <span>Draft PR</span>
      </div>
      <span class="kbd-chip-muted">Clipboard</span>
    </button>
    <button type="button" class="grid-btn grid-btn-full" id="btnCompare" title="Compare working branch against target branch & analyze conflicts">
      <div class="btn-main">
        <svg class="btn-svg" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
          <rect x="2" y="2.5" width="5" height="11" rx="1.5"/>
          <rect x="9" y="2.5" width="5" height="11" rx="1.5"/>
          <line x1="4" y1="5.5" x2="5" y2="5.5"/>
          <line x1="11" y1="5.5" x2="12" y2="5.5"/>
        </svg>
        <span>Compare Branches &amp; Conflict Advisor</span>
      </div>
      <span class="kbd-chip-muted">Ctrl+Alt+C</span>
    </button>
  </div>

  <!-- Outgoing Commits Section -->
  <div class="section-card" id="outgoingContainer">
    <div class="section-header" id="outgoingToggle" title="Click to toggle outgoing commits list">
      <div class="section-header-left">
        <span class="chevron" id="outgoingChevron">
          <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor"><path d="M4.427 6.427l3.396 3.396a.25.25 0 0 0 .354 0l3.396-3.396A.25.25 0 0 0 11.396 6H4.604a.25.25 0 0 0-.177.427z"/></svg>
        </span>
        <span class="section-title">OUTGOING</span>
        <span class="count-badge" id="outgoingCountBadge">0</span>
      </div>
      <div class="section-actions">
        <button type="button" class="outgoing-push-btn" id="btnPushOutgoing" title="Push pending commits to remote" style="display:none;">
          <svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor">
            <path d="M8 1l4 4.2h-2.8V10H6.8V5.2H4L8 1zM2 11h12c1.1 0 2 .9 2 2s-.9 2-2 2H2c-1.1 0-2-.9-2-2s.9-2 2-2z"/>
          </svg>
          <span id="btnPushOutgoingText">Push</span>
        </button>
        <button type="button" class="header-icon-btn" id="btnRefreshOutgoing" title="Refresh outgoing commits">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M13.45 2.55a7 7 0 1 0 1.4 8.2.75.75 0 0 0-1.38-.58A5.5 5.5 0 1 1 12.37 3.63L10.5 5.5h4.75V.75l-1.8 1.8z"/></svg>
        </button>
      </div>
    </div>
    <div class="outgoing-list" id="outgoingList">
      <div class="empty-state">All commits synced with remote</div>
    </div>
  </div>

  <!-- Changed Files Section -->
  <div class="section-card" id="changesContainer">
    <div class="section-header" id="changesToggle" title="Click to toggle changed files list">
      <div class="section-header-left">
        <span class="chevron" id="changesChevron">
          <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor"><path d="M4.427 6.427l3.396 3.396a.25.25 0 0 0 .354 0l3.396-3.396A.25.25 0 0 0 11.396 6H4.604a.25.25 0 0 0-.177.427z"/></svg>
        </span>
        <span class="section-title">CHANGES</span>
        <span class="count-badge" id="changesCountBadge">0</span>
      </div>
      <div class="section-actions">
        <button type="button" class="header-icon-btn header-icon-btn-success" id="btnStageAll" title="Stage All Changes">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M8 2a.75.75 0 0 1 .75.75v4.5h4.5a.75.75 0 0 1 0 1.5h-4.5v4.5a.75.75 0 0 1-1.5 0v-4.5h-4.5a.75.75 0 0 1 0-1.5h4.5v-4.5A.75.75 0 0 1 8 2z"/></svg>
        </button>
        <button type="button" class="header-icon-btn header-icon-btn-danger" id="btnDiscardAll" title="Discard All Changes...">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M4.5 3.5a.75.75 0 0 0-1.28-.53l-3 3a.75.75 0 0 0 0 1.06l3 3a.75.75 0 0 0 1.28-.53V7.75h4.75a4.5 4.5 0 0 1 4.5 4.5v.75a.75.75 0 0 0 1.5 0v-.75a6 6 0 0 0-6-6H4.5V3.5z"/></svg>
        </button>
        <button type="button" class="header-icon-btn" id="btnRefreshFiles" title="Refresh changed files">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M13.45 2.55a7 7 0 1 0 1.4 8.2.75.75 0 0 0-1.38-.58A5.5 5.5 0 1 1 12.37 3.63L10.5 5.5h4.75V.75l-1.8 1.8z"/></svg>
        </button>
      </div>
    </div>
    <div class="safety-guard-strip" id="safetyGuardStrip" style="display:none;">
      <div class="safety-guard-left">
        <svg class="safety-guard-icon" width="13" height="13" viewBox="0 0 16 16" fill="currentColor">
          <path d="M8 0c-.3 0-.6.1-.8.3L1.7 3.5C1.3 3.8 1 4.3 1 4.8v4.5c0 4.2 3.1 6.5 6.6 6.7h.8c3.5-.2 6.6-2.5 6.6-6.7V4.8c0-.5-.3-1-.7-1.3L8.8.3C8.6.1 8.3 0 8 0zm-.75 4.25h1.5v4.5h-1.5v-4.5zm0 6h1.5v1.5h-1.5v-1.5z"/>
        </svg>
        <span class="safety-guard-text" id="safetyGuardText"></span>
      </div>
      <button type="button" class="safety-guard-btn" id="btnReviewRisky" title="Review flagged files and add to .gitignore">Review</button>
    </div>
    <div class="files-list" id="filesList">
      <div class="empty-state">Working tree clean</div>
    </div>
  </div>

  <div class="status-bar">
    <div class="status-group">
      <div class="status-chip clickable" id="repoInfo" title="Click to switch active repository">
        <svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor" style="opacity:0.7;"><path d="M2 2.5A2.5 2.5 0 0 1 4.5 0h8.75a.75.75 0 0 1 .75.75v12.5a.75.75 0 0 1-.75.75h-2.5a.75.75 0 1 1 0-1.5h1.75v-2h-8a1 1 0 0 0-.714 1.7.75.75 0 0 1-1.072 1.05A2.495 2.495 0 0 1 2 11.5v-9zm10.5-1V9h-8c-.356 0-.694.074-1 .208V2.5a1 1 0 0 1 1-1h8z"/></svg>
        <strong id="repoName">...</strong>
      </div>
      <div class="status-chip clickable" id="branchInfo" title="Click to switch or checkout branch">
        <svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor" style="opacity:0.7;"><path d="M11.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5zm-2.25.75a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.492 2.492 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25zM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5zM3.5 3.25a.75.75 0 1 1 1.5 0 .75.75 0 0 1-1.5 0z"/></svg>
        <strong id="branchName">main</strong>
      </div>
    </div>
    <div class="status-group">
      <div class="status-chip clickable" id="outgoingInfo" title="Commits waiting to be pushed (Click to push to remote)" style="display:none;">
        <span id="outgoingText" class="outgoing-pill-text"></span>
      </div>
      <div class="status-chip" id="stagingInfo" title="Staged and modified files">
        <span id="stagedText">0 staged</span> &bull; <span id="unstagedText">0 modified</span>
      </div>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const textarea = document.getElementById('commitText');
    const charCount = document.getElementById('charCount');
    const headerLenIndicator = document.getElementById('headerLenIndicator');

    function updateChars() {
      const val = textarea.value || '';
      const len = val.length;
      charCount.textContent = len + ' char' + (len === 1 ? '' : 's');
      if (headerLenIndicator) {
        const firstLineLen = val.split(/\\r?\\n/)[0].length;
        if (firstLineLen > 72) {
          headerLenIndicator.textContent = 'Header: ' + firstLineLen + '/72';
          headerLenIndicator.className = 'header-limit-warn';
          headerLenIndicator.style.display = 'inline';
        } else {
          headerLenIndicator.style.display = 'none';
        }
      }
    }

    textarea.addEventListener('input', () => {
      updateChars();
      vscode.postMessage({ command: 'updateCommitText', text: textarea.value });
    });

    document.getElementById('btnCopyCommit').addEventListener('click', () => {
      if (textarea.value) {
        vscode.postMessage({ command: 'copyText', text: textarea.value });
      }
    });

    document.getElementById('btnClear').addEventListener('click', () => {
      textarea.value = '';
      updateChars();
      vscode.postMessage({ command: 'updateCommitText', text: '' });
    });

    document.getElementById('btnGenerate').addEventListener('click', () => {
      vscode.postMessage({ command: 'generate' });
    });
    document.getElementById('btnCommitAndPush').addEventListener('click', () => {
      vscode.postMessage({ command: 'commitAndPush', text: textarea.value });
    });
    document.getElementById('btnCommitOnly').addEventListener('click', () => {
      vscode.postMessage({ command: 'commitOnly', text: textarea.value });
    });
    document.getElementById('btnSync').addEventListener('click', () => {
      vscode.postMessage({ command: 'syncBranch' });
    });
    document.getElementById('btnPR').addEventListener('click', () => {
      vscode.postMessage({ command: 'generatePR' });
    });
    document.getElementById('btnCompare').addEventListener('click', () => {
      vscode.postMessage({ command: 'compare' });
    });
    const brandIcon = document.getElementById('brandIcon');
    if (brandIcon) {
      brandIcon.addEventListener('click', () => {
        vscode.postMessage({ command: 'quickMenu' });
      });
    }
    document.getElementById('providerPill').addEventListener('click', () => {
      vscode.postMessage({ command: 'selectProvider' });
    });
    const modelPill = document.getElementById('modelPill');
    if (modelPill) {
      modelPill.addEventListener('click', () => {
        vscode.postMessage({ command: 'selectModel' });
      });
    }
    document.getElementById('modePill').addEventListener('click', () => {
      vscode.postMessage({ command: 'toggleFastMode' });
    });
    document.getElementById('repoInfo').addEventListener('click', () => {
      vscode.postMessage({ command: 'selectRepo' });
    });
    document.getElementById('branchInfo').addEventListener('click', () => {
      vscode.postMessage({ command: 'switchBranch' });
    });

    // Outgoing Commits rendering
    let currentOutgoing = [];
    function renderOutgoing(commits) {
      currentOutgoing = commits || [];
      const list = document.getElementById('outgoingList');
      const badge = document.getElementById('outgoingCountBadge');
      const btnPush = document.getElementById('btnPushOutgoing');
      const btnPushText = document.getElementById('btnPushOutgoingText');
      const outgoingInfo = document.getElementById('outgoingInfo');
      const outgoingText = document.getElementById('outgoingText');

      badge.textContent = currentOutgoing.length;
      if (currentOutgoing.length > 0) {
        badge.classList.add('is-active');
        btnPush.style.display = 'inline-flex';
        btnPushText.textContent = 'Push (' + currentOutgoing.length + ')';
        if (outgoingText && outgoingInfo) {
          outgoingText.textContent = '↑ ' + currentOutgoing.length + ' to push';
          outgoingText.style.display = 'inline';
          outgoingInfo.style.display = 'inline-flex';
        }
      } else {
        badge.classList.remove('is-active');
        btnPush.style.display = 'none';
        if (outgoingText && outgoingInfo) {
          outgoingText.style.display = 'none';
          outgoingInfo.style.display = 'none';
        }
      }

      if (!currentOutgoing || currentOutgoing.length === 0) {
        list.innerHTML = '<div class="empty-state">All commits synced with remote</div>';
        return;
      }

      list.innerHTML = '';
      currentOutgoing.forEach((commit, idx) => {
        const item = document.createElement('div');
        item.className = 'commit-item';

        const left = document.createElement('div');
        left.className = 'commit-item-left';

        const hashSpan = document.createElement('span');
        hashSpan.className = 'commit-hash';
        hashSpan.textContent = commit.shortHash || (commit.hash ? commit.hash.substring(0, 7) : 'commit');
        hashSpan.title = 'Commit ' + (commit.hash || '') + ' (Click to copy)';
        hashSpan.addEventListener('click', (e) => {
          e.stopPropagation();
          vscode.postMessage({ command: 'copyText', text: commit.hash || commit.shortHash || '' });
        });

        const subjectSpan = document.createElement('span');
        subjectSpan.className = 'commit-subject';
        subjectSpan.textContent = commit.subject || '(no commit message)';
        subjectSpan.title = commit.fullMsg || commit.subject || '';

        const timeSpan = document.createElement('span');
        timeSpan.className = 'commit-time';
        timeSpan.textContent = commit.time || '';

        left.appendChild(hashSpan);
        left.appendChild(subjectSpan);
        if (commit.time) {
          left.appendChild(timeSpan);
        }

        const actions = document.createElement('div');
        actions.className = 'commit-actions';

        if (idx === 0) {
          const btnUndo = document.createElement('button');
          btnUndo.type = 'button';
          btnUndo.className = 'commit-action-btn-undo';
          btnUndo.title = 'Undo this commit (soft reset) — moves files back to staged & restores message to edit or regenerate';
          btnUndo.innerHTML = '<svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor"><path d="M4.5 3.5a.75.75 0 0 0-1.28-.53l-3 3a.75.75 0 0 0 0 1.06l3 3a.75.75 0 0 0 1.28-.53V7.75h4.75a4.5 4.5 0 0 1 4.5 4.5v.75a.75.75 0 0 0 1.5 0v-.75a6 6 0 0 0-6-6H4.5V3.5z"/></svg><span>Undo</span>';
          btnUndo.addEventListener('click', (e) => {
            e.stopPropagation();
            vscode.postMessage({ command: 'undoCommit' });
          });
          actions.appendChild(btnUndo);
        }

        const btnCopy = document.createElement('button');
        btnCopy.type = 'button';
        btnCopy.className = 'file-action-btn';
        btnCopy.title = 'Copy commit message';
        btnCopy.innerHTML = '<svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor"><path d="M0 6.75C0 5.784.784 5 1.75 5h1.5A1.75 1.75 0 0 1 5 6.75v1.5A1.75 1.75 0 0 1 3.25 10h-1.5A1.75 1.75 0 0 1 0 8.25v-1.5zm11 0c0-.966.784-1.75 1.75-1.75h1.5A1.75 1.75 0 0 1 16 6.75v1.5A1.75 1.75 0 0 1 14.25 10h-1.5A1.75 1.75 0 0 1 11 8.25v-1.5z"/><path d="M5 2.75C5 1.784 5.784 1 6.75 1h2.5c.966 0 1.75.784 1.75 1.75v10.5A1.75 1.75 0 0 1 9.25 15h-2.5A1.75 1.75 0 0 1 5 13.25V2.75z"/></svg>';
        btnCopy.addEventListener('click', (e) => {
          e.stopPropagation();
          vscode.postMessage({ command: 'copyText', text: commit.fullMsg || commit.subject || '' });
        });
        actions.appendChild(btnCopy);

        item.appendChild(left);
        item.appendChild(actions);
        list.appendChild(item);
      });
    }

    const outgoingToggle = document.getElementById('outgoingToggle');
    const outgoingList = document.getElementById('outgoingList');
    const outgoingChevron = document.getElementById('outgoingChevron');
    if (outgoingToggle) {
      outgoingToggle.addEventListener('click', (e) => {
        if (e.target.closest('.section-actions')) return;
        outgoingList.classList.toggle('collapsed');
        outgoingChevron.classList.toggle('collapsed');
      });
    }

    const btnPushOutgoing = document.getElementById('btnPushOutgoing');
    if (btnPushOutgoing) {
      btnPushOutgoing.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({ command: 'pushCommits' });
      });
    }

    const btnRefreshOutgoing = document.getElementById('btnRefreshOutgoing');
    if (btnRefreshOutgoing) {
      btnRefreshOutgoing.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({ command: 'refresh' });
      });
    }

    const outgoingInfo = document.getElementById('outgoingInfo');
    if (outgoingInfo) {
      outgoingInfo.addEventListener('click', () => {
        vscode.postMessage({ command: 'pushCommits' });
      });
    }

    // Files List rendering (clean hover-reveal action dock + Reveal in File Explorer)
    let currentFiles = [];
    function renderFiles(files) {
      currentFiles = files || [];
      const list = document.getElementById('filesList');
      const badge = document.getElementById('changesCountBadge');
      const guardStrip = document.getElementById('safetyGuardStrip');
      const guardText = document.getElementById('safetyGuardText');

      badge.textContent = currentFiles.length;
      badge.classList.toggle('is-active', currentFiles.length > 0);

      const riskyFiles = currentFiles.filter(f => f.risk);
      if (guardStrip && guardText) {
        if (riskyFiles.length > 0) {
          const hasCritical = riskyFiles.some(f => f.risk.severity === 'critical');
          guardStrip.style.display = 'flex';
          guardStrip.classList.toggle('is-critical', hasCritical);
          if (hasCritical) {
            const secretCount = riskyFiles.filter(f => f.risk.severity === 'critical').length;
            guardText.textContent = secretCount === 1
              ? '1 secret/private file detected'
              : secretCount + ' secret/private files detected';
          } else {
            guardText.textContent = riskyFiles.length === 1
              ? '1 file may not belong in Git'
              : riskyFiles.length + ' files may not belong in Git';
          }
          guardStrip.title = riskyFiles.map(f => f.relPath + ' (' + f.risk.reason + ')').join('\\n');
        } else {
          guardStrip.style.display = 'none';
        }
      }

      if (!currentFiles || currentFiles.length === 0) {
        list.innerHTML = '<div class="empty-state">Working tree clean</div>';
        return;
      }

      list.innerHTML = '';
      currentFiles.forEach(file => {
        const item = document.createElement('div');
        item.className = 'file-item';

        const info = document.createElement('div');
        info.className = 'file-info';
        info.title = file.relPath + ' — Click to open in editor';

        if (file.isStaged) {
          const stagedDot = document.createElement('span');
          stagedDot.className = 'staged-dot';
          stagedDot.title = 'Staged for commit';
          info.appendChild(stagedDot);
        }

        const nameSpan = document.createElement('span');
        nameSpan.className = 'file-name';
        nameSpan.textContent = file.fileName;
        info.appendChild(nameSpan);

        if (file.dirName) {
          const pathSpan = document.createElement('span');
          pathSpan.className = 'file-path';
          pathSpan.textContent = file.dirName;
          info.appendChild(pathSpan);
        }

        if (file.risk) {
          const riskPill = document.createElement('span');
          riskPill.className = 'risk-pill' + (file.risk.severity === 'critical' ? ' risk-pill-critical' : '');
          riskPill.textContent = file.risk.badge || 'Risk';
          riskPill.title = file.risk.reason + ' — Click to add to .gitignore';
          riskPill.addEventListener('click', (e) => {
            e.stopPropagation();
            vscode.postMessage({
              command: 'ignoreFile',
              relPath: file.relPath,
              status: file.status
            });
          });
          info.appendChild(riskPill);
        }

        // Clicking file row opens the file directly in the editor
        info.addEventListener('click', (e) => {
          e.stopPropagation();
          vscode.postMessage({
            command: 'openFile',
            relPath: file.relPath
          });
        });

        // Right cluster: Hover-revealed action dock + anchored status badge
        const rightCluster = document.createElement('div');
        rightCluster.className = 'file-right';

        const actions = document.createElement('div');
        actions.className = 'file-actions';

        // 1. Stage / Unstage
        const btnStage = document.createElement('button');
        btnStage.type = 'button';
        if (file.isStaged) {
          btnStage.className = 'file-action-btn file-action-btn-staged';
          btnStage.title = 'Unstage ' + file.fileName;
          btnStage.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.75.75 0 0 1 1.06-1.06L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0z"/></svg>';
          btnStage.addEventListener('click', (e) => {
            e.stopPropagation();
            vscode.postMessage({ command: 'unstageFile', relPath: file.relPath });
          });
        } else {
          btnStage.className = 'file-action-btn file-action-btn-stage';
          btnStage.title = 'Stage ' + file.fileName;
          btnStage.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M8 2a.75.75 0 0 1 .75.75v4.5h4.5a.75.75 0 0 1 0 1.5h-4.5v4.5a.75.75 0 0 1-1.5 0v-4.5h-4.5a.75.75 0 0 1 0-1.5h4.5v-4.5A.75.75 0 0 1 8 2z"/></svg>';
          btnStage.addEventListener('click', (e) => {
            e.stopPropagation();
            vscode.postMessage({ command: 'stageFile', relPath: file.relPath });
          });
        }

        // 2. Discard
        const btnDiscard = document.createElement('button');
        btnDiscard.type = 'button';
        btnDiscard.className = 'file-action-btn file-action-btn-discard';
        btnDiscard.title = 'Discard changes in ' + file.fileName + '...';
        btnDiscard.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M4.5 3.5a.75.75 0 0 0-1.28-.53l-3 3a.75.75 0 0 0 0 1.06l3 3a.75.75 0 0 0 1.28-.53V7.75h4.75a4.5 4.5 0 0 1 4.5 4.5v.75a.75.75 0 0 0 1.5 0v-.75a6 6 0 0 0-6-6H4.5V3.5z"/></svg>';
        btnDiscard.addEventListener('click', (e) => {
          e.stopPropagation();
          vscode.postMessage({ command: 'discardFile', relPath: file.relPath, status: file.status });
        });

        // 3. Add to .gitignore (file / folder / pattern)
        const btnIgnore = document.createElement('button');
        btnIgnore.type = 'button';
        btnIgnore.className = 'file-action-btn file-action-btn-ignore';
        btnIgnore.title = 'Add ' + file.fileName + ' or its folder to .gitignore...';
        btnIgnore.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM3 8a5 5 0 0 1 8.07-3.95L4.05 11.07A4.98 4.98 0 0 1 3 8zm5 5a4.98 4.98 0 0 1-3.07-1.05l7.02-7.02A5 5 0 0 1 8 13z"/></svg>';
        btnIgnore.addEventListener('click', (e) => {
          e.stopPropagation();
          vscode.postMessage({ command: 'ignoreFile', relPath: file.relPath, status: file.status });
        });

        // 4. Reveal in File Explorer / Finder
        const btnRevealFolder = document.createElement('button');
        btnRevealFolder.type = 'button';
        btnRevealFolder.className = 'file-action-btn file-action-btn-folder';
        btnRevealFolder.title = 'Reveal ' + file.fileName + ' in File Explorer';
        btnRevealFolder.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M1.75 2.5A1.75 1.75 0 0 0 0 4.25v7.5C0 12.716.784 13.5 1.75 13.5h12.5A1.75 1.75 0 0 0 16 11.75v-6A1.75 1.75 0 0 0 14.25 4H7.536a.25.25 0 0 1-.177-.073L6.03 2.72A1.75 1.75 0 0 0 4.793 2.5H1.75zM1.5 4.25a.25.25 0 0 1 .25-.25h3.043a.25.25 0 0 1 .177.073l1.33 1.207c.327.297.753.47 1.196.47h6.754a.25.25 0 0 1 .25.25v5.75a.25.25 0 0 1-.25.25H1.75a.25.25 0 0 1-.25-.25v-7.5z"/></svg>';
        btnRevealFolder.addEventListener('click', (e) => {
          e.stopPropagation();
          vscode.postMessage({ command: 'revealInOS', relPath: file.relPath });
        });

        // 5. Open Diff
        const btnOpenDiff = document.createElement('button');
        btnOpenDiff.type = 'button';
        btnOpenDiff.className = 'file-action-btn';
        btnOpenDiff.title = 'View diff against HEAD';
        btnOpenDiff.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M4 2h3v12H4V2zm5 0h3v12H9V2zM1 4h1v8H1V4zm13 0h1v8h-1V4z"/></svg>';
        btnOpenDiff.addEventListener('click', (e) => {
          e.stopPropagation();
          vscode.postMessage({ command: 'openDiff', relPath: file.relPath, status: file.status });
        });

        actions.appendChild(btnStage);
        actions.appendChild(btnDiscard);
        actions.appendChild(btnIgnore);
        actions.appendChild(btnRevealFolder);
        actions.appendChild(btnOpenDiff);

        // Status badge (always visible on the right edge)
        const badgeSpan = document.createElement('span');
        badgeSpan.className = 'status-badge status-' + (file.status || 'm').toLowerCase();
        badgeSpan.textContent = file.status;
        badgeSpan.title = (file.status === 'M' ? 'Modified' : file.status === 'U' ? 'Untracked' : file.status === 'D' ? 'Deleted' : file.status === 'R' ? 'Renamed' : 'Added') + ' — Click to view diff';
        badgeSpan.addEventListener('click', (e) => {
          e.stopPropagation();
          vscode.postMessage({ command: 'openDiff', relPath: file.relPath, status: file.status });
        });

        rightCluster.appendChild(actions);
        rightCluster.appendChild(badgeSpan);

        item.appendChild(info);
        item.appendChild(rightCluster);
        list.appendChild(item);
      });
    }

    const btnReviewRisky = document.getElementById('btnReviewRisky');
    if (btnReviewRisky) {
      btnReviewRisky.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({ command: 'reviewRiskyFiles' });
      });
    }

    const changesToggle = document.getElementById('changesToggle');
    const filesList = document.getElementById('filesList');
    const chevron = document.getElementById('changesChevron');
    changesToggle.addEventListener('click', (e) => {
      if (e.target.closest('.section-actions')) return;
      filesList.classList.toggle('collapsed');
      chevron.classList.toggle('collapsed');
    });

    const btnStageAll = document.getElementById('btnStageAll');
    if (btnStageAll) {
      btnStageAll.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({ command: 'stageAll' });
      });
    }

    const btnDiscardAll = document.getElementById('btnDiscardAll');
    if (btnDiscardAll) {
      btnDiscardAll.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({ command: 'discardAll' });
      });
    }

    document.getElementById('btnRefreshFiles').addEventListener('click', (e) => {
      e.stopPropagation();
      vscode.postMessage({ command: 'refresh' });
    });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg.type === 'update') {
        document.getElementById('providerText').textContent = msg.provider || 'AI';
        const providerPillEl = document.getElementById('providerPill');
        if (providerPillEl && msg.providerFull) {
          providerPillEl.title = 'Active AI Provider: ' + msg.providerFull + ' — Click to switch provider';
        }
        const modelTextEl = document.getElementById('modelText');
        const modelPillEl = document.getElementById('modelPill');
        if (modelTextEl && msg.modelShort) {
          modelTextEl.textContent = msg.modelShort;
        }
        if (modelPillEl && msg.model) {
          modelPillEl.title = 'Active Model: ' + msg.model + ' — Click to select model (remembered per provider)';
        }
        const modePill = document.getElementById('modePill');
        const modeIcon = document.getElementById('modeIcon');
        const modeText = document.getElementById('modeText');
        const SHIELD_ICON = '<svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0c-.3 0-.6.1-.8.3L1.7 3.5C1.3 3.8 1 4.3 1 4.8v4.5c0 4.2 3.1 6.5 6.6 6.7h.8c3.5-.2 6.6-2.5 6.6-6.7V4.8c0-.5-.3-1-.7-1.3L8.8.3C8.6.1 8.3 0 8 0zm0 1.5l5 2.5v5.3c0 3.2-2.3 5-5 5.2-2.7-.2-5-2-5-5.2V4l5-2.5z"/></svg>';
        const ZAP_ICON = '<svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor"><path d="M8.5 0L1 9h5v7l7.5-9H8.5V0z"/></svg>';
        if (msg.isFast) {
          modePill.className = 'pill pill-fast';
          if (modeIcon) modeIcon.innerHTML = ZAP_ICON;
          modeText.textContent = 'Fast Mode';
        } else {
          modePill.className = 'pill pill-safe';
          if (modeIcon) modeIcon.innerHTML = SHIELD_ICON;
          modeText.textContent = 'Safe Mode';
        }
        if (msg.repoName) {
          document.getElementById('repoName').textContent = msg.repoName + (msg.repoCount > 1 ? ' ▾' : '');
        }
        document.getElementById('branchName').textContent = (msg.branch || 'main') + ' ▾';
        document.getElementById('stagedText').textContent = msg.stagedCount + ' staged';
        document.getElementById('unstagedText').textContent = msg.unstagedCount + ' modified';

        if (msg.commitText !== undefined && msg.commitText !== textarea.value && document.activeElement !== textarea) {
          textarea.value = msg.commitText;
          updateChars();
        }

        if (msg.files !== undefined) {
          renderFiles(msg.files);
        }

        if (msg.outgoingCommits !== undefined) {
          renderOutgoing(msg.outgoingCommits);
        }
      }
    });

    vscode.postMessage({ command: 'refresh' });
  </script>
</body>
</html>`;
  }
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
};
