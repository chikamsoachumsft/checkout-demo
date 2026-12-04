#!/usr/bin/env node
/**
 * Agentic Return — Option 2 Repo Hook (Headless Software Factory + Cross-Harness Parity)
 *
 * Handles Claude Code, Cursor, and GitHub Copilot lifecycle hooks inside ephemeral CI/cloud VMs
 * as well as local developer sessions:
 *   - SessionStart : Calls POST /v1/factory/preflight, caches { allowed, reason, brief_tokens }
 *                    to <tmpdir>/ar-session-<session_id>.json, and returns additionalContext JSON
 *                    containing active project decisions and prior verifier DEAD_END logs.
 *   - PreToolUse   : Reads cached preflight decision. If allowed === false (spec budget cap hit),
 *                    writes "Blocked by Agentic Return: <reason>" to stderr and exits 2.
 *   - Stop         : Guards stop_hook_active, stream-parses transcript_path JSONL summing only
 *                    token counts, model, and tool_calls (zero-payload: strips all code, diffs,
 *                    and prompt text), and flushes POST /v1/telemetry/events with
 *                    execution_mode: 'factory' (offline queue fallback on network error).
 */
import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const AR_SERVER_URL = (
  process.env.AR_SERVER_URL ||
  process.env.AGENTRETURN_URL ||
  'http://localhost:3000'
).replace(/\/+$/, '');
const AR_API_KEY = process.env.AR_API_KEY || process.env.AGENTRETURN_TOKEN || '';
const OFFLINE_DIR = path.join(os.homedir(), '.agentreturn');
const OFFLINE_QUEUE = path.join(OFFLINE_DIR, 'offline-queue.jsonl');

function parseCliFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tool' && argv[i + 1]) out.tool = argv[++i];
    else if (argv[i] === '--event' && argv[i + 1]) out.event = argv[++i];
  }
  return out;
}

async function readStdinRaw() {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve) => {
    const chunks = [];
    const timer = setTimeout(() => resolve(Buffer.concat(chunks).toString('utf8')), 1500);
    process.stdin.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolve('');
    });
  });
}

