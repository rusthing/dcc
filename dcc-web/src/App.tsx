/**
 * # 路由表
 */

import { Navigate, Route, Routes } from 'react-router-dom';
import AppLayout from './layouts/AppLayout';
import Dashboard from './pages/Dashboard';
import CheckItemPage from './pages/check-items';
import DatasourcePage from './pages/datasources';
import RunPage from './pages/runs';

export default function App() {
  return (
    <Routes>
      <Route element={<AppLayout />}>
        <Route index element={<Dashboard />} />
        <Route path="datasources" element={<DatasourcePage />} />
        <Route path="check-items" element={<CheckItemPage />} />
        <Route path="runs" element={<RunPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
