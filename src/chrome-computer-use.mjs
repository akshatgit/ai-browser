#!/usr/bin/env node

import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import OpenAI from "openai";
import { chromium } from "playwright";
import { Builder, Button, Key, Origin } from "selenium-webdriver";
import firefox from "selenium-webdriver/firefox.js";

const DEFAULT_OPENAI_MODEL = "gpt-5.6";
const DEFAULT_OLLAMA_MODEL = "minimax-m3:cloud";
const DEFAULT_OLLAMA_HOST = "https://ollama.com";
const DEFAULT_VIEWPORT = { width: 1280, height: 720 };

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;

    const withoutPrefix = token.slice(2);
    const equalsIndex = withoutPrefix.indexOf("=");
    if (equalsIndex !== -1) {
      args[withoutPrefix.slice(0, equalsIndex)] = withoutPrefix.slice(equalsIndex + 1);
      continue;
    }

    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      args[withoutPrefix] = true;
      continue;
    }

    args[withoutPrefix] = next;
    i += 1;
  }
  return args;
}

function printUsage() {
  console.log(`Usage:
  npm start -- --url <url> --task <task>
  npm start -- --provider ollama --url <url>

Options:
  --url <url>                 Web app URL to open.
  --task <text>               One-shot task for the model to perform.
  --goal <text>               Alias for --task.
  --provider <openai|ollama>  Model provider. Default: openai
  --browser <chrome|firefox>  Installed browser to use. Default: chrome
  --chrome-path <path>        Installed Chrome executable path.
  --firefox-path <path>       Installed Firefox executable path.
  --geckodriver-path <path>   Geckodriver path for Firefox.
  --model <model>             Model. Defaults: ${DEFAULT_OPENAI_MODEL} or ${DEFAULT_OLLAMA_MODEL}
  --ollama-host <url>         Ollama host. Default: ${DEFAULT_OLLAMA_HOST}
  --max-steps <number>        Max browser-agent turns. Default: 30
  --allowed-hosts <hosts>     Comma-separated host allowlist.
  --user-data-dir <path>      Persistent automation profile directory.
  --trace-file <path>         Write JSONL trace events for Ollama goal runs.
  --result-file <path>        Write final answer text for one-shot goal runs.
  --headless                  Run without a visible browser window.

Interactive commands:
  /goal <text>                Ask the model to plan and execute a browser goal.
  /open <url>                 Navigate the browser.
  /where                      Print the current browser URL.
  /quit                       Close the browser.
`);
}

function findChromeExecutable(explicitPath) {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error(`Chrome executable not found at ${explicitPath}`);
    }
    return explicitPath;
  }

  const candidates = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ].filter(Boolean);

  const match = candidates.find((candidate) => fs.existsSync(candidate));
  if (!match) {
    throw new Error(
      "Could not find installed Chrome. Pass --chrome-path or set CHROME_PATH.",
    );
  }
  return match;
}

function findFirefoxExecutable(explicitPath) {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error(`Firefox executable not found at ${explicitPath}`);
    }
    return explicitPath;
  }

  const candidates = [
    process.env.FIREFOX_PATH,
    "/snap/firefox/current/usr/lib/firefox/firefox",
    "/usr/bin/firefox",
    "/usr/bin/firefox-esr",
    "/snap/bin/firefox",
    "/Applications/Firefox.app/Contents/MacOS/firefox",
    "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
    "C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe",
  ].filter(Boolean);

  const match = candidates.find((candidate) => fs.existsSync(candidate));
  if (!match) {
    throw new Error(
      "Could not find installed Firefox. Pass --firefox-path or set FIREFOX_PATH.",
    );
  }
  return match;
}

function findGeckodriverExecutable(explicitPath) {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error(`Geckodriver not found at ${explicitPath}`);
    }
    return explicitPath;
  }

  const candidates = [
    process.env.GECKODRIVER_PATH,
    "/usr/bin/geckodriver",
    "/usr/local/bin/geckodriver",
    "/snap/bin/geckodriver",
  ].filter(Boolean);

  return candidates.find((candidate) => fs.existsSync(candidate));
}

function parseAllowedHosts(value, initialUrl) {
  const hosts = new Set();
  hosts.add(new URL(initialUrl).hostname);

  if (value) {
    for (const host of value.split(",")) {
      const trimmed = host.trim();
      if (trimmed) hosts.add(trimmed);
    }
  }

  return hosts;
}

function hostAllowed(hostname, allowedHosts) {
  if (allowedHosts.has(hostname)) return true;
  for (const allowed of allowedHosts) {
    if (hostname === allowed) return true;
    if (hostname.endsWith(`.${allowed}`)) return true;
    if (allowed.startsWith("*.") && hostname.endsWith(allowed.slice(1))) return true;
  }
  return false;
}

function assertAllowedUrl(pageUrl, allowedHosts) {
  const parsed = new URL(pageUrl);
  if (parsed.protocol === "about:") return;
  if (!hostAllowed(parsed.hostname, allowedHosts)) {
    throw new Error(
      `Navigation blocked: ${parsed.hostname} is not in --allowed-hosts.`,
    );
  }
}

function addAllowedHost(allowedHosts, pageUrl) {
  allowedHosts.add(new URL(pageUrl).hostname);
}

function assertProvider(value) {
  if (value === "openai" || value === "ollama") return value;
  throw new Error(`Unsupported --provider ${value}. Use "openai" or "ollama".`);
}

function normalizeButton(button) {
  if (!button) return "left";
  if (["left", "right", "middle"].includes(button)) return button;
  return "left";
}