function getGitInfo(cwd) {
  const opts = { cwd: cwd || process.cwd(), stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' };
  let branch = process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || '';
  let repo = process.env.GITHUB_REPOSITORY || '';
  try {
    if (!branch) branch = execSync('git rev-parse --abbrev-ref HEAD', opts).trim();
  } catch {
    // ignore
  }
  try {
    if (!repo) {
      const remote = execSync('git config --get remote.origin.url', opts).trim();
      const m = remote.match(/github\.com[:/]([^/]+\/[^/.]+)(?:\.git)?$/i);
      if (m) repo = m[1];
    }
  } catch {
    // ignore
  }
  return { branch: branch || 'main', repo: repo || 'chikamsoachumsft/checkout-demo' };
}

function resolveSpecId(branch) {
  if (process.env.AR_SPEC_ID && process.env.AR_SPEC_ID.trim()) {
    return process.env.AR_SPEC_ID.trim().toUpperCase();
  }
  const m = String(branch || '').match(/(?:factory|feature|issue)[\/-]([A-Z]+-\d+|\d+)/i);
  if (m) return m[1].toUpperCase();
  return 'UNLINKED';
}

function normalizeEvent(rawEvent) {
  const lower = String(rawEvent || '').toLowerCase();
  if (lower === 'sessionstart') return 'SessionStart';
  if (lower === 'pretooluse' || lower === 'beforeshellexecution' || lower === 'beforemcpexecution') {
    return 'PreToolUse';
  }
  if (lower === 'stop' || lower === 'sessionend') return 'Stop';
  if (lower === 'userpromptsubmit' || lower === 'beforesubmitprompt' || lower === 'userpromptsubmitted') {
    return 'UserPromptSubmit';
  }
  return rawEvent || 'SessionStart';
}

function sessionCachePath(sessionId) {
  const safe = String(sessionId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(os.tmpdir(), `ar-session-${safe}.json`);
}

function readCachedPreflight(sessionId) {
  const p = sessionCachePath(sessionId);
  try {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    }
  } catch {
    // ignore
  }
  return null;
}

function writeCachedPreflight(sessionId, data) {
  try {
    fs.writeFileSync(sessionCachePath(sessionId), JSON.stringify(data), 'utf8');
  } catch {
    // ignore
  }
}

function appendOfflineQueue(eventPayload) {
  try {
    if (!fs.existsSync(OFFLINE_DIR)) fs.mkdirSync(OFFLINE_DIR, { recursive: true });
    fs.appendFileSync(OFFLINE_QUEUE, JSON.stringify(eventPayload) + '\n', 'utf8');
  } catch {
    // never break a build due to local fs
  }
}

async function postJson(endpoint, body, timeoutMs = 4500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const headers = { 'content-type': 'application/json' };
  if (AR_API_KEY) headers.authorization = `Bearer ${AR_API_KEY}`;
  try {
    const res = await fetch(`${AR_SERVER_URL}${endpoint}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Zero-payload streaming JSONL transcript parser.
 * Extracts ONLY token counts, model name, and tool call counts — strips all source code,
 * diffs, file contents, and prompt/assistant message text.
 */
async function parseTranscriptMetrics(transcriptPath) {
  const metrics = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    model: process.env.AR_MODEL || 'claude-sonnet-4-20250514',
    tool_calls: 0,
  };

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return metrics;
  }

  const rl = readline.createInterface({
    input: fs.createReadStream(transcriptPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const msg = obj.message && typeof obj.message === 'object' ? obj.message : obj;
    if (typeof msg.model === 'string' && msg.model.trim()) {
      metrics.model = msg.model.trim();
    } else if (typeof obj.model === 'string' && obj.model.trim()) {
      metrics.model = obj.model.trim();
    }

    const usage = msg.usage || obj.usage;
    if (usage && typeof usage === 'object') {
      metrics.input_tokens += Number(usage.input_tokens || 0);
      metrics.output_tokens += Number(usage.output_tokens || 0);
      metrics.cache_creation_input_tokens += Number(usage.cache_creation_input_tokens || 0);
      metrics.cache_read_input_tokens += Number(usage.cache_read_input_tokens || 0);
    }

    const content = msg.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block && (block.type === 'tool_use' || block.type === 'tool_call')) {
          metrics.tool_calls += 1;
        }
      }
    } else if (obj.type === 'tool_use' || obj.type === 'tool_call') {
      metrics.tool_calls += 1;
    }
  }

  return metrics;
}

async function runPreflight(context) {
  const payload = {
    spec_id: context.specId,
    repo: context.repo,
    branch: context.branch,
    factory_run_id: context.factoryRunId,
    attempt_number: context.attemptNumber,
    stage: context.stage,
  };
  try {
    return await postJson('/v1/factory/preflight', payload);
  } catch {
    // Fail-open on network outage so unreachable telemetry never bricks CI
    return {
      allowed: true,
      reason: 'preflight_offline_fail_open',
      briefText: '',
      briefTokens: 0,
    };
  }
}

async function main() {
  const cli = parseCliFlags(process.argv.slice(2));
  const rawStdin = await readStdinRaw();
  let stdinPayload = {};
  if (rawStdin.trim()) {
    try {
      stdinPayload = JSON.parse(rawStdin);
    } catch {
      stdinPayload = {};
    }
  }

  const eventName = normalizeEvent(stdinPayload.hook_event_name || cli.event);
  const isFactoryHeadless =
    process.env.AR_FACTORY_MODE === '1' ||
    process.env.CI === 'true' ||
    !process.stdout.isTTY;

  // Interactive developer sessions delegate SessionStart / UserPromptSubmit to scripts/agentreturn-hook.js
  if (!isFactoryHeadless) {
    if (eventName === 'SessionStart' || eventName === 'UserPromptSubmit') {
      const legacyHook = path.resolve(process.cwd(), 'scripts', 'agentreturn-hook.js');
      if (fs.existsSync(legacyHook)) {
        const res = spawnSync(
          process.execPath,
          [legacyHook, '--tool', cli.tool || 'claude-code', '--event', eventName],
          { input: rawStdin, stdio: ['pipe', 'inherit', 'inherit'] },
        );
        process.exit(res.status ?? 0);
      }
    }
    process.exit(0);
  }

  // Headless / Software Factory Mode — zero ANSI banners, strictly valid JSON stdout
  const cwd = stdinPayload.cwd || process.cwd();
  const git = getGitInfo(cwd);
  const specId = resolveSpecId(git.branch);
  const sessionId =
    stdinPayload.session_id ||
    process.env.AR_SESSION_ID ||
    `${process.env.GITHUB_RUN_ID || 'local'}-a${process.env.AR_ATTEMPT || '1'}`;
  const factoryRunId =
    process.env.AR_FACTORY_RUN_ID ||
    (process.env.GITHUB_RUN_ID ? `gh-run-${process.env.GITHUB_RUN_ID}` : `local-run-${Date.now().toString(36)}`);
  const attemptNumber = Math.max(1, Number(process.env.AR_ATTEMPT || 1));
  const stage = process.env.AR_STAGE || 'worker';
  const tool = cli.tool || process.env.AR_AGENT_TOOL || 'claude-code';

  const context = {
    specId,
    repo: git.repo,
    branch: git.branch,
    sessionId,
    factoryRunId,
    attemptNumber,
    stage,
    tool,
  };

  if (eventName === 'SessionStart') {
    const preflight = await runPreflight(context);
    writeCachedPreflight(sessionId, {
      allowed: preflight.allowed !== false,
      reason: preflight.reason || '',
      brief_tokens: Number(preflight.briefTokens || 0),
      spec_id: specId,
      spent_usd: preflight.spent_usd ?? 0,
      budget_usd: preflight.budget_usd ?? 10,
      factory_run_id: factoryRunId,
      attempt_number: attemptNumber,
      stage,
    });

    const out = {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: preflight.briefText || '',
      },
    };
    process.stdout.write(JSON.stringify(out) + '\n');
    process.exit(0);
  }

  if (eventName === 'PreToolUse') {
    let cached = readCachedPreflight(sessionId);
    if (!cached) {
      const preflight = await runPreflight(context);
      cached = {
        allowed: preflight.allowed !== false,
        reason: preflight.reason || '',
        brief_tokens: Number(preflight.briefTokens || 0),
        spec_id: specId,
      };
      writeCachedPreflight(sessionId, cached);
    }

    if (cached.allowed === false) {
      process.stderr.write(`Blocked by Agentic Return: ${cached.reason || `Budget cap reached for ${specId}`}\n`);
      process.exit(2);
    }
    process.exit(0);
  }

  if (eventName === 'Stop') {
    if (stdinPayload.stop_hook_active === true) {
      process.exit(0);
    }

    const cached = readCachedPreflight(sessionId) || {};
    const metrics = await parseTranscriptMetrics(stdinPayload.transcript_path);
    const serviceKeyHint = AR_API_KEY
      ? `${AR_API_KEY.slice(0, 6)}...${AR_API_KEY.slice(-4)}`
      : undefined;

    const telemetryPayload = {
      session_id: sessionId,
      timestamp: new Date().toISOString(),
      git_email: null,
      repo_name: git.repo,
      branch_name: git.branch,
      agent_tool: tool,
      model: metrics.model,
      input_tokens: metrics.input_tokens,
      output_tokens: metrics.output_tokens,
      cache_creation_input_tokens: metrics.cache_creation_input_tokens,
      cache_read_input_tokens: metrics.cache_read_input_tokens,
      tool_calls: metrics.tool_calls,
      execution_mode: 'factory',
      factory_run_id: cached.factory_run_id || factoryRunId,
      spec_id: cached.spec_id || specId,
      pipeline_stage: cached.stage || stage,
      attempt_number: cached.attempt_number || attemptNumber,
      stage_status: 'completed',
      memory_brief_tokens: Number(cached.brief_tokens || 0),
      service_key_hint: serviceKeyHint,
      pr_number: process.env.AR_PR_NUMBER || undefined,
    };

    try {
      await postJson('/v1/telemetry/events', telemetryPayload);
    } catch {
      appendOfflineQueue(telemetryPayload);
    }
    process.exit(0);
  }

  process.exit(0);
}

main().catch(() => {
  // Telemetry errors must never break a factory build
  process.exit(0);
});
