const https = require("https");
const http = require("http");

const PROVIDER_DEFAULTS = {
  gemini: "gemini-3.8-flash",
  "vscode-lm": "",
  groq: "llama-3.3-70b-versatile",
  ollama: "llama3.2",
  claude: "claude-haiku-5-5",
  openai: "gpt-4o-mini",
  openrouter: "openai/gpt-4o-mini",
  deepseek: "deepseek-chat",
  grok: "grok-4.20-0309-non-reasoning",
  custom: "gpt-4o-mini",
};

const CURATED_MODELS = {
  openai: [
    { id: "gpt-4.1", label: "GPT-4.1", description: "High-accuracy coding & diffs" },
    { id: "gpt-4.1-mini", label: "GPT-4.1 Mini", description: "Fast, accurate & cost-effective (Recommended)" },
    { id: "gpt-4.1-nano", label: "GPT-4.1 Nano", description: "Ultra-fast & lowest cost" },
    { id: "gpt-4o-mini", label: "GPT-4o Mini", description: "Default lightweight model" },
    { id: "gpt-4o", label: "GPT-4o", description: "Balanced general model" },
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", description: "Balanced next-gen model" },
    { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", description: "Flagship complex reasoning & coding" },
    { id: "gpt-6-luna", label: "GPT-6 Luna", description: "Fast high-volume workloads" },
    { id: "o4-mini", label: "o4-mini", description: "Compact reasoning model" },
  ],
  gemini: [
    { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", description: "Fast & free tier friendly (Default)" },
    { id: "gemini-4-argon", label: "Gemini 4 Argon", description: "Next-gen fast reasoning" },
    { id: "gemini-4-carbon", label: "Gemini 4 Carbon", description: "Flagship deep reasoning" },
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", description: "Fast legacy workhorse" },
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", description: "Strong multi-file code analysis" },
  ],
  claude: [
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", description: "Ultra-fast & economical (Default)" },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", description: "Best balance for code & PRs (Recommended)" },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", description: "Flagship complex coding & architecture" },
    { id: "claude-fable-5-2", label: "Claude Fable 5.2", description: "Deep long-horizon reasoning" },
    { id: "claude-3-7-sonnet-latest", label: "Claude 3.7 Sonnet", description: "Classic coding model" },
  ],
  groq: [
    { id: "llama-3.3-70b-versatile", label: "Llama 3.3 70B Versatile", description: "Ultra-fast LPU & free tier (Default)" },
    { id: "llama-3.1-8b-instant", label: "Llama 3.1 8B Instant", description: "Instant low-latency commits" },
    { id: "qwen/qwen3-32b", label: "Qwen 3 32B", description: "Strong coding & multilingual commits" },
    { id: "openai/gpt-oss-120b", label: "GPT-OSS 120B", description: "High-capacity open-weights model" },
  ],
  openrouter: [
    { id: "openai/gpt-4.1-mini", label: "OpenAI: GPT-4.1 Mini", description: "Fast & accurate coding (Recommended)" },
    { id: "openai/gpt-4.1", label: "OpenAI: GPT-4.1", description: "High-accuracy diffs & PRs" },
    { id: "openai/gpt-4o-mini", label: "OpenAI: GPT-4o Mini", description: "Default economical model" },
    { id: "anthropic/claude-sonnet-5-5", label: "Anthropic: Claude Sonnet 5.5", description: "Top coding & PR quality" },
    { id: "anthropic/claude-haiku-5-5", label: "Anthropic: Claude Haiku 5.5", description: "Ultra-fast & low cost" },
    { id: "google/gemini-3.8-flash", label: "Google: Gemini 3.8 Flash", description: "Fast & affordable" },
    { id: "deepseek/deepseek-chat", label: "DeepSeek: Chat", description: "Low-cost coding model" },
  ],
  deepseek: [
    { id: "deepseek-chat", label: "DeepSeek Chat", description: "Fast low-cost coding model (Default)" },
    { id: "deepseek-flash", label: "DeepSeek V4.1 Flash", description: "High-speed coding & commit generation" },
    { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", description: "Deep architectural & PR analysis" },
    { id: "deepseek-reasoner", label: "DeepSeek Reasoner", description: "Chain-of-thought reasoning model" },
  ],
  grok: [
    { id: "grok-4.20-0309-non-reasoning", label: "Grok 4.20 Fast", description: "Fast non-reasoning model (Default)" },
    { id: "grok-4.7", label: "Grok 4.7", description: "Flagship coding & large context" },
    { id: "grok-420-reasoning", label: "Grok 4.20 Reasoning", description: "Deep reasoning for complex PRs" },
    { id: "grok-3-mini", label: "Grok 3 Mini", description: "Lightweight & economical" },
  ],
  ollama: [
    { id: "llama3.2", label: "Llama 3.2", description: "Lightweight local default" },
    { id: "qwen2.5-coder:7b", label: "Qwen 2.5 Coder 7B", description: "Strong local code & diff understanding" },
    { id: "qwen2.5-coder:14b", label: "Qwen 2.5 Coder 14B", description: "Higher-accuracy local coding model" },
    { id: "deepseek-r1:8b", label: "DeepSeek R1 8B", description: "Local reasoning model" },
    { id: "mistral", label: "Mistral 7B", description: "Fast general-purpose local model" },
  ],
  custom: [
    { id: "gpt-4o-mini", label: "gpt-4o-mini", description: "Default OpenAI-compatible alias" },
    { id: "gpt-4.1-mini", label: "gpt-4.1-mini", description: "OpenAI-compatible alias" },
  ],
  "vscode-lm": [],
};

const NON_CHAT_MODEL_PATTERN =
  /embed|whisper|tts|dall-e|moderation|realtime|audio|transcribe|image|imagen|veo|video|babbage|davinci|omni-moderation|sora|aqa|guard|rerank/i;

const LIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const liveModelCache = new Map();

function getDefaultModelForProvider(provider) {
  return PROVIDER_DEFAULTS[provider] !== undefined
    ? PROVIDER_DEFAULTS[provider]
    : "gpt-4o-mini";
}

function getCuratedModels(provider) {
  return Array.isArray(CURATED_MODELS[provider]) ? CURATED_MODELS[provider] : [];
}

function clearLiveModelCache(provider) {
  if (!provider) {
    liveModelCache.clear();
    return;
  }
  for (const key of liveModelCache.keys()) {
    if (key.startsWith(`${provider}:`)) {
      liveModelCache.delete(key);
    }
  }
}

function httpGetJson(urlStr, headers = {}, timeoutMs = 4500) {
  return new Promise((resolve, reject) => {
    let urlObj;
    try {
      urlObj = new URL(urlStr);
    } catch (e) {
      return reject(e);
    }
    const isHttps = urlObj.protocol === "https:";
    const httpLib = isHttps ? https : http;

    const req = httpLib.request(
      {
        protocol: urlObj.protocol,
        hostname: urlObj.hostname,
        port: urlObj.port || (isHttps ? 443 : 80),
        path: urlObj.pathname + (urlObj.search || ""),
        method: "GET",
        headers,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          // Guard against unexpectedly gigantic responses (> 8 MB)
          if (body.length < 8 * 1024 * 1024) {
            body += chunk;
          }
        });
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`HTTP ${res.statusCode}`));
          }
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            reject(e);
          }
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("Request timed out"));
    });
    req.on("error", reject);
    req.end();
  });
}

function deriveCustomModelsUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed.slice(0, -"/chat/completions".length) + "/models";
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/models`;
  }
  if (trimmed.endsWith("/models")) {
    return trimmed;
  }
  return `${trimmed}/v1/models`;
}

function formatOllamaSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

async function fetchLiveModelsForProvider(
  provider,
  { apiKey = "", ollamaEndpoint = "http://localhost:11434", customBaseUrl = "", forceRefresh = false } = {},
) {
  const cacheKey = `${provider}:${provider === "ollama" ? ollamaEndpoint : provider === "custom" ? customBaseUrl : Boolean(apiKey)}`;
  if (!forceRefresh) {
    const cached = liveModelCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < LIVE_CACHE_TTL_MS) {
      return cached.models;
    }
  }

  let models = [];
  try {
    if (provider === "ollama") {
      const base = String(ollamaEndpoint || "http://localhost:11434").replace(/\/+$/, "");
      const json = await httpGetJson(`${base}/api/tags`, {}, 3000);
      const list = Array.isArray(json.models) ? json.models : [];
      models = list
        .filter((m) => m && typeof m.name === "string")
        .map((m) => {
          const sizeStr = formatOllamaSize(m.size);
          return {
            id: m.name,
            label: m.name,
            description: sizeStr ? `Installed locally (${sizeStr})` : "Installed locally",
            isLive: true,
          };
        });
    } else if (provider === "gemini" && apiKey) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=100`;
      const json = await httpGetJson(url, {}, 4500);
      const list = Array.isArray(json.models) ? json.models : [];
      models = list
        .filter((m) => {
          if (!m || typeof m.name !== "string") return false;
          const methods = Array.isArray(m.supportedGenerationMethods)
            ? m.supportedGenerationMethods
            : [];
          if (!methods.includes("generateContent")) return false;
          const id = m.name.replace(/^models\//, "");
          return !NON_CHAT_MODEL_PATTERN.test(id);
        })
        .map((m) => {
          const id = m.name.replace(/^models\//, "");
          return {
            id,
            label: m.displayName || id,
            description: "Available on your Gemini API key",
            isLive: true,
          };
        });
    } else if (provider === "claude" && apiKey) {
      const json = await httpGetJson(
        "https://api.anthropic.com/v1/models",
        {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        4500,
      );
      const list = Array.isArray(json.data) ? json.data : [];
      models = list
        .filter((m) => m && typeof m.id === "string" && !NON_CHAT_MODEL_PATTERN.test(m.id))
        .map((m) => ({
          id: m.id,
          label: m.display_name || m.id,
          description: "Available on your Anthropic API key",
          isLive: true,
        }));
    } else if (provider === "openai" && apiKey) {
      const json = await httpGetJson(
        "https://api.openai.com/v1/models",
        { Authorization: `Bearer ${apiKey}` },
        4500,
      );
      const list = Array.isArray(json.data) ? json.data : [];
      models = list
        .filter((m) => {
          if (!m || typeof m.id !== "string") return false;
          if (NON_CHAT_MODEL_PATTERN.test(m.id)) return false;
          return /^(?:gpt-|o\d|chatgpt-)/i.test(m.id);
        })
        .sort((a, b) => (b.created || 0) - (a.created || 0))
        .map((m) => ({
          id: m.id,
          label: m.id,
          description: "Available on your OpenAI API key",
          isLive: true,
        }));
    } else if (provider === "groq" && apiKey) {
      const json = await httpGetJson(
        "https://api.groq.com/openai/v1/models",
        { Authorization: `Bearer ${apiKey}` },
        4500,
      );
      const list = Array.isArray(json.data) ? json.data : [];
      models = list
        .filter((m) => m && typeof m.id === "string" && !NON_CHAT_MODEL_PATTERN.test(m.id))
        .map((m) => ({
          id: m.id,
          label: m.id,
          description: "Available on Groq",
          isLive: true,
        }));
    } else if (provider === "deepseek" && apiKey) {
      const json = await httpGetJson(
        "https://api.deepseek.com/models",
        { Authorization: `Bearer ${apiKey}` },
        4500,
      );
      const list = Array.isArray(json.data) ? json.data : [];
      models = list
        .filter((m) => m && typeof m.id === "string")
        .map((m) => ({
          id: m.id,
          label: m.id,
          description: "Available on DeepSeek",
          isLive: true,
        }));
    } else if (provider === "grok" && apiKey) {
      const json = await httpGetJson(
        "https://api.x.ai/v1/models",
        { Authorization: `Bearer ${apiKey}` },
        4500,
      );
      const list = Array.isArray(json.data) ? json.data : [];
      models = list
        .filter((m) => m && typeof m.id === "string" && !NON_CHAT_MODEL_PATTERN.test(m.id))
        .map((m) => ({
          id: m.id,
          label: m.id,
          description: "Available on xAI",
          isLive: true,
        }));
    } else if (provider === "openrouter") {
      const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
      const json = await httpGetJson("https://openrouter.ai/api/v1/models", headers, 5000);
      const list = Array.isArray(json.data) ? json.data : [];
      models = list
        .filter((m) => m && typeof m.id === "string" && !NON_CHAT_MODEL_PATTERN.test(m.id))
        .slice(0, 150)
        .map((m) => ({
          id: m.id,
          label: m.name || m.id,
          description: m.context_length
            ? `OpenRouter • ${Math.round(m.context_length / 1000)}k ctx`
            : "OpenRouter",
          isLive: true,
        }));
    } else if (provider === "custom" && customBaseUrl) {
      const modelsUrl = deriveCustomModelsUrl(customBaseUrl);
      if (modelsUrl) {
        const headers = apiKey && apiKey !== "custom-no-key" ? { Authorization: `Bearer ${apiKey}` } : {};
        const json = await httpGetJson(modelsUrl, headers, 3500);
        const list = Array.isArray(json.data) ? json.data : [];
        models = list
          .filter((m) => m && typeof m.id === "string")
          .map((m) => ({
            id: m.id,
            label: m.id,
            description: "Available on Custom Endpoint",
            isLive: true,
          }));
      }
    }
  } catch (e) {
    models = [];
  }

  liveModelCache.set(cacheKey, { fetchedAt: Date.now(), models });
  return models;
}

