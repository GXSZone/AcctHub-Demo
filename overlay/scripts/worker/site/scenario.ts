import { z } from 'zod';
import { api } from '../../../apps/web/shop';

export const roles = ['member', 'admin', 'agent', 'agentB'] as const;
export type Role = (typeof roles)[number];
const key = 'accthub.demo.seed';
const previewKey = 'accthub.demo.initial';
const shopKey = 'accthub.demo.shop';
export type Branch = 'a' | 'b';
export function chooseShop(branch?: Branch) {
  if (branch) sessionStorage.setItem(shopKey, new Date().toISOString().slice(0, 10) + ':' + branch);
  else sessionStorage.removeItem(shopKey);
}

export function scenarioContext(path: string) {
  const seed = scenarioSeed();
  try {
    // 进入交易或登录后，后续访问只读取该场景的实际库存与展示配置。
    if (path === '/demo/login' || path.startsWith('/guest/') && !path.startsWith('/guest/policy') && !path.startsWith('/guest/form'))
      sessionStorage.removeItem(previewKey);
    const selected = sessionStorage.getItem(shopKey);
    const day = new Date().toISOString().slice(0, 10);
    if (selected === day + ':a' || selected === day + ':b') return seed + selected.slice(-2);
  } catch {
    // 禁用会话存储时仍支持浏览主店。
  }
  return seed;
}

let fallback: string | undefined;
function createSeed() {
  return (crypto.randomUUID() + crypto.randomUUID()).replaceAll('-', '');
}

export function scenarioSeed() {
  try {
    const stored = sessionStorage.getItem(key);
    if (stored && /^[a-f0-9]{64}$/.test(stored)) return stored;
    const seed = createSeed();
    sessionStorage.setItem(key, seed);
    sessionStorage.setItem(previewKey, seed);
    return seed;
  } catch {
    return (fallback ??= createSeed());
  }
}

export function initialCatalog() {
  const seed = scenarioSeed();
  try {
    return sessionStorage.getItem(previewKey) === seed && !sessionStorage.getItem(shopKey);
  } catch {
    return !!fallback;
  }
}

export function resetScenario() {
  fallback = undefined;
  try {
    sessionStorage.removeItem(key);
    chooseShop();
  } catch {
    // 禁用会话存储时仅清空内存中的场景。
  }
}

export async function enter(role: Role) {
  const response = await api(z.object({ token: z.string().length(64) }), '', '/demo/login', {
    method: 'POST',
    body: JSON.stringify({ seed: scenarioSeed(), role }),
  });
  chooseShop();
  return response.token;
}