function normalizeSeleniumButton(button) {
  const normalized = normalizeButton(button);
  if (normalized === "right") return Button.RIGHT;
  if (normalized === "middle") return Button.MIDDLE;
  return Button.LEFT;
}

function normalizeKey(key) {
  const map = {
    ENTER: "Enter",
    RETURN: "Enter",
    ESC: "Escape",
    ESCAPE: "Escape",
    TAB: "Tab",
    SPACE: "Space",
    BACKSPACE: "Backspace",
    DELETE: "Delete",
    DEL: "Delete",
    HOME: "Home",
    END: "End",
    PAGEUP: "PageUp",
    PAGEDOWN: "PageDown",
    UP: "ArrowUp",
    DOWN: "ArrowDown",
    LEFT: "ArrowLeft",
    RIGHT: "ArrowRight",
    ARROWUP: "ArrowUp",
    ARROWDOWN: "ArrowDown",
    ARROWLEFT: "ArrowLeft",
    ARROWRIGHT: "ArrowRight",
    CTRL: "Control",
    CONTROL: "Control",
    SHIFT: "Shift",
    OPTION: "Alt",
    ALT: "Alt",
    META: "Meta",
    CMD: "Meta",
    COMMAND: "Meta",
  };

  return map[String(key).toUpperCase()] ?? key;
}

function normalizeSeleniumKey(key) {
  const normalized = normalizeKey(key);
  const map = {
    Enter: Key.ENTER,
    Escape: Key.ESCAPE,
    Tab: Key.TAB,
    Space: Key.SPACE,
    Backspace: Key.BACK_SPACE,
    Delete: Key.DELETE,
    Home: Key.HOME,
    End: Key.END,
    PageUp: Key.PAGE_UP,
    PageDown: Key.PAGE_DOWN,
    ArrowUp: Key.ARROW_UP,
    ArrowDown: Key.ARROW_DOWN,
    ArrowLeft: Key.ARROW_LEFT,
    ArrowRight: Key.ARROW_RIGHT,
    Control: Key.CONTROL,
    Shift: Key.SHIFT,
    Alt: Key.ALT,
    Meta: Key.COMMAND,
  };
  return map[normalized] ?? normalized;
}

function isModifierKey(key) {
  const normalized = normalizeKey(key);
  return ["Control", "Shift", "Alt", "Meta"].includes(normalized);
}

function normalizeDragPath(dragPath) {
  if (!Array.isArray(dragPath)) {
    throw new Error("Drag action requires a path array.");
  }

  return dragPath.map((point) => {
    if (Array.isArray(point) && point.length >= 2) {
      return [point[0], point[1]];
    }
    if (point && typeof point === "object" && "x" in point && "y" in point) {
      return [point.x, point.y];
    }
    throw new Error("Drag path entries must be [x, y] arrays or { x, y } objects.");
  });
}

function getPageSnapshotScript() {
  return function pageSnapshot() {
    const isVisible = (element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        style &&
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom >= 0 &&
        rect.right >= 0 &&
        rect.top <= window.innerHeight &&
        rect.left <= window.innerWidth
      );
    };

    const labelFor = (element) => {
      const aria = element.getAttribute("aria-label");
      if (aria) return aria;
      const labelledBy = element.getAttribute("aria-labelledby");
      if (labelledBy) {
        const labelledText = labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.innerText)
          .filter(Boolean)
          .join(" ");
        if (labelledText) return labelledText;
      }
      if (element.labels?.length) {
        return [...element.labels].map((label) => label.innerText).join(" ");
      }
      if (element.placeholder) return element.placeholder;
      if (element.alt) return element.alt;
      if (element.title) return element.title;
      return element.innerText || element.value || element.textContent || "";
    };

    const selector =
      "a,button,input,textarea,select,[role=button],[role=link],[role=menuitem],[contenteditable=true]";
    const elements = [...document.querySelectorAll(selector)]
      .filter(isVisible)
      .slice(0, 80)
      .map((element, index) => {
        const rect = element.getBoundingClientRect();
        return {
          id: index + 1,
          tag: element.tagName.toLowerCase(),
          role: element.getAttribute("role") || "",
          type: element.getAttribute("type") || "",
          text: labelFor(element).replace(/\s+/g, " ").trim().slice(0, 160),
          href: element.href || "",
          value: element.value || "",
          disabled: Boolean(element.disabled || element.getAttribute("aria-disabled") === "true"),
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
        };
      });

    const visibleText = document.body?.innerText?.replace(/\s+/g, " ").trim() || "";
    return {
      url: window.location.href,
      title: document.title,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
      },
      text: visibleText.slice(0, 6000),
      elements,
    };
  };
}

function boxCenter(model) {
  const quad = model.border ?? model.content ?? model.padding ?? model.margin;
  if (!quad?.length) return null;
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  return {
    x: Math.round((Math.min(...xs) + Math.max(...xs)) / 2),
    y: Math.round((Math.min(...ys) + Math.max(...ys)) / 2),
    width: Math.round(Math.max(...xs) - Math.min(...xs)),
    height: Math.round(Math.max(...ys) - Math.min(...ys)),
  };
}

function axProperty(node, name) {
  return node.properties?.find((property) => property.name === name)?.value?.value;
}

function isUsefulAxNode(node) {
  if (node.ignored) return false;
  const role = node.role?.value ?? "";
  const name = node.name?.value ?? "";
  if (!role) return false;
  if (["none", "generic", "RootWebArea"].includes(role)) return false;
  return Boolean(name || axProperty(node, "focusable") || axProperty(node, "editable"));
}