function mergeCuratedAndLiveModels(provider, liveModels = [], activeModel = "") {
  const curated = getCuratedModels(provider);
  const byId = new Map();
  const ordered = [];

  const activeNorm = String(activeModel || "").trim();

  // For Ollama & vscode-lm, prefer live installed models first since only installed/available ones can actually run
  const preferLiveFirst = provider === "ollama" || provider === "vscode-lm" || provider === "custom";

  const addEntry = (entry, isCuratedFlag) => {
    if (!entry || !entry.id) return;
    const id = String(entry.id).trim();
    if (!id) return;
    if (byId.has(id)) {
      const existing = byId.get(id);
      if (entry.isLive) existing.isLive = true;
      if (isCuratedFlag) existing.isCurated = true;
      return;
    }
    const normalized = {
      id,
      label: entry.label || id,
      description: entry.description || "",
      isLive: Boolean(entry.isLive),
      isCurated: Boolean(isCuratedFlag),
      isActive: activeNorm === id,
    };
    byId.set(id, normalized);
    ordered.push(normalized);
  };

  if (preferLiveFirst) {
    for (const m of liveModels) addEntry(m, false);
    for (const m of curated) addEntry(m, true);
  } else {
    for (const m of curated) addEntry(m, true);
    for (const m of liveModels) addEntry(m, false);
  }

  // If the user's currently saved custom model isn't in curated/live lists, keep it visible at the top
  if (activeNorm && !byId.has(activeNorm)) {
    ordered.unshift({
      id: activeNorm,
      label: activeNorm,
      description: "Saved custom model",
      isLive: false,
      isCurated: false,
      isActive: true,
    });
  } else if (activeNorm) {
    // Bubble active model to the very top for instant 1-Enter confirmation
    const idx = ordered.findIndex((m) => m.id === activeNorm);
    if (idx > 0) {
      const [item] = ordered.splice(idx, 1);
      ordered.unshift(item);
    }
  }

  return ordered;
}

function formatShortModelLabel(provider, modelId) {
  const raw = String(modelId || "").trim();
  if (!raw) {
    if (provider === "vscode-lm") return "Auto";
    return formatShortModelLabel(provider, getDefaultModelForProvider(provider));
  }
  let clean = raw;
  // Strip OpenRouter vendor prefix for compact header pill display
  if (clean.includes("/")) {
    clean = clean.split("/").pop();
  }
  clean = clean
    .replace(/-non-reasoning$/i, "")
    .replace(/-\d{4}-non-reasoning$/i, "")
    .replace(/-versatile$/i, "")
    .replace(/-\d{4}$/i, "");
  if (clean.length > 20) {
    return clean.slice(0, 19) + "…";
  }
  return clean;
}

module.exports = {
  PROVIDER_DEFAULTS,
  CURATED_MODELS,
  getDefaultModelForProvider,
  getCuratedModels,
  clearLiveModelCache,
  fetchLiveModelsForProvider,
  mergeCuratedAndLiveModels,
  formatShortModelLabel,
};
