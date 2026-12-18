/**
 * Env for spawning IDE CLIs (cursor agent, codex exec) from PAMC.
 * Cursor Agent sessions inject ALL_PROXY=http://127.0.0.1:PORT — that port dies with the
 * session and child CLIs then fail with ECONNREFUSED / SSL EPROTO.
 * Set PAMC_KEEP_PROXY=1 to keep proxies.
 */
export function buildCleanCliEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (String(env.PAMC_KEEP_PROXY || '').trim() === '1') return env;
  for (const k of [
    'ALL_PROXY',
    'all_proxy',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
    'SOCKS_PROXY',
    'socks_proxy'
  ]) {
    delete env[k];
  }
  delete env.CURSOR_AGENT;
  return env;
}
