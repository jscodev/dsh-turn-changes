/**
 * Dictionaries of the settings card.
 *
 * The card ships with the browser half, which may not value-import a Host
 * package, so the copy lives here and is registered through `ctx.locale`.
 */

/** Locale namespace this plugin registers its dictionaries under. */
export const NS = 'turn-changes'

/** zh dictionary (key-set source of truth). */
export const zh: Record<string, string> = {
  'card.label': '变更卡片',
  'card.intro': '这些开关只决定变更卡片的展示，不改变捕获：关掉的类别仍会被记录，只是不进这一轮的卡片与计数。',
  'card.group.show': '显示哪些类别',
  'card.group.budget': '记录上限',
  'card.group.paths': '路径过滤',
  'card.excludePaths': '排除这些路径',
  'card.includePaths': '只看这些路径（留空＝全部看）',
  'card.pathsHint': '一行一条。可写文件名、目录、绝对路径或通配（`**/*.map`，不带 `/` 的通配按文件名匹配任意深度）。排除优先于包含。',
  'card.pathsPlaceholder': '一行一条，例如 example/public 或 **/*.snap',
  'card.showAdded': '新增文件',
  'card.showModified': '修改文件',
  'card.showDeleted': '删除文件',
  'card.showOutside': '工作区外的文件',
  'card.showBinary': '二进制文件',
  'card.showOversized': '超出单文件上限的文件',
  'card.maxFiles': '单轮最多记录的文件数',
  'card.maxFileBytes': '单个文件参与比对的字节上限',
  'card.budgetBytes': '单轮内容预算',
  'card.unit.files': '个',
  'card.unit.mib': 'MiB',
  'card.reset': '恢复默认',
  'card.overridden': '已自定义',
  'card.loading': '正在读取宿主配置…',
  'card.unavailable': '宿主没有暴露本插件的配置面：插件未挂载，或该行启动失败。',
  'card.readOnly': '当前配置只读，界面上的改动不会被保存。',
  'card.saveFailed': '保存失败：宿主拒绝了这次写入，稍后重试。',
  'card.saveConflict': '保存冲突：配置在别处被改过，已重新读取，请再改一次。',
  'card.saving': '正在保存…',
}

/** en dictionary (same keys as {@link zh}). */
export const en: Record<string, string> = {
  'card.label': 'Change cards',
  'card.intro': 'These switches decide what the change card shows; they do not change capture. A hidden category is still recorded, it just stays off this turn’s card and totals.',
  'card.group.show': 'Categories shown',
  'card.group.budget': 'Recording limits',
  'card.group.paths': 'Path filters',
  'card.excludePaths': 'Exclude these paths',
  'card.includePaths': 'Only these paths (empty means everything)',
  'card.pathsHint': 'One entry per line: a file name, a directory, an absolute path, or a glob (`**/*.map`; a glob without `/` matches the file name at any depth). Exclusions win over inclusions.',
  'card.pathsPlaceholder': 'One per line, e.g. example/public or **/*.snap',
  'card.showAdded': 'Added files',
  'card.showModified': 'Modified files',
  'card.showDeleted': 'Deleted files',
  'card.showOutside': 'Files outside the workspace',
  'card.showBinary': 'Binary files',
  'card.showOversized': 'Files above the per-file limit',
  'card.maxFiles': 'Files kept per turn',
  'card.maxFileBytes': 'Bytes compared per file',
  'card.budgetBytes': 'Content budget per turn',
  'card.unit.files': 'files',
  'card.unit.mib': 'MiB',
  'card.reset': 'Restore default',
  'card.overridden': 'Customized',
  'card.loading': 'Reading the host configuration…',
  'card.unavailable': 'This host exposes no configuration surface for the plugin: it is not loaded, or its row failed to start.',
  'card.readOnly': 'This configuration is read-only; changes made here are not saved.',
  'card.saveFailed': 'Save failed: the host rejected the write. Try again in a moment.',
  'card.saveConflict': 'Save conflict: the configuration changed elsewhere, so it was re-read. Make the change again.',
  'card.saving': 'Saving…',
}

/** Every dictionary this plugin registers. */
export const dictionaries: Record<string, Record<string, string>> = { zh, en }
