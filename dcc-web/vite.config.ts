import { fileURLToPath, URL } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { federation } from '@module-federation/vite';
import { scopeUtilities } from './vite-plugin-scope-utilities.mjs';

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
 * 开发态把 `/dcc/**` 反代到 dcc-svr：端口由框架随机分配并登记到注册中心，
 * 本机联调从启动日志/注册中心取真实端口，写进 `VITE_PROXY_TARGET`；生产态由
 * 网关做同样的转发。
 */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const proxyTarget = env.VITE_PROXY_TARGET || 'http://127.0.0.1:9013';
  const msgProxyTarget = env.VITE_MSG_PROXY_TARGET || 'http://127.0.0.1:9002';
  const base = normalizeBase(env.VITE_PUBLIC_BASE);
  // React 必须与 uiam / 其它控制台单例共享，否则联邦窗口里会出现两份 hooks。
  const sharedReact = { singleton: true, allowNodeModulesSuffixMatch: true } as const;

  return {
    base,
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    plugins: [
      federation({
        name: 'dcc-web',
        filename: 'remoteEntry.js',
        exposes: { './dcc-app': './src/federation/DccFederatedApp.tsx' },
        shared: {
          react: sharedReact,
          'react/jsx-runtime': sharedReact,
          'react-dom': sharedReact,
          'react-dom/client': sharedReact,
        },
        bundleAllCSS: true,
        manifest: true,
        dts: false,
        // 不生成 @mf-types 类型包：同一 workspace 内各端直接引用源码类型，运行时不消费该 zip；
        // 构建容器里没有 zip 命令，插件只会留下 0 字节 @mf-types.zip 并让 mf-manifest 指向它。
      }),
      react(),
      tailwindcss(),
      scopeUtilities('.dcc-federated'),
    ],
    server: {
      port: 5177,
      origin: env.VITE_DEV_ORIGIN?.trim() || 'http://localhost:5177',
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
        '/adm': {
          target: env.VITE_ADM_PROXY_TARGET?.trim() || 'http://127.0.0.1:9007',
          changeOrigin: true,
        },
        '/adm-rs-svr': {
          target: env.VITE_ADM_PROXY_TARGET?.trim() || 'http://127.0.0.1:9007',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/adm-rs-svr/, ''),
        },
      },
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
      chunkSizeWarningLimit: 1600,
    },
    test: {
      environment: 'node',
      include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'src/**/*.test.mjs'],
    },
  };
});
