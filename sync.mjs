#!/usr/bin/env node
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = process.cwd();
const REGISTRY_PATH = path.join(ROOT, "registry.json");
const MODULES_DIR = path.join(ROOT, "modules");
const PKG_PATH = path.join(ROOT, "package.json");
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || "").trim();

function ghHeaders(accept = "application/vnd.github.raw+json") {
  const h = {
    "User-Agent": "sse-socket-io-sync",
    Accept: accept,
  };
  if (GITHUB_TOKEN) h.Authorization = `Bearer ${GITHUB_TOKEN}`;
  return h;
}

async function fetchRepoFile(repo, branch, filePath) {
  const apiUrl = `https://api.github.com/repos/${repo}/contents/${filePath}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(apiUrl, { headers: ghHeaders() });
  if (res.ok) return await res.text();

  // Fallback to raw.githubusercontent.com for public repos if API rate-limited
  const rawUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${filePath}`;
  const rawRes = await fetch(rawUrl, { headers: ghHeaders("*/*") });
  if (rawRes.ok) return await rawRes.text();

  throw new Error(`Failed to fetch ${repo}@${branch}:${filePath} (API ${res.status}, raw ${rawRes.status})`);
}

async function fetchLatestSha(repo, branch) {
  try {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`,
      { headers: ghHeaders("application/vnd.github+json") }
    );
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data?.sha === "string" ? data.sha.slice(0, 12) : null;
  } catch {
    return null;
  }
}

async function main() {
  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, "utf8"));
  const entries = (registry.modules || []).filter((m) => m && m.enabled !== false);

  fs.mkdirSync(MODULES_DIR, { recursive: true });
  for (const file of fs.readdirSync(MODULES_DIR)) {
    if (file.endsWith(".mjs") || file === "manifest.json") {
      fs.unlinkSync(path.join(MODULES_DIR, file));
    }
  }

  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
  pkg.dependencies = pkg.dependencies || {};
  let depsChanged = false;
  const manifest = [];

  for (const mod of entries) {
    if (!/^[a-z0-9_-]+$/i.test(mod.id)) {
      throw new Error(`Invalid module id: ${mod.id}`);
    }
    console.log(`[sync] fetching ${mod.id} from ${mod.repo}@${mod.branch}:${mod.path}`);
    const code = await fetchRepoFile(mod.repo, mod.branch, mod.path);
    const dest = path.join(MODULES_DIR, `${mod.id}.mjs`);
    fs.writeFileSync(dest, code, "utf8");

    // Syntax check BEFORE deployment swaps live traffic
    execFileSync(process.execPath, ["--check", dest], { stdio: "inherit" });

    // Optional per-module dependencies file (e.g. socket-server/deps.json)
    if (mod.depsPath) {
      try {
        const rawDeps = await fetchRepoFile(mod.repo, mod.branch, mod.depsPath);
        const extra = JSON.parse(rawDeps);
        for (const [dep, ver] of Object.entries(extra || {})) {
          if (!pkg.dependencies[dep]) {
            pkg.dependencies[dep] = String(ver);
            depsChanged = true;
            console.log(`[sync] added dependency ${dep}@${ver} for ${mod.id}`);
          }
        }
      } catch (err) {
        console.warn(`[sync] optional depsPath skipped for ${mod.id}: ${err.message}`);
      }
    }

    const sha = await fetchLatestSha(mod.repo, mod.branch);
    manifest.push({
      id: mod.id,
      repo: mod.repo,
      branch: mod.branch,
      path: mod.path,
      namespace: mod.namespace || `/${mod.id}`,
      file: `${mod.id}.mjs`,
      sha,
      syncedAt: new Date().toISOString(),
    });
    console.log(`[sync] verified ${mod.id} (${sha || "unknown sha"}) -> ${mod.namespace || `/${mod.id}`}`);
  }

  if (depsChanged) {
    fs.writeFileSync(PKG_PATH, JSON.stringify(pkg, null, 2) + "\n", "utf8");
  }

  fs.writeFileSync(
    path.join(MODULES_DIR, "manifest.json"),
    JSON.stringify({ syncedAt: new Date().toISOString(), modules: manifest }, null, 2) + "\n",
    "utf8"
  );
  console.log(`[sync] ready: ${manifest.length} module(s) synced.`);
}

main().catch((err) => {
  console.error("[sync] FAILED:", err);
  process.exit(1);
});
