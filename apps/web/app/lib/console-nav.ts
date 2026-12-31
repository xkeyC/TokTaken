import type { Tone } from '~/lib/tones'

export interface ConsoleNavItem {
  id: string
  label: string
  icon: string
  tone: Tone
  /** 缺省表示模块尚未开放 */
  to?: string
  /** 仅在指定视图下显示于侧栏主导航；缺省为个人与组织视图共用 */
  scope?: 'personal' | 'organization'
  /** 仅在组织创建人或管理员（owner / admin）身份下显示 */
  adminOnly?: boolean
  /** 顶栏搜索的附加匹配词 */
  keywords?: string
}

export const CONSOLE_NAV_ITEMS: ConsoleNavItem[] = [
  { id: 'overview', label: '总览', to: '/', icon: 'home', tone: 'blue', keywords: 'home 首页 总览 概览' },
  {
    id: 'models-tools',
    label: '模型与工具',
    to: '/models',
    icon: 'widgets',
    tone: 'purple',
    scope: 'personal',
    keywords: '模型 工具 harness 推理强度 模型速度 轮均耗时 缓存命中率 预估额度 models tools reasoning',
  },
  {
    id: 'projects',
    label: '项目备注',
    to: '/projects',
    icon: 'folder_open',
    tone: 'cyan',
    scope: 'personal',
    keywords: '项目 备注 别名 脱敏 短码 筛选 projects alias masked',
  },
  {
    id: 'org-trends',
    label: '趋势',
    to: '/trends',
    icon: 'show_chart',
    tone: 'cyan',
    scope: 'organization',
    keywords: '组织 趋势 周趋势 年度 模型演进 harness 演进 推理强度 活跃人数 缓存增效 org trends weekly',
  },
  {
    id: 'org-rankings',
    label: '组织排行榜',
    to: '/rankings',
    icon: 'leaderboard',
    tone: 'orange',
    scope: 'organization',
    keywords: '组织 排行榜 榜单 成员排行 模型排行 harness 排行 预估金额 排名 org rankings leaderboard',
  },
  {
    id: 'org-manage',
    label: '管理',
    to: '/manage',
    icon: 'settings',
    tone: 'pink',
    scope: 'organization',
    adminOnly: true,
    keywords: '组织 管理 成员 角色 邀请链接 管理员 创建人 转让 退出 org manage members invites settings',
  },
]

/** 不在主导航列表内、但仍支持顶栏快捷搜索的页面入口 */
export const CONSOLE_QUICK_SEARCH_ITEMS: ConsoleNavItem[] = [
  {
    id: 'organizations',
    label: '组织',
    to: '/organizations',
    icon: 'groups',
    tone: 'pink',
    keywords: '管理组织 视图 组织 成员 邀请 org workspace scope view',
  },
  {
    id: 'devices',
    label: '设备与密钥',
    to: '/devices',
    icon: 'devices',
    tone: 'green',
    keywords: '开始收集 token 数据 创建设备 绑定设备 device key 注册 电脑 mac 服务器 虚拟机',
  },
  {
    id: 'public-leaderboard',
    label: '公开排行榜',
    to: '/rankings',
    icon: 'emoji_events',
    tone: 'yellow',
    keywords: '公开 排行榜 榜单 社区 排名 leaderboard rank public',
  },
]
