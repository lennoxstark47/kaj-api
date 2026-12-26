import type { KeyObject } from 'node:crypto';
import { config } from '../../config.js';

export type GithubSettings = {
  appId: string;
  slug: string;
  privateKey: KeyObject;
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  url: string;
  apiUrl: string;
};

/** Empty when GitHub is off. The settings are all there or none is, which config.ts checks. */
export function githubSettings(): GithubSettings | null {
  const env = config();
  if (!env.GITHUB_APP_ID) return null;
  return {
    appId: env.GITHUB_APP_ID,
    slug: env.GITHUB_APP_SLUG!,
    privateKey: env.GITHUB_PRIVATE_KEY!,
    clientId: env.GITHUB_CLIENT_ID!,
    clientSecret: env.GITHUB_CLIENT_SECRET!,
    webhookSecret: env.GITHUB_WEBHOOK_SECRET!,
    url: env.GITHUB_URL,
    apiUrl: env.GITHUB_API_URL,
  };
}
