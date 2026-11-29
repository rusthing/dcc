import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * # 规范化 base
 *
 * `VITE_PUBLIC_BASE` 允许写成 `dcc-web`、`/dcc-web`、`/dcc-web/`，统一成
 * Vite 要求的 `/dcc-web/`；留空表示部署在域名根路径。
 */
function normalizeBase(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === '/') {
    return '/';
  }
  return `/${trimmed.replace(/^\/+|\/+$/g, '')}/`;
}

/**
 * # Vite 配置
 *
 * 开发态把 `/dcc/**` 反代到 dcc-svr（默认 127.0.0.1:9013，见 `dcc-svr.toml`
 * 的 `[web] port`）；生产态由网关做同样的转发。
 */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const proxyTarget = env.VITE_PROXY_TARGET || 'http://127.0.0.1:9013';
  const msgProxyTarget = env.VITE_MSG_PROXY_TARGET || 'http://127.0.0.1:9002';
  const base = normalizeBase(env.VITE_PUBLIC_BASE);

  return {
    base,
    plugins: [react()],
    server: {
      port: 5177,
      proxy: {
        '/dcc': {
          target: proxyTarget,
          changeOrigin: true,
        },
        // 通知目标直接读写 msg-svr；生产网关前缀是 /msg-rs-svr
        '/msg': {
          target: msgProxyTarget,
          changeOrigin: true,
        },
      },
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
      chunkSizeWarningLimit: 1400,
    },
  };
});