function isActionableAxNode(node) {
  const role = node.role?.value ?? "";
  return new Set([
    "button",
    "link",
    "textbox",
    "searchbox",
    "checkbox",
    "radio",
    "combobox",
    "menuitem",
    "tab",
    "switch",
    "slider",
    "spinbutton",
  ]).has(role);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function humanPath(from, to, steps = 28) {
  const [x0, y0] = from;
  const [x1, y1] = to;
  const points = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    // ease-in-out cubic
    const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
    const jitterX = (Math.random() - 0.5) * 1.8;
    const jitterY = (Math.random() - 0.5) * 1.2;
    points.push([
      Math.round(x0 + (x1 - x0) * e + jitterX),
      Math.round(y0 + (y1 - y0) * e + jitterY),
    ]);
  }
  points[points.length - 1] = [x1, y1];
  return points;
}

async function humanDrag(page, startX, startY, endX, endY) {
  // Prefer locator drag when Aliyun/NoCaptcha slider button is present.
  const slider = page.locator(".btn_slide, #nc_1_n1z, .nc_iconfont.btn_slide, span.btn_slide").first();
  if (await slider.count().catch(() => 0)) {
    try {
      const box = await slider.boundingBox();
      if (box) {
        const fromX = box.x + box.width / 2;
        const fromY = box.y + box.height / 2;
        const distance = Math.max(Math.abs(endX - startX), 300);
        await page.mouse.move(fromX - 20, fromY + 8, { steps: 10 });
        await sleep(180 + Math.random() * 200);
        await page.mouse.move(fromX, fromY, { steps: 5 });
        await sleep(150 + Math.random() * 180);
        await page.mouse.down();
        await sleep(120 + Math.random() * 150);
        const path = humanPath([fromX, fromY], [fromX + distance, fromY], 50 + Math.floor(Math.random() * 12));
        for (const [x, y] of path) {
          await page.mouse.move(x, y);
          await sleep(14 + Math.random() * 20);
        }
        await sleep(100 + Math.random() * 150);
        await page.mouse.up();
        await sleep(800 + Math.random() * 600);
        return;
      }
    } catch {
      // fall through to coordinate drag
    }
  }

  await page.mouse.move(startX - 15, startY + 6, { steps: 10 });
  await sleep(180 + Math.random() * 200);
  await page.mouse.move(startX, startY, { steps: 5 });
  await sleep(150 + Math.random() * 180);
  await page.mouse.down();
  await sleep(120 + Math.random() * 150);
  const path = humanPath(
    [startX, startY],
    [Math.max(endX, startX + 300), endY],
    50 + Math.floor(Math.random() * 12),
  );
  for (const [x, y] of path) {
    await page.mouse.move(x, y);
    await sleep(14 + Math.random() * 20);
  }
  await sleep(100 + Math.random() * 150);
  await page.mouse.up();
  await sleep(800 + Math.random() * 600);
}

async function trySolveAliCaptcha(page, record = () => {}, step = 0) {
  const url = page.url();
  const title = await page.title().catch(() => "");
  const isCaptcha =
    url.includes("punish") ||
    url.includes("_____tmd_____") ||
    /captcha/i.test(title) ||
    (await page.locator(".btn_slide, #nc_1_n1z").count().catch(() => 0)) > 0;
  if (!isCaptcha) return false;

  const slider = page.locator(".btn_slide, #nc_1_n1z, .nc_iconfont.btn_slide, span.btn_slide").first();
  if (!(await slider.count().catch(() => 0))) return false;
  const box = await slider.boundingBox();
  if (!box) return false;

  record({
    type: "auto_captcha_drag",
    step,
    slider: { x: box.x, y: box.y, width: box.width, height: box.height },
  });
  await humanDrag(page, box.x + box.width / 2, box.y + box.height / 2, box.x + box.width / 2 + 320, box.y + box.height / 2);
  await page.waitForTimeout(2000);
  return true;
}

async function handleComputerActions(page, actions) {
  for (const action of actions) {
    switch (action.type) {
      case "click":
        await page.mouse.click(action.x, action.y, {
          button: normalizeButton(action.button),
          delay: 40 + Math.random() * 80,
        });
        break;
      case "double_click":
        await page.mouse.dblclick(action.x, action.y, {
          button: normalizeButton(action.button),
        });
        break;
      case "drag": {
        const points = normalizeDragPath(action.path);
        if (points.length < 2) throw new Error("Drag action needs at least two points.");
        const [[startX, startY], ...rest] = points;
        const [endX, endY] = rest[rest.length - 1];
        await humanDrag(page, startX, startY, endX, endY);
        break;
      }
      case "move":
        await page.mouse.move(action.x, action.y);
        break;
      case "scroll":
        if (Number.isFinite(action.x) && Number.isFinite(action.y)) {
          await page.mouse.move(action.x, action.y);
        }
        await page.mouse.wheel(action.scrollX ?? 0, action.scrollY ?? 0);
        break;
      case "keypress":
        for (const key of action.keys ?? []) {
          await page.keyboard.press(normalizeKey(key));
        }
        break;
      case "type":
        await page.keyboard.type(action.text ?? "");
        break;
      case "wait":
        await page.waitForTimeout(action.ms ?? 1000);
        break;
      case "screenshot":
        break;
      default:
        throw new Error(`Unsupported computer action: ${action.type}`);
    }
  }
}

