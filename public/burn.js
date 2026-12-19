const SALT_KEY = "burn:salt", HASH_KEY = "burn:hash";
const get = (key) => { try { return localStorage.getItem(key); } catch { return null; } };

async function digest(salt, pin) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${pin}`));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const hasBurnPin = () => !!(get(SALT_KEY) && get(HASH_KEY));

export async function setBurnPin(pin) {
  if (!/^\d{4}$/.test(pin) || pin === "0000") throw new Error("invalid");
  const salt = crypto.randomUUID();
  const hash = await digest(salt, pin);
  localStorage.setItem(SALT_KEY, salt);
  localStorage.setItem(HASH_KEY, hash);
}

export function clearBurnPin() {
  localStorage.removeItem(SALT_KEY);
  localStorage.removeItem(HASH_KEY);
}

export async function isBurnPin(pin) {
  const salt = get(SALT_KEY), saved = get(HASH_KEY);
  return !!salt && !!saved && await digest(salt, pin) === saved;
}
