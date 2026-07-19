#!/usr/bin/env node
/**
 * VH31 build e2e: four sequential browser agent searches + BOM assembly.
 * Run under xvfb: xvfb-run -a npm run e2e:vh31
 */
import "dotenv/config";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runs = path.join(root, "runs");
const harness = path.join(root, "src", "chrome-computer-use.mjs");
const profile = path.join(root, ".browser-profile-vh31-e2e");

const parts = [
  {
    key: "movement",
    url: "https://www.aliexpress.com/w/wholesale-VH31-movement.html?SearchText=VH31+movement",
    goal: "Solve CAPTCHA if shown. Pick the best explicit VH31/VH31B 3-hand sweep quartz MOVEMENT (not a full watch). Answer with product name, price, URL, and why VH31-compatible.",
  },
  {
    key: "hands",
    url: "https://www.aliexpress.com/w/wholesale-VH31-hands.html?SearchText=VH31+watch+hands",
    goal: "Solve CAPTCHA if shown. Pick the best explicit VH31 HANDS set (prefer 1.20/0.70/0.17mm). Reject NH35-only hands. Answer with product name, price, URL, compatibility note.",
  },
  {
    key: "case",
    url: "https://www.aliexpress.com/w/wholesale-VH31-watch-case.html?SearchText=watch+case+for+VH31",
    goal: "Solve CAPTCHA if shown. Pick ONE case that explicitly says for VH31. Prefer under $25. Answer immediately with product name, price, URL, compatibility.",
  },
  {
    key: "dial",
    url: "https://www.aliexpress.com/w/wholesale-VH31-dial.html?SearchText=watch+dial+for+VH31",
    goal: "Solve CAPTCHA if shown. Pick ONE dial that explicitly says VH31. Prefer under $15. Answer immediately with product name, price, URL, compatibility.",
  },
];

function runPart(part) {
  const resultFile = path.join(runs, `vh31-e2e-${part.key}-result.txt`);
  const traceFile = path.join(runs, `vh31-e2e-${part.key}-trace.jsonl`);
  const args = [
    harness,
    "--provider",
    "ollama",
    "--model",
    "minimax-m3:cloud",
    "--browser",
    "chrome",
    "--url",
    part.url,
    "--goal",
    part.goal,
    "--max-steps",
    "18",
    "--allowed-hosts",
    "aliexpress.com,aliexpress.us",
    "--trace-file",
    traceFile,
    "--result-file",
    resultFile,
    "--user-data-dir",
    profile,
  ];

  return new Promise((resolve) => {
    console.log(`\n=== VH31 e2e: ${part.key} ===`);
    const child = spawn(process.execPath, args, {
      cwd: root,
      stdio: "inherit",
      env: process.env,
    });
    child.on("exit", (code) => {
      const text = fs.existsSync(resultFile)
        ? fs.readFileSync(resultFile, "utf8").trim()
        : `ERROR: no result file (exit ${code})`;
      resolve({ key: part.key, code: code ?? 1, text, resultFile });
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function extractPrice(text) {
  const m = text.match(/\$\s?\d+(?:\.\d{1,2})?/);
  return m ? m[0] : "?";
}

function extractUrl(text) {
  const m = text.match(/https:\/\/www\.aliexpress\.[a-z.]+\/item\/\d+\.html/);
  return m ? m[0] : "(url not found)";
}

async function main() {
  fs.mkdirSync(runs, { recursive: true });
  const results = [];

  for (let i = 0; i < parts.length; i += 1) {
    const result = await runPart(parts[i]);
    results.push(result);
    if (i < parts.length - 1) await sleep(8000);
  }

  const bomPath = path.join(runs, "vh31-build-result.txt");
  const lines = [
    "# VH31 Compatible Build — E2E BOM",
    "",
    `Date: ${new Date().toISOString().slice(0, 10)}`,
    "Source: npm run e2e:vh31 (browser agent, sequential searches)",
    "",
    "## Parts",
    "",
  ];

  let ok = 0;
  for (const result of results) {
    const failed = /^ERROR:/i.test(result.text) || result.code !== 0;
    if (!failed) ok += 1;
    lines.push(`### ${result.key}`);
    lines.push(result.text);
    lines.push(`- Parsed price: ${extractPrice(result.text)}`);
    lines.push(`- Parsed URL: ${extractUrl(result.text)}`);
    lines.push(`- Status: ${failed ? "FAIL" : "OK"}`);
    lines.push("");
  }

  lines.push("## Compatibility rules");
  lines.push("- Movement: explicit VH31/VH31B 3-hand sweep");
  lines.push("- Hands: explicit VH31 (not NH35); target 1.20/0.70/0.17mm");
  lines.push("- Case: explicit for VH31");
  lines.push("- Dial: explicit for VH31");
  lines.push("");
  lines.push(`## E2E status: ${ok}/4 parts OK`);
  lines.push("");

  fs.writeFileSync(bomPath, `${lines.join("\n")}\n`);
  console.log(`\nWrote ${bomPath}`);
  console.log(`E2E status: ${ok}/4 parts OK`);

  if (ok < 4) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
