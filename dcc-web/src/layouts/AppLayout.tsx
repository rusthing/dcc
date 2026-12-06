/**
 * # 应用骨架
 *
 * 左侧导航 + 顶部说明栏 + 内容区。标题与说明由导航表推导，页面不再各写一遍。
 * dcc-web 当前没有登录页：dcc-svr 路由仍匿名，本地会话只作提示，不代表服务端
 * 权限或审计身份。写接口的审计字段由网关注入的 X-User-Id 决定。
 */

import { ApartmentOutlined, BellOutlined, DatabaseOutlined, FundOutlined, HistoryOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { Layout, Menu, Space, Tag, Typography } from 'antd';
import { Link, Outlet, useLocation } from 'react-router-dom';

const { Sider, Header, Content } = Layout;

/** 导航项；title/desc 同时用于顶栏，避免两处漂移 */
export const NAV_ITEMS = [
  {
    path: '/',
    label: '概览',
    title: '概览',
    desc: '检查项状态分布、静默情况与最近运行记录',
    icon: <FundOutlined />,
  },
  {
    path: '/datasources',
    label: '数据源',
    title: '数据源',
    desc: '连接串加密落库；只填只读账号，保存后可试连',
    icon: <DatabaseOutlined />,
  },
  {
    path: '/check-groups',
    label: '分组',
    title: '分组',
    desc: '树形分组：任意层级，检查项按组归类；删除子树前先移走检查项',
    icon: <ApartmentOutlined />,
  },
  {
    path: '/check-items',
    label: '检查项',
    title: '检查项',
    desc: '一条只读 SQL + 一种判据 + 一个周期；左侧分组树按整棵子树筛选',
    icon: <SafetyCertificateOutlined />,
  },
  {
    path: '/notify',
    label: '通知设置',
    title: '通知设置',
    desc: '全局接收目标：所有检查项的异常与执行失败共用，按严重程度路由队列',
    icon: <BellOutlined />,
  },
  {
    path: '/runs',
    label: '运行记录',
    title: '运行记录',
    desc: '每次真正执行的结果、耗时与错误；按保留天数自动清理',
    icon: <HistoryOutlined />,
  },
];

export default function AppLayout() {
  const location = useLocation();
  const current =
    NAV_ITEMS.find((item) => item.path === location.pathname) ??
    NAV_ITEMS.find((item) => item.path !== '/' && location.pathname.startsWith(item.path)) ??
    NAV_ITEMS[0];

  return (
    <Layout className="dcc-layout">
      <Sider width={208} theme="light" className="dcc-sider">
        <div className="dcc-brand">
          <span className="dcc-brand-mark">DCC</span>
          <span className="dcc-brand-text">数据检查中心</span>
        </div>
        <Menu
          mode="inline"
          selectedKeys={[current.path]}
          items={NAV_ITEMS.map((item) => ({
            key: item.path,
            icon: item.icon,
            label: <Link to={item.path}>{item.label}</Link>,
          }))}
        />
      </Sider>
      <Layout>
        <Header className="dcc-header">
          <Space size={12} align="center">
            <Typography.Title level={4} className="dcc-header-title">
              {current.title}
            </Typography.Title>
            <Typography.Text type="secondary">{current.desc}</Typography.Text>
          </Space>
          <Space size={8}>
            <Tag title="dcc 路由当前为匿名访问：审计字段由网关身份决定，未开启认证时记为系统账号">匿名访问</Tag>
          </Space>
        </Header>
        <Content className="dcc-content">
          <Outlet />
        </Content>
      </Layout>
    </Layout>
  );
}
