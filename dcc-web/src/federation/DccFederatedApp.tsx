/**
 * 联邦入口：给 uiam 桌面用的页面级模块。
 *
 * MemoryRouter 把路由关在窗口内部；页面路由复用 App.tsx 的 AppRoutes，标题映射
 * 复用 AppLayout 的 NAV_ITEMS。主题通过 props 传入（React 单例下最可靠的通道）。
 */
import { useEffect, useRef } from 'react';
import { App as AntdApp, ConfigProvider } from 'antd';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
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
  /**
   * 宿主拿到的窗口内导航入口。交了就只换页面（保住窗口内的展开状态和草稿），
   * 不交则宿主退回「改 key 重挂」的老办法。
   */
  navRef?: { current: { go: (path: string) => void } | null };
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

/**
 * 把窗口内的 navigate 交给宿主。
 *
 * uiam 标题栏的前进 / 后退优先走这里：只换当前页，窗口里的展开状态、表单草稿都留着。
 * 宿主拿不到这个入口（旧版远端模块，或组件还没挂上）时才退回「改 key 重挂远端组件」。
 * 用 replace 是因为历史由宿主统一记，子应用再 push 一条只会长出一份对不上的栈。
 */
function NavBridge({ navRef }: { navRef?: DccFederatedProps["navRef"] }) {
  const navigate = useNavigate();
  useEffect(() => {
    if (!navRef) return;
    navRef.current = { go: (path: string) => navigate(path, { replace: true }) };
    return () => {
      navRef.current = null;
    };
  }, [navRef, navigate]);
  return null;
}

export default function DccFederatedApp({
  theme = 'light',
  initialPath = '/check-items',
  onRoute,
  navRef,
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
              <NavBridge navRef={navRef} />
              <AppRoutes />
            </MemoryRouter>
          </AntdApp>
        </ConfigProvider>
      </div>
    </FederatedOverlayRoot>
  );
}