async function handleSeleniumComputerActions(driver, actions) {
  for (const action of actions) {
    switch (action.type) {
      case "click":
        await driver
          .actions({ async: true })
          .move({ x: action.x, y: action.y, origin: Origin.VIEWPORT })
          .press(normalizeSeleniumButton(action.button))
          .release(normalizeSeleniumButton(action.button))
          .perform();
        break;
      case "double_click":
        await driver
          .actions({ async: true })
          .move({ x: action.x, y: action.y, origin: Origin.VIEWPORT })
          .doubleClick()
          .perform();
        break;
      case "drag": {
        const points = normalizeDragPath(action.path);
        if (points.length < 2) throw new Error("Drag action needs at least two points.");
        const [[startX, startY], ...rest] = points;
        let chain = driver
          .actions({ async: true })
          .move({ x: startX, y: startY, origin: Origin.VIEWPORT })
          .press(Button.LEFT);
        for (const [x, y] of rest) {
          chain = chain.move({ x, y, origin: Origin.VIEWPORT });
        }
        await chain.release(Button.LEFT).perform();
        break;
      }
      case "move":
        await driver
          .actions({ async: true })
          .move({ x: action.x, y: action.y, origin: Origin.VIEWPORT })
          .perform();
        break;
      case "scroll":
        await driver
          .actions({ async: true })
          .scroll(
            action.x ?? 0,
            action.y ?? 0,
            action.scrollX ?? 0,
            action.scrollY ?? 0,
            Origin.VIEWPORT,
          )
          .perform();
        break;
      case "keypress": {
        const keys = action.keys ?? [];
        const modifiers = keys.filter(isModifierKey).map(normalizeSeleniumKey);
        const regularKeys = keys.filter((key) => !isModifierKey(key)).map(normalizeSeleniumKey);

        if (modifiers.length && regularKeys.length) {
          let chain = driver.actions({ async: true });
          for (const modifier of modifiers) chain = chain.keyDown(modifier);
          chain = chain.sendKeys(...regularKeys);
          for (const modifier of modifiers.reverse()) chain = chain.keyUp(modifier);
          await chain.perform();
        } else {
          await driver.switchTo().activeElement().sendKeys(...keys.map(normalizeSeleniumKey));
        }
        break;
      }
      case "type":
        await driver.switchTo().activeElement().sendKeys(action.text ?? "");
        break;
      case "wait":
        await driver.sleep(action.ms ?? 1000);
        break;
      case "screenshot":
        break;
      default:
        throw new Error(`Unsupported computer action: ${action.type}`);
    }
  }
}

function getProductSnapshotScript() {
  return function productSnapshot() {
    const isVisible = (element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        style &&
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom >= 0 &&
        rect.right >= 0 &&
        rect.top <= window.innerHeight &&
        rect.left <= window.innerWidth
      );
    };

    const priceRe = /(?:US\s*)?\$\s?\d+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?\s*USD/i;
    const cards = [];
    const selectors = [
      "a[href*='/item/']",
      "a[href*='aliexpress.'][href*='item']",
      "[class*='search-card'] a",
      "[class*='product-card'] a",
      "[class*='Card--'] a",
      "div[data-product-id] a",
    ];

    const seen = new Set();
    for (const selector of selectors) {
      for (const anchor of document.querySelectorAll(selector)) {
        if (!isVisible(anchor)) continue;
        const href = anchor.href || "";
        if (!href || seen.has(href)) continue;
        const rect = anchor.getBoundingClientRect();
        const root =
          anchor.closest("[class*='card'],[class*='Card'],[data-product-id],li,article") ||
          anchor;
        const blob = (root.innerText || anchor.innerText || "").replace(/\s+/g, " ").trim();
        if (blob.length < 8) continue;
        const priceMatch = blob.match(priceRe);
        seen.add(href);
        cards.push({
          title: blob.slice(0, 180),
          price: priceMatch ? priceMatch[0] : "",
          href,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
        });
        if (cards.length >= 20) break;
      }
      if (cards.length >= 20) break;
    }

    const captchaHints = [
      "captcha",
      "punish",
      "verify",
      "robot",
      "unusual traffic",
      "security check",
      "slide to verify",
    ];
    const bodyText = (document.body?.innerText || "").toLowerCase();
    const captcha = captchaHints.some((hint) => bodyText.includes(hint) || location.href.includes(hint));

    const sliderCandidates = [];
    const sliderSelectors = [
      ".nc_iconfont.btn_slide",
      ".btn_slide",
      "#nc_1_n1z",
      ".nc_scale span",
      ".slidetounlock",
      "[class*='btn_slide']",
      "[class*='slide-btn']",
      "span[aria-label*='slider' i]",
      "div[role='slider']",
    ];
    for (const selector of sliderSelectors) {
      for (const el of document.querySelectorAll(selector)) {
        if (!isVisible(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8 || rect.width > 120) continue;
        const track =
          el.closest(".nc_scale, .nc-container, .slidetounlock, [class*='slide'], [class*='captcha']") ||
          el.parentElement;
        const trackRect = track?.getBoundingClientRect?.() || rect;
        const trackRight = Math.round(trackRect.right - Math.min(18, rect.width / 2));
        sliderCandidates.push({
          text: (el.getAttribute("aria-label") || el.className || "slider").toString().slice(0, 80),
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          trackRight: Math.max(trackRight, Math.round(rect.left + 280)),
        });
      }
    }

    return {
      products: cards,
      captcha,
      sliders: sliderCandidates.slice(0, 5),
      bodyText: bodyText.slice(0, 2000),
    };
  };
}

