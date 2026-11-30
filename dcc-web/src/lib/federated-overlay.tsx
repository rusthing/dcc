/**
 * # Modal / Drawer 的挂载点
 *
 * 嵌进 uiam 桌面后，antd 默认把对话框挂到 `document.body`，遮罩会按整块屏幕
 * 居中、盖住别的窗口。这里改成挂当前窗口的根节点，遮罩只盖这一扇窗。
 */

import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { Drawer as AntDrawer, Modal as AntModal } from 'antd';
import type { DrawerProps, ModalProps } from 'antd';

type ContainerResolver = () => HTMLElement | null;

const OverlayContainerContext = createContext<ContainerResolver | null>(null);

export function FederatedOverlayRoot({
  resolve,
  children,
}: {
  resolve: ContainerResolver;
  children: ReactNode;
}) {
  return <OverlayContainerContext.Provider value={resolve}>{children}</OverlayContainerContext.Provider>;
}

function useContainer(): () => HTMLElement {
  const resolve = useContext(OverlayContainerContext);
  return useMemo(() => () => resolve?.() ?? document.body, [resolve]);
}

export function Modal(props: ModalProps) {
  const container = useContainer();
  return <AntModal {...props} getContainer={props.getContainer ?? container} />;
}

export function Drawer(props: DrawerProps) {
  const container = useContainer();
  return <AntDrawer {...props} getContainer={props.getContainer ?? container} />;
}
