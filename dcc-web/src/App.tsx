/**
 * # 路由表
 */

import { Navigate, Route, Routes } from 'react-router-dom';
import AppLayout from './layouts/AppLayout';
import Dashboard from './pages/Dashboard';
import CheckGroupPage from './pages/check-groups';
import CheckItemPage from './pages/check-items';
import DatasourcePage from './pages/datasources';
import NotifyPage from './pages/notify';
import RunPage from './pages/runs';

/**
 * 页面路由表：独立访问与联邦入口（MemoryRouter）共用这一份，避免两套路由定义漂移。
 */
export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppLayout />}>
        <Route index element={<Dashboard />} />
        <Route path="datasources" element={<DatasourcePage />} />
        <Route path="check-groups" element={<CheckGroupPage />} />
        <Route path="check-items" element={<CheckItemPage />} />
        <Route path="notify" element={<NotifyPage />} />
        <Route path="runs" element={<RunPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}

export default function App() {
  return <AppRoutes />;
}