async function createChromeTarget(args, userDataDir) {
  const chromePath = findChromeExecutable(args["chrome-path"]);
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: chromePath,
    headless: Boolean(args.headless),
    viewport: DEFAULT_VIEWPORT,
    chromiumSandbox: true,
    env: process.env,
    locale: "en-US",
    timezoneId: "America/New_York",
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    ignoreDefaultArgs: ["--enable-automation"],
    args: [
      "--disable-extensions",
      "--disable-file-system",
      "--disable-blink-features=AutomationControlled",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-dev-shm-usage",
    ],
  });
  const page = context.pages()[0] ?? (await context.newPage());
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    window.chrome = { runtime: {} };
  });
  const session = await context.newCDPSession(page);
  await session.send("DOM.enable");
  await session.send("Accessibility.enable");

  return {
    name: "chrome",
    page,
    async goto(url) {
      // Warm homepage cookies first when hitting shopping sites.
      if (/aliexpress\./i.test(url) && !page.url().includes("aliexpress")) {
        await page.goto("https://www.aliexpress.com", {
          waitUntil: "domcontentloaded",
          timeout: 60000,
        });
        await page.waitForTimeout(2000);
      }
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.waitForTimeout(2500);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const solved = await trySolveAliCaptcha(page, () => {}, attempt + 1);
        if (!solved) break;
        await page.waitForTimeout(1500);
        if (!page.url().includes("punish") && !page.url().includes("_____tmd_____")) break;
      }
      // If still on punish after solve attempts, wait and reload once.
      if (page.url().includes("punish") || page.url().includes("_____tmd_____")) {
        await page.waitForTimeout(1500);
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
        await page.waitForTimeout(2000);
        await trySolveAliCaptcha(page);
      }
    },
    async currentUrl() {
      return page.url();
    },
    async handleActions(actions) {
      await handleComputerActions(page, actions);
      await page.waitForLoadState("domcontentloaded").catch(() => {});
      await page.waitForTimeout(800);
      await trySolveAliCaptcha(page);
    },
    async observeBrowser() {
      const axTree = await session.send("Accessibility.getFullAXTree");
      const elements = [];
      const text = [];

      for (const node of axTree.nodes) {
        if (!isUsefulAxNode(node)) continue;

        const role = node.role?.value ?? "";
        const name = (node.name?.value ?? "").replace(/\s+/g, " ").trim();
        const value = String(axProperty(node, "value") ?? "").replace(/\s+/g, " ").trim();
        const disabled = Boolean(axProperty(node, "disabled"));
        const editable = Boolean(axProperty(node, "editable"));

        if (isActionableAxNode(node) && node.backendDOMNodeId) {
          const boxModel = await session
            .send("DOM.getBoxModel", { backendNodeId: node.backendDOMNodeId })
            .catch(() => null);
          const center = boxModel?.model ? boxCenter(boxModel.model) : null;
          if (center && center.width > 0 && center.height > 0) {
            elements.push({
              id: elements.length + 1,
              role,
              text: name || value || "(unlabeled)",
              value,
              disabled,
              editable,
              x: center.x,
              y: center.y,
            });
          }
        } else if (name && text.length < 120) {
          text.push(`${role}: ${name}`);
        }

        if (elements.length >= 80) break;
      }

      const productData = await page
        .evaluate(getProductSnapshotScript())
        .catch(() => ({ products: [], captcha: false, sliders: [], bodyText: "" }));

      for (const product of productData.products ?? []) {
        elements.push({
          id: elements.length + 1,
          role: "link",
          text: `PRODUCT ${product.price ? product.price + " — " : ""}${product.title}`,
          value: product.href,
          disabled: false,
          editable: false,
          x: product.x,
          y: product.y,
        });
      }

      for (const slider of productData.sliders ?? []) {
        elements.push({
          id: elements.length + 1,
          role: "slider",
          text: `CAPTCHA_SLIDER ${slider.text} drag from (${slider.x},${slider.y}) to (~${slider.trackRight},${slider.y})`,
          value: "",
          disabled: false,
          editable: false,
          x: slider.x,
          y: slider.y,
        });
      }

      const productText = (productData.products ?? [])
        .map((product, index) => `${index + 1}. ${product.price || "?"} | ${product.title} | ${product.href}`)
        .join("\n");

      const sliderText = (productData.sliders ?? [])
        .map(
          (slider, index) =>
            `${index + 1}. drag from x=${slider.x},y=${slider.y} to x=${slider.trackRight},y=${slider.y}`,
        )
        .join("\n");

      const captchaNote = productData.captcha
        ? "\nCAPTCHA_OR_ANTIBOT_DETECTED: true"
        : "";

      return {
        source: "chrome-accessibility-tree+products",
        url: page.url(),
        title: await page.title(),
        viewport: {
          ...(page.viewportSize() ?? DEFAULT_VIEWPORT),
          scrollX: 0,
          scrollY: 0,
        },
        text: `${text.join("\n")}\n\nPRODUCTS:\n${productText || "(none)"}\n\nCAPTCHA_SLIDERS:\n${sliderText || "(none)"}${captchaNote}\n\nBODY:\n${productData.bodyText || ""}`.slice(
          0,
          8000,
        ),
        elements,
        products: productData.products ?? [],
        captcha: Boolean(productData.captcha),
        sliders: productData.sliders ?? [],
      };
    },
    async describePage() {
      return page.evaluate(getPageSnapshotScript());
    },
    async screenshotBase64() {
      const screenshot = await page.screenshot({ type: "png", fullPage: false });
      return screenshot.toString("base64");
    },
    async close() {
      await context.close();
    },
  };
}

