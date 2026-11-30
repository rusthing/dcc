/**
 * 联邦入口：给 uiam 桌面用的页面级模块。
 *
 * MemoryRouter 把路由关在窗口内部；页面路由复用 App.tsx 的 AppRoutes，标题映射
 * 复用 AppLayout 的 NAV_ITEMS。主题通过 props 传入（React 单例下最可靠的通道）。
 */
import { useEffect, useRef } from 'react';
import { App as AntdApp, ConfigProvider } from 'antd';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { AppRoutes } from '../App';
import { NAV_ITEMS } from '../layouts/AppLayout';
import { antdConfig } from '../lib/theme-config';
import { FederatedOverlayRoot } from '../lib/federated-overlay';
import '../styles/global.css';
import './federation.css';

export interface DccFederatedProps {
  theme?: 'light' | 'dark';
  initialPath?: string;
  onRoute?: (path: string, title: string) => void;
}

function titleOf(pathname: string): string {
  const hit = NAV_ITEMS.find(
    (item) => item.path === pathname || (item.path !== '/' && pathname.startsWith(`${item.path}/`)),
  );
  return hit ? hit.title : '数据检查中心';
}

function RouteReporter({ onRoute }: { onRoute?: DccFederatedProps['onRoute'] }) {
  const { pathname } = useLocation();
  useEffect(() => {
    onRoute?.(pathname, titleOf(pathname));
  }, [pathname, onRoute]);
  return null;
}

export default function DccFederatedApp({
  theme = 'light',
  initialPath = '/check-items',
  onRoute,
}: DccFederatedProps) {
  const entry = initialPath.startsWith('/') ? initialPath : '/check-items';
  const config = antdConfig({ dark: theme === 'dark' });
  const rootRef = useRef<HTMLDivElement>(null);
  return (
    <FederatedOverlayRoot resolve={() => rootRef.current}>
      <div ref={rootRef} className="dcc-federated" data-theme={theme}>
        <ConfigProvider {...config}>
          <AntdApp>
            <MemoryRouter initialEntries={[entry]}>
              <RouteReporter onRoute={onRoute} />
              <AppRoutes />
            </MemoryRouter>
          </AntdApp>
        </ConfigProvider>
      </div>
    </FederatedOverlayRoot>
  );
}
