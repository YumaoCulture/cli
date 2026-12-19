export interface ResourceAliasRule {
  module: string
  resource: string
  topLevelAlias: string
  description: string
}

export interface ModuleActionAliasRule {
  module: string
  resource: string
  action: string
  alias: string
}

/**
 * 常用资源顶层短别名（规范全称 `yumao <module> <resource> <action>` 始终保留）。
 * 不包含任何私有业务字段定义，仅按公开通用路径模式映射。
 */
export const RESOURCE_TOP_ALIASES: readonly ResourceAliasRule[] = [
  { module: 'core', resource: 'streamer', topLevelAlias: 'streamer', description: '主播档案管理' },
  {
    module: 'core',
    resource: 'platform-account',
    topLevelAlias: 'account',
    description: '平台账号管理',
  },
  {
    module: 'core',
    resource: 'streamer-account',
    topLevelAlias: 'binding',
    description: '主播与平台账号关联管理',
  },
  {
    module: 'core',
    resource: 'pending-item',
    topLevelAlias: 'pending',
    description: '待确认事项查询与处理',
  },
  {
    module: 'core',
    resource: 'operation-log',
    topLevelAlias: 'audit',
    description: '操作日志查询',
  },
  {
    module: 'script-center',
    resource: 'catalog',
    topLevelAlias: 'script',
    description: '浏览器脚本目录查询',
  },
]

export const MODULE_SHORT_ALIASES: readonly ModuleActionAliasRule[] = [
  { module: 'ops', resource: 'record-field', action: 'list', alias: 'fields' },
  { module: 'ops', resource: 'record-overlap', action: 'list', alias: 'check-overlap' },
  { module: 'ops', resource: 'weekly-metric', action: 'detail', alias: 'metric' },
]
