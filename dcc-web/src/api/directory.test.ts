import { describe, expect, it } from 'vitest';
import { indexOfDirectory, lookupDirectory, toDirectoryEntry } from './directory';

describe('adm 目录条目归一化', () => {
  it('用户显示名优先昵称，不用脱敏的 realName', () => {
    const entry = toDirectoryEntry('user', {
      id: '2',
      name: 'zhangwei',
      nickName: '张伟',
      realName: '张*',
      code: 'EMP-001',
      enabled: true,
    });
    expect(entry).toMatchObject({
      id: '2',
      kind: 'user',
      label: '张伟',
      name: 'zhangwei',
      enabled: true,
    });
    expect(entry?.detail).toContain('工号 EMP-001');
  });

  it('用户没有昵称时回退登录名；停用对象保留并标 enabled=false', () => {
    const entry = toDirectoryEntry('user', { id: '8', name: 'wangqiang', enabled: false });
    expect(entry?.label).toBe('wangqiang');
    expect(entry?.enabled).toBe(false);
  });

  it('组织用 fullName 展示并保留 treeCode；角色保留 groupId', () => {
    const org = toDirectoryEntry('org', {
      id: '301',
      name: '财务共享中心',
      fullName: '集团.财务共享中心',
      treeCode: '001002',
      enabled: true,
    });
    expect(org).toMatchObject({ label: '集团.财务共享中心', treeCode: '001002', enabled: true });

    const role = toDirectoryEntry('role', { id: '12', name: '值班运维', groupId: '3', enabled: true });
    expect(role).toMatchObject({ label: '值班运维', groupId: '3', enabled: true });
  });

  it('缺少 id 的行被丢弃；目录索引按种类解析', () => {
    expect(toDirectoryEntry('user', { name: 'no-id' })).toBeUndefined();
    const index = indexOfDirectory({
      users: [],
      roles: [],
      orgs: [],
      roleGroups: [],
      errors: {},
    });
    expect(lookupDirectory(index, 'user', '1')).toBeUndefined();
  });
});
