// Configuration is not proof of delivery. Use the same checks for health and dispatch.
function destination() {
  const local = process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";
  const address = process.env.MAIL_RELAY_URL || (local ? "http://localhost:8787/send" : "");
  const key = process.env.MAIL_RELAY_KEY;
  if (!key?.trim() || /[\r\n\0]/.test(key) || !URL.canParse(address)) return null;
  const url = new URL(address);
  if (url.username || url.password || url.hash) return null;
  const loopback = local && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
  return { address, key };
}

export function mailConfigured() {
  return destination() !== null;
}

// A timeout is ambiguous. Never retry a customer message or follow a redirect with its contents.
export async function postMail(message: Record<string, string>) {
  const relay = destination();
  if (!relay) {
    console.error("[mail] Relay not configured or invalid");
    return false;
  }
  try {
    const response = await fetch(relay.address, {
      method: "POST", redirect: "error",
      headers: { "Content-Type": "application/json", "x-relay-key": relay.key },
      body: JSON.stringify(message), signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) console.error(`[mail] Relay rejected message: ${response.status}`);
    return response.ok;
  } catch {
    console.error("[mail] Relay unavailable");
    return false;
  }
}
