import { Command } from 'commander'
import type { CatalogTool } from '../mcp/catalog.js'
import { MODULE_SHORT_ALIASES, RESOURCE_TOP_ALIASES } from './aliases.js'

export interface DynamicToolInvokeContext {
  tool: CatalogTool
  flagValues: Record<string, unknown>
  inlineJson?: string
  inputFile?: string
  useStdin?: boolean
  command: Command
}

export type ToolInvoker = (ctx: DynamicToolInvokeContext) => Promise<void>

export function snakeToKebab(name: string): string {
  return name.replaceAll('_', '-')
}

function describePropertyType(schema: Record<string, unknown>): string {
  const type = schema.type
  const enumVals = Array.isArray(schema.enum) ? ` (${schema.enum.join('|')})` : ''
  const typeText = Array.isArray(type) ? type.join('|') : typeof type === 'string' ? type : 'any'
  return `${typeText}${enumVals}`
}

export function registerToolActionCommand(
  parent: Command,
  actionName: string,
  tool: CatalogTool,
  invoke: ToolInvoker,
): Command {
  const summary =
    tool.title && tool.title !== tool.name ? `${tool.title}（${tool.name}）` : tool.name
  const cmd = parent
    .command(actionName)
    .description(tool.description ? `${summary}\n${tool.description}` : summary)
    .option('--input <json>', '行内 JSON 请求参数对象')
    .option('-f, --input-file <path>', '从 JSON 文件读取请求参数（传 - 表示标准输入）')
    .option('--stdin', '从标准输入读取 JSON 请求参数')

  const schemaProps =
    tool.inputSchema.properties && typeof tool.inputSchema.properties === 'object'
      ? (tool.inputSchema.properties as Record<string, Record<string, unknown>>)
      : {}
  const requiredSet = new Set(
    Array.isArray(tool.inputSchema.required)
      ? tool.inputSchema.required.filter((item): item is string => typeof item === 'string')
      : [],
  )

  const propEntries: Array<{ key: string; optionAttr: string }> = []
  const reservedNames = new Set([
    'input',
    'input-file',
    'stdin',
    'json',
    'format',
    'fields',
    'profile',
    'server',
    'yes',
    'dry-run',
    'idempotency-key',
    'no-retry',
    'all-pages',
    'verbose',
    'help',
    'version',
  ])

  for (const [propName, propSchema] of Object.entries(schemaProps)) {
    if (propName === 'idempotency_key') continue
    const kebab = snakeToKebab(propName)
    if (reservedNames.has(kebab)) continue

    const requiredTag = requiredSet.has(propName) ? '[必填] ' : ''
    const typeInfo = describePropertyType(propSchema)
    const rawDesc = typeof propSchema.description === 'string' ? ` - ${propSchema.description}` : ''
    cmd.option(`--${kebab} <value>`, `${requiredTag}${typeInfo}${rawDesc}`)
    const camelAttr = kebab.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase())
    propEntries.push({ key: propName, optionAttr: camelAttr })
  }

  cmd.action(async (localOpts: Record<string, unknown>, commandObj: Command) => {
    const flagValues: Record<string, unknown> = {}
    for (const entry of propEntries) {
      if (localOpts[entry.optionAttr] !== undefined) {
        flagValues[entry.key] = localOpts[entry.optionAttr]
      }
    }

    await invoke({
      tool,
      flagValues,
      inlineJson: typeof localOpts.input === 'string' ? localOpts.input : undefined,
      inputFile: typeof localOpts.inputFile === 'string' ? localOpts.inputFile : undefined,
      useStdin: localOpts.stdin === true,
      command: commandObj,
    })
  })

  return cmd
}

export function attachDynamicCommands(
  program: Command,
  tools: readonly CatalogTool[],
  invoke: ToolInvoker,
): void {
  const existingTopLevel = new Set(program.commands.map((c) => c.name()))
  const moduleCommands = new Map<string, Command>()
  const resourceCommands = new Map<string, Command>()
  const aliasTopCommands = new Map<string, Command>()

  const getOrCreateModule = (moduleName: string): Command => {
    const found = moduleCommands.get(moduleName)
    if (found) return found
    const existing = program.commands.find((c) => c.name() === moduleName)
    if (existing) {
      moduleCommands.set(moduleName, existing)
      return existing
    }
    const cmd = program.command(moduleName).description(`模块 ${moduleName} 业务命令`)
    moduleCommands.set(moduleName, cmd)
    return cmd
  }

  const getOrCreateResource = (moduleName: string, resourceName: string): Command => {
    const key = `${moduleName}/${resourceName}`
    const found = resourceCommands.get(key)
    if (found) return found
    const modCmd = getOrCreateModule(moduleName)
    const resCmd = modCmd.command(resourceName).description(`资源 ${moduleName}/${resourceName}`)
    resourceCommands.set(key, resCmd)
    return resCmd
  }

  for (const tool of tools) {
    const { module, resource, action } = tool.yumao

    // 1. 完整规范路径：yumao <module> <resource> <action>
    const resCmd = getOrCreateResource(module, resource)
    if (!resCmd.commands.some((c) => c.name() === action)) {
      registerToolActionCommand(resCmd, action, tool, invoke)
    }

    // 2. 高频顶层资源短别名：如 yumao streamer list / yumao pending confirm
    const topRule = RESOURCE_TOP_ALIASES.find(
      (rule) => rule.module === module && rule.resource === resource,
    )
    if (topRule && !existingTopLevel.has(topRule.topLevelAlias)) {
      let aliasParent = aliasTopCommands.get(topRule.topLevelAlias)
      if (!aliasParent) {
        aliasParent = program
          .command(topRule.topLevelAlias)
          .description(`${topRule.description}（别名 -> ${module} ${resource}）`)
        aliasTopCommands.set(topRule.topLevelAlias, aliasParent)
      }
      if (!aliasParent.commands.some((c) => c.name() === action)) {
        registerToolActionCommand(aliasParent, action, tool, invoke)
      }
    }

    // 3. 模块级便捷子命令：如 yumao ops fields / yumao ops check-overlap / yumao ops metric
    const modShort = MODULE_SHORT_ALIASES.find(
      (rule) => rule.module === module && rule.resource === resource && rule.action === action,
    )
    if (modShort) {
      const modCmd = getOrCreateModule(module)
      if (!modCmd.commands.some((c) => c.name() === modShort.alias)) {
        registerToolActionCommand(modCmd, modShort.alias, tool, invoke)
      }
    }

    // ops batch -> ops record-batch 别名
    if (module === 'ops' && resource === 'record-batch') {
      const modCmd = getOrCreateModule('ops')
      let batchCmd = modCmd.commands.find((c) => c.name() === 'batch')
      if (!batchCmd) {
        batchCmd = modCmd.command('batch').description('录入批次查询（别名 -> ops record-batch）')
      }
      if (!batchCmd.commands.some((c) => c.name() === action)) {
        registerToolActionCommand(batchCmd, action, tool, invoke)
      }
    }
  }
}
