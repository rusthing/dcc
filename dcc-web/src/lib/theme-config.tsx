/** 独立站与联邦入口共用的 antd 主题；弹出层挂到窗口根节点，避免跑出窗口。 */
import { theme as antdTheme, type ThemeConfig } from 'antd';
import zhCN from 'antd/locale/zh_CN';

export function antdConfig({ dark }: { dark: boolean }): {
  locale: typeof zhCN;
  button: { autoInsertSpace: boolean };
  theme: ThemeConfig;
  getPopupContainer: (triggerNode?: HTMLElement) => HTMLElement;
} {
  return {
    locale: zhCN,
    button: { autoInsertSpace: false },
    getPopupContainer: (triggerNode?: HTMLElement) =>
      triggerNode?.closest<HTMLElement>('.dcc-federated') ?? document.body,
    theme: {
      algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
      token: {
        colorPrimary: '#1677ff',
        borderRadius: 6,
        fontSize: 14,
      },
      components: {
        Layout: {
          headerBg: dark ? '#1f1f1f' : '#ffffff',
          bodyBg: dark ? '#141414' : '#f4f6fa',
          siderBg: dark ? '#1f1f1f' : '#ffffff',
        },
        Table: {
          headerBg: dark ? '#262626' : '#fafbfd',
        },
      },
    },
  };
}