async function createFirefoxTarget(args, userDataDir) {
  const firefoxPath = findFirefoxExecutable(args["firefox-path"]);
  const geckodriverPath = findGeckodriverExecutable(args["geckodriver-path"]);
  const options = new firefox.Options().setBinary(firefoxPath);

  if (args.headless) {
    options.addArguments("-headless");
  }
  if (userDataDir) {
    options.setProfile(userDataDir);
  }

  let builder = new Builder().forBrowser("firefox").setFirefoxOptions(options);
  if (geckodriverPath) {
    builder = builder.setFirefoxService(new firefox.ServiceBuilder(geckodriverPath));
  }

  const driver = await builder.build();
  await driver.manage().window().setRect({
    width: DEFAULT_VIEWPORT.width,
    height: DEFAULT_VIEWPORT.height,
  });

  return {
    name: "firefox",
    async goto(url) {
      await driver.get(url);
    },
    async currentUrl() {
      return driver.getCurrentUrl();
    },
    async handleActions(actions) {
      await handleSeleniumComputerActions(driver, actions);
      await driver.sleep(250);
    },
    async observeBrowser() {
      const snapshot = await driver.executeScript(`return (${getPageSnapshotScript().toString()})();`);
      return {
        ...snapshot,
        source: "firefox-dom-fallback",
      };
    },
    async describePage() {
      return driver.executeScript(`return (${getPageSnapshotScript().toString()})();`);
    },
    async screenshotBase64() {
      return driver.takeScreenshot();
    },
    async close() {
      await driver.quit();
    },
  };
}

async function createBrowserTarget(args, userDataDir) {
  const browser = args.browser ?? "chrome";
  if (browser === "chrome") return createChromeTarget(args, userDataDir);
  if (browser === "firefox") return createFirefoxTarget(args, userDataDir);
  throw new Error(`Unsupported --browser ${browser}. Use "chrome" or "firefox".`);
}

function getOutputText(response) {
  if (response.output_text) return response.output_text;

  const parts = [];
  for (const item of response.output ?? []) {
    if (item.type === "message") {
      for (const content of item.content ?? []) {
        if (content.type === "output_text" && content.text) {
          parts.push(content.text);
        }
      }
    }
  }

  return parts.join("\n").trim();
}

function extractJsonObject(text) {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {}

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {}
  }

  const start = trimmed.indexOf("{");
  if (start !== -1) {
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let index = start; index < trimmed.length; index += 1) {
      const char = trimmed[index];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (char === "{") depth += 1;
      if (char === "}") depth -= 1;
      if (depth === 0) {
        return JSON.parse(trimmed.slice(start, index + 1));
      }
    }
  }

  // Recover common prose-then-action failures by mapping intent to a wait.
  const lower = trimmed.toLowerCase();
  if (lower.includes("captcha") || lower.includes("slider") || lower.includes("verify")) {
    return { action: "wait", ms: 500, _recovered_from: "non_json_captcha_prose" };
  }
  if (lower.includes("done") || lower.includes("product")) {
    return { action: "wait", ms: 500, _recovered_from: "non_json_prose" };
  }
  throw new Error(`Model did not return JSON: ${text.slice(0, 500)}`);
}

function makeRunRecorder(traceFile) {
  if (!traceFile) return () => {};
  fs.mkdirSync(path.dirname(path.resolve(traceFile)), { recursive: true });
  return (event) => {
    fs.appendFileSync(
      traceFile,
      `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`,
    );
  };
}

function writeResultFile(resultFile, text) {
  if (!resultFile) return;
  fs.mkdirSync(path.dirname(path.resolve(resultFile)), { recursive: true });
  fs.writeFileSync(resultFile, `${text.trim()}\n`);
}

async function callOllamaChat({ host, apiKey, model, messages, images }) {
  const payloadMessages = messages.map((message, index) => {
    if (index !== messages.length - 1 || message.role !== "user" || !images?.length) {
      return message;
    }
    return { ...message, images };
  });

  const response = await fetch(`${host.replace(/\/+$/, "")}/api/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: payloadMessages,
      stream: false,
      format: "json",
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Ollama request failed (${response.status}): ${body.slice(0, 500)}`);
  }

  const json = await response.json();
  return json.message?.content ?? "";
}

function summarizeElements(elements) {
  return elements
    .map((element) => {
      const label = element.text || element.value || element.href || "(unlabeled)";
      const kind = [element.tag, element.role, element.type].filter(Boolean).join("/");
      return `${element.id}. ${kind}: ${label}${element.disabled ? " [disabled]" : ""}`;
    })
    .join("\n");
}

function ollamaSystemPrompt(allowedHosts) {
  return `You control a browser by choosing exactly one JSON action at a time.

Return only valid JSON, with one of these shapes:
{"action":"click","element":1}
{"action":"type","element":1,"text":"text to type"}
{"action":"keypress","keys":["Enter"]}
{"action":"scroll","direction":"down"}
{"action":"wait","ms":1000}
{"action":"drag","from":{"x":10,"y":20},"to":{"x":200,"y":20}}
{"action":"click_xy","x":100,"y":200}
{"action":"done","answer":"final answer for the user"}
{"action":"stop","reason":"why you cannot continue"}

Rules:
- Use only elements listed in the page snapshot.
- Work only on these allowed hosts: ${[...allowedHosts].join(", ")}.
- Stop before credentials, sensitive information, payments, destructive changes, or third-party form submissions.
- ALWAYS return pure JSON only. Never prose.
- If a CAPTCHA or slide-to-verify challenge is visible, solve it with drag/click_xy using CAPTCHA_SLIDER coords or screenshot. Example: {"action":"drag","from":{"x":100,"y":400},"to":{"x":360,"y":400}}
- Prefer PRODUCT lines in the snapshot when shopping. Report real product name, price, and URL when done.
- Prefer completing the user's task over describing the page.
- Do not invent products, prices, or URLs that are not visible in the page snapshot or screenshot.`;
}

