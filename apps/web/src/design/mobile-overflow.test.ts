import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const locales = ["en", "ur"] as const;
const paths = [
  "",
  "/donate",
  "/donor-wall",
  "/causes",
  "/contact",
  "/about",
  "/facilities",
  "/daily-life",
  "/transparency",
  "/student-work",
  "/teacher-work",
  "/new-projects",
  "/trail",
  "/sign-in",
  "/signup",
  "/design",
];

const chrome = [
  process.env.CHROME_PATH,
  "/usr/local/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
].find((bin) => bin && existsSync(bin));

function connect(wsUrl: string) {
  let id = 0;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  const ws = new WebSocket(wsUrl);
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number;
      result?: unknown;
      error?: unknown;
    };
    if (!message.id || !pending.has(message.id)) return;
    const waiter = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) waiter?.reject(new Error(JSON.stringify(message.error)));
    else waiter?.resolve(message.result);
  });
  return {
    ready: new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("Chrome socket failed")));
    }),
    send(method: string, params: object = {}, sessionId?: string) {
      const msgId = ++id;
      return new Promise((resolve, reject) => {
        pending.set(msgId, { resolve, reject });
        ws.send(JSON.stringify({ id: msgId, method, params, sessionId }));
      });
    },
    close() {
      ws.close();
    },
  };
}

const measure = `(() => {
  const root = document.documentElement;
  const width = root.clientWidth;
  const offenders = [];
  const clippedByAncestor = (el) => {
    let parent = el.parentElement;
    while (parent && parent !== root) {
      if (parent !== document.body) {
        const overflow = getComputedStyle(parent).overflowX;
        if (overflow === "auto" || overflow === "scroll" || overflow === "hidden" || overflow === "clip")
          return true;
      }
      parent = parent.parentElement;
    }
    return false;
  };
  for (const el of document.querySelectorAll("body *")) {
    const box = el.getBoundingClientRect();
    if (box.width < 4 || box.height < 4) continue;
    const left = box.left + scrollX;
    const right = box.right + scrollX;
    if (left >= -1 && right <= width + 1) continue;
    if (clippedByAncestor(el)) continue;
    const name = el.classList?.length ? [...el.classList].slice(0, 2).join(".") : el.tagName;
    offenders.push(name + " " + Math.round(left) + ".." + Math.round(right));
    if (offenders.length > 4) break;
  }
  const media = [...document.querySelectorAll("img, video, iframe")].filter((el) => {
    const box = el.getBoundingClientRect();
    return box.width > width + 1 || box.height > window.innerHeight * 0.9;
  }).slice(0, 3).map((el) => el.tagName + " " + Math.round(el.getBoundingClientRect().width) + "x" + Math.round(el.getBoundingClientRect().height));
  return {
    overflow: root.scrollWidth > width + 1,
    scrollX: Math.round(scrollX),
    offenders,
    media,
  };
})()`;

async function appOrigin() {
  if (process.env.CI || !chrome) return undefined;
  const origin = process.env.MOBILE_OVERFLOW_URL ?? "http://127.0.0.1:3000";
  try {
    const response = await fetch(`${origin}/en`, {
      signal: AbortSignal.timeout(2000),
    });
    const html = await response.text();
    return html.includes("Markaz") || html.includes("العظیم") ? origin : undefined;
  } catch {
    return undefined;
  }
}

it(
  "keeps the main public pages inside a 390px phone in English and Urdu",
  async (context) => {
    const origin = await appOrigin();
    if (!origin || !chrome) {
      context.skip();
      return;
    }
    const userData = await mkdtemp(path.join(tmpdir(), "tazkiyah-overflow-"));
    const browser = spawn(
      chrome,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--hide-scrollbars",
        "--remote-debugging-port=9333",
        `--user-data-dir=${userData}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let socket: ReturnType<typeof connect> | undefined;
    try {
      const wsUrl = await debuggerUrl(browser);
      socket = connect(wsUrl);
      await socket.ready;
      const failures: string[] = [];
      for (const locale of locales) {
        for (const route of paths) {
          const target = (await socket.send("Target.createTarget", {
            url: "about:blank",
          })) as { targetId: string };
          const attached = (await socket.send("Target.attachToTarget", {
            targetId: target.targetId,
            flatten: true,
          })) as { sessionId: string };
          const send = (method: string, params?: object) =>
            socket?.send(method, params, attached.sessionId);
          await send("Page.enable");
          await send("Runtime.enable");
          await send("Emulation.setDeviceMetricsOverride", {
            width: 390,
            height: 844,
            deviceScaleFactor: 1,
            mobile: true,
          });
          await send("Page.navigate", { url: `${origin}/${locale}${route}` });
          await new Promise((resolve) => setTimeout(resolve, 700));
          if (route === "") {
            await send("Runtime.evaluate", {
              expression: `document.querySelector(".nav-menu")?.setAttribute("open","")`,
            });
          }
          const evaluated = (await send("Runtime.evaluate", {
            expression: measure,
            returnByValue: true,
          })) as { result?: { value?: Measured } };
          const measured = evaluated.result?.value;
          if (
            !measured ||
            measured.overflow ||
            measured.scrollX !== 0 ||
            measured.offenders.length ||
            measured.media.length
          ) {
            failures.push(
              `/${locale}${route} ${JSON.stringify(measured ?? "no measure")}`,
            );
          }
          await socket.send("Target.closeTarget", { targetId: target.targetId });
        }
      }
      expect(failures).toEqual([]);
    } finally {
      socket?.close();
      if (browser.exitCode === null) {
        browser.kill();
        await new Promise((resolve) => browser.once("exit", resolve));
      }
      await rm(userData, { recursive: true, force: true }).catch(() => undefined);
    }
  },
  180_000,
);

type Measured = {
  overflow: boolean;
  scrollX: number;
  offenders: string[];
  media: string[];
};

function debuggerUrl(browser: ChildProcess) {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chrome did not open a debugger")), 15_000);
    browser.stderr?.on("data", (chunk: Buffer) => {
      const match = String(chunk).match(/ws:\/\/\S+/);
      if (!match) return;
      clearTimeout(timer);
      resolve(match[0]);
    });
    browser.on("exit", () => {
      clearTimeout(timer);
      reject(new Error("Chrome exited before the debugger opened"));
    });
  });
}
