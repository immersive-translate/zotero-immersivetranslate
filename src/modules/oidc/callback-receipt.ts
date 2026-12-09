export type LoopbackCallbackResult =
  | "received"
  | "denied"
  | "invalid"
  | "failed";

// Hashes cover the exact inline contents below, including surrounding newlines.
export const callbackReceiptCsp =
  "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; img-src data:; " +
  "script-src 'sha256-jME57I006mAxbz3cta5dHRWKrLlKXPXNyakb+PEMIWc='; " +
  "style-src 'sha256-8HWrq8i2jhpqhinxsmkTYYXlV7tSlJPG3vOHBqgkd6g='";

const messages = {
  en: {
    brand: "Immersive Translate",
    context: "Zotero sign-in",
    closeHelp: "You can close this tab.",
    received: {
      title: "Authorization successful",
      detail:
        "Return to Zotero’s Account section to check your sign-in status.",
    },
    denied: {
      title: "Authorization canceled",
      detail:
        "The authorization request was declined. If you still want to sign in, start again in Zotero.",
    },
    invalid: {
      title: "Sign-in link invalid or expired",
      detail:
        "This link could not be used. Return to Zotero and start signing in again.",
    },
    failed: {
      title: "Authorization failed",
      detail:
        "The sign-in service could not complete authorization. Return to Zotero and try signing in again.",
    },
  },
  "zh-CN": {
    brand: "沉浸式翻译",
    context: "Zotero 登录",
    closeHelp: "你可以关闭这个标签页。",
    received: {
      title: "授权成功",
      detail: "请返回 Zotero 的「账号」查看登录状态。",
    },
    denied: {
      title: "授权已取消",
      detail: "本次授权未获允许。如需登录，请返回 Zotero 重新发起登录。",
    },
    invalid: {
      title: "登录链接无效或已过期",
      detail: "此链接无法使用。请返回 Zotero，重新发起登录。",
    },
    failed: {
      title: "授权失败",
      detail: "登录服务未能完成授权。请返回 Zotero 重试。",
    },
  },
};

// The bundled addon/content/icons/favicon.png, inlined for the one-shot listener.
const brandIcon =
  "data:image/png;base64," +
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAADIklEQVR4XmNggAJnMXXPBSZx6w7YFVw8YFd4iVZ4lXnKrghZkwQmRkYmmN0MtZqeHa98Ov/TEy82" +
  "jd/EwsjEwmAvqupKT4uR7cpUsi1imGUUtWKgHHDYvugqww6bnBOEHPAmZvL/t8kz/r+JnEjVaHrk2fIN5ICThBzw4/it/yDwbf1p3A4I6Pn/OhCCXwHZhMw" +
  "EyVPVAb9vPQc7Egb+vv/y/9vGM/9fh0/A6RisDniTOP3/39efUPC/n7/B5v779hNDDuZTdAfAHPL74WucjsDqAFBckwJgDniXv+D/+8plULz8/5dFh/7///" +
  "0XEnXAkMAWJQQd8HnG7v8fuzf9h/nu5+m7YP7X5UfhbsQX12BHAAEoOshywJuEaWCN6InwfflSohzwvnI5Qh2WhEkwBCh3wDK4A8C5A620JeiAz9N2/f/" +
  "YuRE1CoD8r8uOEBUC77Ln/v954jYYv/LvJt0BxCRGdF+9TZ/9HxRF77LnESwLcGfDt5///0XC8Gz4/ReKOEgNigN8u/7/efYOkmW//Pj/OrgPryOoWhCBHP" +
  "KhZgVKoH2asI2+Dvhx+AaKA37deEo/B4AqrP+//4Ad8H3vFbhD3uXgTgtER8HbzDnghPU2ZSZOH32ZfwAS95+//38d0vf/z1NIWvi25RxpdQE4UQGzDCz7" +
  "gLISwZoNnPjeQyzcfBas/su8/QQTI84QABUaMAAq3wk5ADnx/Th2C1xtf997GW4GrsSIOwqAxSbCAcsJOgA98aGXH7gSI940AKpAQODL4kN4HYCc+H5deQ" +
  "yuN2D457n7eBMjXgeAqlAwAFapIEeAKhZYdQuqemHRgpL4gnuxFEzQtIElMeJ1AKglA2pMYAOg6hnsACyJDz29wB2IpWQkmA1BjgCFBCw6YI6BOQA58eEq+" +
  "99ET/7/D1o+oCdGgg5A8Q22RqdfF6Ihiq9jA9WLXiOS5gAa9JzADphnHLOGUD6nlfwJx9KbDB7iWn60soCQuYWqTjXgDmqvXvAsQoqpLb/BMv0AOxMLO9g" +
  "BjEAUIm0YvdEy/eBFl6rHQPyEVni3be6ZTCW7YlYmZjaQ3QCqCZMUVop4nQAAAABJRU5ErkJggg==";

const styles = `
  :root {
    color-scheme: light dark;
    --page: #f9f4f7;
    --card: #fff;
    --line: #e8dfe4;
    --ink: #241a22;
    --muted: #64555f;
    --shadow: #48203814;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --page: #1b1519;
      --card: #261e24;
      --line: #4d3b49;
      --ink: #fcf4fa;
      --muted: #d3c0ce;
      --shadow: #0004;
    }
  }
  * { box-sizing: border-box; }
  body {
    min-height: 100vh;
    min-height: 100dvh;
    margin: 0;
    display: grid;
    place-items: center;
    padding: clamp(1rem, 5vw, 3rem);
    color: var(--ink);
    background: var(--page);
    font: 1rem/1.6 system-ui, sans-serif;
  }
  main {
    width: min(100%, 30rem);
    min-width: 0;
    padding: clamp(1.25rem, 6vw, 2.5rem);
    border: 1px solid var(--line);
    border-radius: 1.25rem;
    background: var(--card);
    box-shadow: 0 10px 32px var(--shadow);
    overflow-wrap: anywhere;
  }
  header { display: flex; gap: .75rem; align-items: center; }
  header img { flex: none; }
  header p { font-size: .875rem; }
  h1 {
    margin: 1.5rem 0 .5rem;
    font-size: clamp(1.5rem, 1.25rem + 1vw, 2rem);
    line-height: 1.25;
  }
  p { margin: 0; color: var(--muted); }
  footer { margin-top: 1.5rem; border-top: 1px solid var(--line); padding-top: 1rem; }
  footer p { font-size: .875rem; }
`;

const script = `
  try {
    const clean = new URL(location.href);
    clean.search = "";
    clean.hash = "";
    if (clean.href !== location.href) history.replaceState(null, "", clean.href);
  } catch { /* Some browser contexts block History API changes. */ }
`;

// Only literals from the selected language and outcome enter the HTML.
export function renderCallbackReceipt(
  result: LoopbackCallbackResult,
  locale: string,
): string {
  const lang = /^zh(?:-|$)/i.test(locale) ? "zh-CN" : "en";
  const copy = messages[lang];
  const { title, detail } = copy[result];
  return `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · ${copy.brand}</title>
  <script>${script}</script>
  <link rel="icon" href="${brandIcon}">
  <style>${styles}</style>
</head>
<body>
  <main>
    <header>
      <img src="${brandIcon}" alt="" width="32" height="32">
      <div><strong>${copy.brand}</strong><p>${copy.context}</p></div>
    </header>
    <h1>${title}</h1>
    <p>${detail}</p>
    <footer>
      <p>${copy.closeHelp}</p>
    </footer>
  </main>
</body>
</html>`;
}