function ollamaUserPrompt(task, snapshot) {
  return `Task: ${task}

Current browser observation (${snapshot.source ?? "unknown"}):
URL: ${snapshot.url}
Title: ${snapshot.title}
Viewport: ${snapshot.viewport.width}x${snapshot.viewport.height}, scroll ${snapshot.viewport.scrollX},${snapshot.viewport.scrollY}
CAPTCHA/antibot: ${snapshot.captcha ? "yes" : "no"}
Product count: ${(snapshot.products ?? []).length}

Visible or accessibility-exposed interactive elements:
${summarizeElements(snapshot.elements) || "(none)"}

Browser-visible/accessibility text:
${snapshot.text || "(none)"}

A screenshot is attached when available. Use it for CAPTCHA solving and product reading.
Choose the next JSON action.`;
}

function actionForOllamaDecision(decision, snapshot) {
  if (decision.action === "click" || decision.action === "type") {
    const element = snapshot.elements.find((candidate) => candidate.id === decision.element);
    if (!element) {
      throw new Error(`Model selected missing element ${decision.element}.`);
    }
    if (element.disabled) {
      throw new Error(`Model selected disabled element ${decision.element}.`);
    }
    const actions = [{ type: "click", x: element.x, y: element.y, button: "left" }];
    if (decision.action === "type") {
      actions.push({ type: "type", text: String(decision.text ?? "") });
    }
    return actions;
  }

  if (decision.action === "keypress") {
    return [{ type: "keypress", keys: decision.keys ?? [] }];
  }

  if (decision.action === "scroll") {
    const amount = decision.direction === "up" ? -520 : 520;
    return [{ type: "scroll", scrollX: 0, scrollY: amount }];
  }

  if (decision.action === "wait") {
    return [{ type: "wait", ms: decision.ms ?? 1000 }];
  }

  if (decision.action === "click_xy") {
    return [{ type: "click", x: Number(decision.x), y: Number(decision.y), button: "left" }];
  }

  if (decision.action === "drag") {
    const from = decision.from ?? {};
    const to = decision.to ?? {};
    return [
      {
        type: "drag",
        path: [
          [Number(from.x), Number(from.y)],
          [Number(to.x), Number(to.y)],
        ],
      },
    ];
  }

  throw new Error(`Unsupported Ollama action: ${decision.action}`);
}

async function sendScreenshot(client, response, computerCall, target, model) {
  const screenshotBase64 = await target.screenshotBase64();
  return client.responses.create({
    model,
    tools: [{ type: "computer" }],
    previous_response_id: response.id,
    input: [
      {
        type: "computer_call_output",
        call_id: computerCall.call_id,
        output: {
          type: "computer_screenshot",
          image_url: `data:image/png;base64,${screenshotBase64}`,
          detail: "original",
        },
      },
    ],
  });
}

async function runOpenAIComputerUse({ target, url, task, model, maxSteps, allowedHosts }) {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY is required for --provider openai.");
  }

  const client = new OpenAI();
  await target.goto(url);
  assertAllowedUrl(await target.currentUrl(), allowedHosts);

  let response = await client.responses.create({
    model,
    tools: [{ type: "computer" }],
    input: `${task}\n\nUse the computer tool for UI interaction. Only work inside these allowed hosts: ${[
      ...allowedHosts,
    ].join(", ")}. Stop and explain if the page asks for credentials, sensitive information, payments, or destructive changes. Attempt simple CAPTCHAs.`,
  });

  for (let step = 1; step <= maxSteps; step += 1) {
    const computerCall = response.output?.find((item) => item.type === "computer_call");
    if (!computerCall) {
      const text = getOutputText(response);
      if (text) console.log(text);
      return;
    }

    console.log(`Step ${step}: ${computerCall.actions.length} action(s)`);
    await target.handleActions(computerCall.actions);
    assertAllowedUrl(await target.currentUrl(), allowedHosts);
    response = await sendScreenshot(client, response, computerCall, target, model);
  }

  throw new Error(`Stopped after --max-steps=${maxSteps} without a final answer.`);
}

async function runOllamaGoalAgent({
  target,
  url,
  task,
  model,
  maxSteps,
  allowedHosts,
  ollamaHost,
  record,
}) {
  const apiKey = process.env.OLLAMA_API_KEY;
  if (!apiKey) {
    throw new Error("OLLAMA_API_KEY is required for --provider ollama.");
  }

  await target.goto(url);
  assertAllowedUrl(await target.currentUrl(), allowedHosts);

  return executeOllamaGoal({
    target,
    task,
    model,
    maxSteps,
    allowedHosts,
    ollamaHost,
    apiKey,
    record,
  });
}

