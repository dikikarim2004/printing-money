import { config } from "./config.js";
import { decryptSecret, encryptPrivateKey } from "./wallet.js";

export function encryptApiKey(apiKey: string): string {
  return encryptPrivateKey(apiKey);
}

export function encryptGmgnApiKey(apiKey: string): string {
  return encryptApiKey(apiKey);
}

export function resolveGmgnApiKey(encryptedApiKey?: string | null): string | undefined {
  if (encryptedApiKey) return decryptSecret(encryptedApiKey);
  return config.GMGN_API_KEY || undefined;
}
