// Sign-in page HTML renderer for controlled remote web access (k-proactive-1):
// produces a self-contained, zero-script login form with escaped alerts and safe redirect targets.
//
// Caller: `channels/page/page-auth.ts`.

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function loginHtml(nextPath: string, errorText?: string, passwordConfigured = true): string {
  const alertBlock = errorText === undefined
    ? ""
    : `<div class="alert" role="alert">${escapeHtml(errorText)}</div>`;
  const hint = passwordConfigured
    ? "Enter your web password, or send /web in Telegram for a single-use sign-in link."
    : "HOMEAGENT_WEB_PASSWORD is not set. Set it with `homeagent env set HOMEAGENT_WEB_PASSWORD` or send /web in Telegram.";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>homeAgent Sign In</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; background: Canvas; color: CanvasText; }
  main { width: 100%; max-width: 360px; padding: 24px; border: 1px solid GrayText; border-radius: 12px; box-sizing: border-box; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p.hint { margin: 0 0 16px; font-size: 13px; opacity: 0.8; line-height: 1.45; }
  label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
  input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; font-size: 15px; border: 1px solid GrayText; border-radius: 8px; margin-bottom: 14px; }
  input[type="password"]:focus-visible, button:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
  button { width: 100%; padding: 10px 14px; font-size: 15px; font-weight: 600; border: none; border-radius: 8px; cursor: pointer; background: AccentColor; color: AccentColorText; }
  .alert { margin-bottom: 14px; padding: 10px 12px; border-radius: 8px; border: 1px solid #d93025; font-size: 13px; color: #d93025; }
</style>
</head>
<body>
<main>
  <h1>homeAgent Sign In</h1>
  <p class="hint">${escapeHtml(hint)}</p>
  ${alertBlock}
  <form method="post" action="/auth/login">
    <input type="hidden" name="next" value="${escapeHtml(nextPath)}">
    <label for="ha-pw">Web password</label>
    <input id="ha-pw" name="password" type="password" autocomplete="current-password" autofocus ${passwordConfigured ? "required" : "disabled"}>
    <button type="submit" ${passwordConfigured ? "" : "disabled"}>Sign in</button>
  </form>
</main>
</body>
</html>`;
}