async function executeOllamaGoal({
  target,
  task,
  model,
  maxSteps,
  allowedHosts,
  ollamaHost,
  apiKey,
  record = () => {},
}) {
  const messages = [{ role: "system", content: ollamaSystemPrompt(allowedHosts) }];
  let autoCaptchaAttempts = 0;

  for (let step = 1; step <= maxSteps; step += 1) {
    const snapshot = await target.observeBrowser();
    assertAllowedUrl(snapshot.url, allowedHosts);
    record({
      type: "observation",
      step,
      url: snapshot.url,
      title: snapshot.title,
      elements: snapshot.elements,
      text: snapshot.text,
      source: snapshot.source,
      captcha: snapshot.captcha,
      products: snapshot.products?.length ?? 0,
    });

    // Auto-attempt slide CAPTCHA a few times with humanized drag, then hand to model.
    if (
      snapshot.captcha &&
      (snapshot.sliders ?? []).length &&
      (snapshot.products ?? []).length === 0 &&
      autoCaptchaAttempts < 3
    ) {
      autoCaptchaAttempts += 1;
      const slider = snapshot.sliders[0];
      const overshoot = 8 + Math.floor(Math.random() * 18);
      const dragAction = {
        type: "drag",
        path: [
          [slider.x, slider.y],
          [slider.trackRight + overshoot, slider.y + Math.round((Math.random() - 0.5) * 4)],
        ],
      };
      record({ type: "auto_captcha_drag", step, attempt: autoCaptchaAttempts, slider, dragAction });
      console.log(`Step ${step}: auto-captcha-drag (${autoCaptchaAttempts}/3)`);
      await target.handleActions([dragAction, { type: "wait", ms: 2500 }]);
      continue;
    }

    messages.push({ role: "user", content: ollamaUserPrompt(task, snapshot) });
    let images;
    try {
      images = [await target.screenshotBase64()];
    } catch {
      images = undefined;
    }
    let content = await callOllamaChat({
      host: ollamaHost,
      apiKey,
      model,
      messages,
      images,
    });
    messages.push({ role: "assistant", content });

    let decision;
    try {
      decision = extractJsonObject(content);
    } catch (error) {
      messages.push({
        role: "user",
        content: "Your previous reply was not valid JSON. Reply with one JSON action only.",
      });
      content = await callOllamaChat({
        host: ollamaHost,
        apiKey,
        model,
        messages,
        images,
      });
      messages.push({ role: "assistant", content });
      decision = extractJsonObject(content);
    }
    record({ type: "decision", step, raw: content, decision });
    console.log(`Step ${step}: ${decision.action}`);

    if (decision.action === "done") {
      console.log(decision.answer ?? "");
      return decision.answer ?? "";
    }
    if (decision.action === "stop") {
      throw new Error(decision.reason ?? "The model stopped.");
    }

    const actions = actionForOllamaDecision(decision, snapshot);
    await target.handleActions(actions);
    assertAllowedUrl(await target.currentUrl(), allowedHosts);
  }

  throw new Error(`Stopped after --max-steps=${maxSteps} without a final answer.`);
}

async function runInteractiveOllamaShell({
  target,
  url,
  model,
  maxSteps,
  allowedHosts,
  ollamaHost,
  record = () => {},
}) {
  const apiKey = process.env.OLLAMA_API_KEY;
  if (!apiKey) {
    throw new Error("OLLAMA_API_KEY is required for --provider ollama.");
  }

  await target.goto(url);
  assertAllowedUrl(await target.currentUrl(), allowedHosts);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    console.log(`Browser ready at ${await target.currentUrl()}`);
    console.log("Use /goal <task>, /open <url>, /where, or /quit.");

    while (true) {
      let answer;
      try {
        answer = await rl.question("browser> ");
      } catch (error) {
        if (error.code === "ERR_USE_AFTER_CLOSE") return;
        throw error;
      }
      const line = answer.trim();
      if (!line) continue;

      if (line === "/quit" || line === "/exit") return;
      if (line === "/where") {
        console.log(await target.currentUrl());
        continue;
      }
      if (line.startsWith("/open ")) {
        const nextUrl = line.slice("/open ".length).trim();
        addAllowedHost(allowedHosts, nextUrl);
        await target.goto(nextUrl);
        assertAllowedUrl(await target.currentUrl(), allowedHosts);
        console.log(`Opened ${await target.currentUrl()}`);
        continue;
      }
      if (line.startsWith("/goal ")) {
        const task = line.slice("/goal ".length).trim();
        await executeOllamaGoal({
          target,
          task,
          model,
          maxSteps,
          allowedHosts,
          ollamaHost,
          apiKey,
          record,
        });
        continue;
      }

      console.log("Unknown command. Use /goal <task>, /open <url>, /where, or /quit.");
    }
  } finally {
    rl.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const task = args.task ?? args.goal;
  if (args.help || !args.url || (args.provider !== "ollama" && !task)) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  const provider = assertProvider(args.provider ?? "openai");
  const url = args.url;
  const model =
    args.model ?? (provider === "ollama" ? DEFAULT_OLLAMA_MODEL : DEFAULT_OPENAI_MODEL);
  const maxSteps = Number.parseInt(args["max-steps"] ?? "30", 10);
  const allowedHosts = parseAllowedHosts(args["allowed-hosts"], url);
  const record = makeRunRecorder(args["trace-file"]);
  const userDataDir =
    args["user-data-dir"] ??
    fs.mkdtempSync(path.join(os.tmpdir(), "browser-computer-use-"));

  const target = await createBrowserTarget(args, userDataDir);

  try {
    if (provider === "openai") {
      if (!task) {
        throw new Error("--task or --goal is required for --provider openai.");
      }
      await runOpenAIComputerUse({ target, url, task, model, maxSteps, allowedHosts });
    } else if (task) {
      const answer = await runOllamaGoalAgent({
        target,
        url,
        task,
        model,
        maxSteps,
        allowedHosts,
        ollamaHost: args["ollama-host"] ?? DEFAULT_OLLAMA_HOST,
        record,
      });
      writeResultFile(args["result-file"], answer);
    } else {
      await runInteractiveOllamaShell({
        target,
        url,
        model,
        maxSteps,
        allowedHosts,
        ollamaHost: args["ollama-host"] ?? DEFAULT_OLLAMA_HOST,
        record,
      });
    }
  } finally {
    await target.close();
  }
}

const isCli = process.argv[1] === fileURLToPath(import.meta.url);
if (isCli) {
  main().catch((error) => {
    const args = parseArgs(process.argv.slice(2));
    if (args["result-file"]) {
      writeResultFile(args["result-file"], `ERROR: ${error.message}`);
    }
    console.error(error.stack || error.message);
    process.exit(1);
  });
}
