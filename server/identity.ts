import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export interface CurrentAccount {
  emailHash: string;
  updatedAt: number;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export async function readCurrentAccount(path: string): Promise<CurrentAccount | undefined> {
  try {
    const data = JSON.parse(await readFile(path, "utf8"));
    if (typeof data?.email !== "string" || !data.email.trim() || !Number.isFinite(data.updated_at)) {
      return;
    }
    return { emailHash: hash(data.email.trim().toLowerCase()), updatedAt: data.updated_at };
  } catch {
    // Missing, busy or midway through replacement. Keep the last good baseline.
    return;
  }
}

const identifiers = ["account_id", "chatgpt_account_id", "chatgpt_user_id", "user_id", "sub"];
const names = ["tokens", ...identifiers, "https://api.openai.com/auth",
  "id_token", "access_token"].map(key => ({ key, bytes: Buffer.from(key) }));

// Modify only a private read buffer. Before decoding any JSON string, blank
// unrelated strings, including keys, signatures and opaque credentials. Only
// a JWT's middle segment can survive, and only for the two named tokens.
function project(bytes: Buffer, retainPayloads: boolean) {
  let field: string | undefined;
  try {
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] !== 34) continue;
      const start = ++i;
      while (i < bytes.length && bytes[i] !== 34) {
        if (bytes[i] === 92) i++;
        i++;
      }
      if (i >= bytes.length) return;
      let next = i + 1;
      while (next < bytes.length && bytes[next] <= 32) next++;
      const value = bytes.subarray(start, i);
      if (bytes[next] === 58) {
        field = names.find(entry => entry.bytes.equals(value))?.key;
        if (!field) value.fill(32);
        continue;
      }
      if (retainPayloads && (field === "id_token" || field === "access_token")) {
        const first = value.indexOf(46);
        const second = value.indexOf(46, first + 1);
        if (first > 0 && second > first + 1 && second === value.lastIndexOf(46)) {
          value.fill(32, 0, first + 1);
          value.fill(32, second);
        } else value.fill(32);
      } else if (!field || !identifiers.includes(field)) {
        value.fill(32);
      }
      field = undefined;
    }
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    // Ignore incomplete documents without surfacing JSON excerpts.
    return;
  } finally {
    bytes.fill(0);
  }
}

function identifier(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return hash(value.trim());
  }
}

// Hash each dimension separately. A team account_id can be shared by many users.
export interface CodexIdentity {
  workspace?: string;
  user?: string;
  subject?: string;
}

export function codexIdentity(bytes: Buffer): CodexIdentity | undefined {
  const data = project(bytes, true);
  const tokens = data?.tokens;
  let workspace = identifier(tokens?.account_id, data?.account_id,
    tokens?.chatgpt_account_id, data?.chatgpt_account_id);
  let user = identifier(tokens?.chatgpt_user_id, data?.chatgpt_user_id, tokens?.user_id, data?.user_id);
  let subject = identifier(tokens?.sub, data?.sub);

  // Public claims are hints for change detection only, never proof of login.
  for (const middle of [tokens?.id_token, tokens?.access_token]) {
    if (workspace && user && subject) break;
    if (typeof middle !== "string" || !/^[A-Za-z0-9_-]+$/.test(middle.trim())) continue;
    const claims = project(Buffer.from(middle.trim(), "base64url"), false);
    const auth = claims?.["https://api.openai.com/auth"];
    workspace ??= identifier(auth?.chatgpt_account_id, claims?.chatgpt_account_id);
    user ??= identifier(auth?.chatgpt_user_id, claims?.chatgpt_user_id, auth?.user_id, claims?.user_id);
    subject ??= identifier(claims?.sub);
  }
  return workspace || user || subject ? { workspace, user, subject } : undefined;
}

export async function readCodexIdentity(path: string) {
  try {
    return codexIdentity(await readFile(path));
  } catch {
    return undefined;
  }
}
